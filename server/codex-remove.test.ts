import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginHookContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { afterEach, expect, it, vi } from "vitest";
import type { FamilyAdapter, Identity } from "./adapter";
import type { FamilyResolver } from "./families";
import { absentPi } from "./fakes.test-support";
import { statePath } from "./paths";
import type { Reopener } from "./reopen";
import { Service } from "./service";
import { mostAvailable } from "./routing";
import { StateStore, StoredAccountSchema } from "./state";

const at = "2026-12-01T00:00:00Z";
const original: Identity = { signedIn: true, identity: "chatgpt|original|original@example.com", email: "original@example.com", plan: null, organization: null };
const managed: Identity = { ...original, identity: "chatgpt|work|work@example.com", email: "work@example.com" };
const binding = { accountId: "codex-main", source: "thread" as const, at };
let dir: string;
const services: Service[] = [];

afterEach(async () => {
  for (const service of services.splice(0)) await service.stop();
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

async function setup() {
  dir = await mkdtemp(join(tmpdir(), "zerosub-codex-remove-"));
  const codexHome = join(dir, ".codex");
  const managedHome = join(dir, "managed");
  vi.stubEnv("HOME", dir);
  vi.stubEnv("PASEO_HOME", join(dir, "paseo"));
  vi.stubEnv("CODEX_HOME", codexHome);
  await mkdir(join(codexHome, "sessions"), { recursive: true });
  const history = join(codexHome, "sessions", "conversation.jsonl");
  const project = join(dir, "project.txt");
  await writeFile(history, "saved conversation");
  await writeFile(project, "saved work");

  let cliIdentity: Identity = { ...original, signedIn: false };
  const logout = vi.fn();
  const codex = {
    ...absentPi(), family: "codex", portable: false,
    available: async () => ({ ok: true, detail: null }),
    identity: async (home: string | null) => home === null ? cliIdentity : managed,
    logout,
    env: async (home: string | null) => ({ CODEX_HOME: home }),
  } as unknown as FamilyAdapter;
  const agent = { id: "old", provider: "codex", status: "closed", archivedAt: at as string | null, lastUserMessageAt: at };
  const append = vi.fn();
  const paseo = {
    agents: {
      list: async ({ filter }: { filter?: { includeArchived: boolean } }) => ({
        entries: !agent.archivedAt || filter?.includeArchived ? [{ agent }] : [],
        pageInfo: { hasMore: false },
      }),
      ref: () => ({
        refresh: async () => null,
        timeline: { append },
      }),
    },
  } as unknown as PluginHookContext["paseo"];
  const context = { paseo, signal: new AbortController().signal };
  const run = (store: StateStore) => {
    const service = new Service(
      { codex, claude: absentPi(), pi: absentPi() }, store,
      { resolve: async () => ({ codex: "codex" }) } as unknown as FamilyResolver,
      { locate: async () => null } as unknown as Reopener,
    );
    services.push(service);
    return service;
  };
  const store = new StateStore();
  await store.update((draft) => {
    const fields = { family: "codex", auth: "subscription", createdAt: at };
    draft.accounts = [
      StoredAccountSchema.parse({ ...fields, ...original, id: "codex-main", label: "Old", kind: "main", home: null, signedIn: false, disabled: true }),
      StoredAccountSchema.parse({ ...fields, ...managed, id: "work", label: "work", kind: "managed", home: managedHome }),
    ];
    draft.defaults.codex = "work";
    draft.bindings.old = binding;
    draft.nextAgent.codex = { accountId: "codex-main", until: "2099-01-01T00:00:00Z" };
  });
  const open = (service: Service, agentId: string, reason: PluginSessionOpenRequest["reason"], purpose: PluginSessionOpenRequest["purpose"] = "interactive") =>
    service.onSessionOpen({ agentId, reason, purpose, cwd: dir, env: {}, provider: "codex", workspaceId: null }, context);
  return { store, service: run(store), run, paseo, agent, append, logout, open, history, project, managedHome, signIn: (identity: Identity) => { cliIdentity = identity; } };
}

it("removes a signed-out CLI login, keeps archived work, and routes new agents to the same default after restart", async () => {
  const { service, store, paseo, run, open, append, logout, history, project, managedHome } = await setup();
  await expect(service.remove(paseo, "codex-main", true)).resolves.toMatchObject({ affected: 0 });
  expect((await store.read()).cleanup).toEqual({});
  expect(logout).not.toHaveBeenCalled();
  await service.stop();

  const restartedStore = new StateStore();
  const restarted = run(restartedStore);
  await restarted["startUp"]();
  await restarted["ensureFamily"]("codex");
  const state = await restartedStore.read();
  expect(state.accounts.map(({ id }) => id)).toEqual(["work"]);
  expect(state.defaults.codex).toBe("work");
  expect(state.nextAgent.codex).toBeNull();
  expect(mostAvailable(state, "codex", () => null, Date.now())?.id).toBe("work");
  const view = await restarted.view(paseo);
  expect(view.accounts.map(({ id, isDefault }) => [id, isDefault])).toEqual([["work", true]]);
  await expect(open(restarted, "new", "create")).resolves.toMatchObject({ env: { CODEX_HOME: managedHome } });

  await expect(open(restarted, "old", "resume", "history")).resolves.toBeUndefined();
  await expect(open(restarted, "old", "resume")).resolves.toMatchObject({ env: { CODEX_HOME: statePath() } });
  expect(append).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ detail: expect.stringContaining("original account") }) }));
  expect((await restartedStore.read()).bindings.old).toMatchObject(binding);
  expect((await restartedStore.read()).sessions.old).toBeUndefined();
  await expect(readFile(history, "utf8")).resolves.toBe("saved conversation");
  await expect(readFile(project, "utf8")).resolves.toBe("saved work");
});

it("discovers a new CLI sign-in and only resumes a removed thread on the original account", async () => {
  const { service, store, paseo, signIn, open } = await setup();
  await service["startUp"]();
  await service.remove(paseo, "codex-main");
  signIn({ ...original, identity: "chatgpt|other|other@example.com", email: "other@example.com" });
  service["identityCheckedAt"].clear();
  await service["tick"]();
  await vi.waitFor(async () => {
    expect((await store.read()).accounts.find((account) => account.id === "codex-main")).toMatchObject({ signedIn: true });
  });
  expect((await store.read()).defaults.codex).toBe("work");
  await expect(open(service, "old", "resume")).resolves.toMatchObject({ env: { CODEX_HOME: statePath() } });
  signIn(original);
  await service["refreshIdentity"]("codex-main");
  expect((await open(service, "old", "resume"))?.env).toEqual({});
  expect((await store.read()).sessions.old?.accountId).toBe("codex-main");
  signIn({ ...original, identity: "chatgpt|other|other@example.com", email: "other@example.com" });
  await expect(open(service, "old", "refresh")).resolves.toMatchObject({ env: { CODEX_HOME: statePath() } });
});

it("keeps the managed login and its limits when the removed CLI login returns on the same subscription", async () => {
  const { service, store, paseo, signIn, open, managedHome } = await setup();
  const until = "2099-01-01T00:00:00Z";
  const modelLimits = { "weekly · test": { until, at, source: "turn" as const } };
  await open(service, "existing", "create");
  const existing = (await store.read()).sessions.existing;
  await store.update((draft) => {
    Object.assign(draft.accounts.find((account) => account.id === "work")!, {
      limitedUntil: until, limitKind: "window", limitedAt: at, limitSource: "turn", modelLimits,
    });
  });

  await service.remove(paseo, "codex-main");
  signIn(managed);
  await service["ensureFamily"]("codex");
  await expect(open(service, "new", "create")).resolves.toMatchObject({ env: { CODEX_HOME: managedHome } });
  const state = await store.read();
  expect(state.accounts.find((account) => account.id === "codex-main")).toMatchObject({
    signedIn: true, disabled: true, pausedFor: "work", limitedUntil: until, limitKind: "window", modelLimits,
  });
  expect(state.accounts.filter((account) => !account.disabled).map((account) => account.id)).toEqual(["work"]);
  expect(state.defaults.codex).toBe("work");
  expect(state.sessions.existing).toEqual(existing);
  expect(state.sessions.new?.accountId).toBe("work");
});

it.each([original.identity, null])("keeps an unbound archive tied to the removed login (%s)", async (oldIdentity) => {
  const { service, store, paseo, agent, signIn, open, append, managedHome } = await setup();
  await store.update((draft) => {
    delete draft.bindings.old;
    draft.accounts.find((account) => account.id === "codex-main")!.identity = oldIdentity;
  });
  agent.archivedAt = null;
  await expect(service.remove(paseo, "codex-main")).rejects.toThrow("Archive it");
  agent.archivedAt = at;
  await service.remove(paseo, "codex-main");

  const next = oldIdentity === null ? original : { ...original, identity: "chatgpt|other|other@example.com", email: "other@example.com" };
  signIn(next);
  await service["ensureFamily"]("codex");
  await expect(open(service, "old", "resume", "history")).resolves.toBeUndefined();
  await expect(open(service, "old", "resume")).resolves.toMatchObject({ env: { CODEX_HOME: statePath() } });
  expect(append).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ detail: expect.stringContaining("original account") }) }));
  expect((await store.read()).bindings.old).toMatchObject({ accountId: "codex-main", removedCliIdentity: { identity: oldIdentity } });
  expect((await store.read()).sessions.old).toBeUndefined();
  await expect(open(service, "new", "create")).resolves.toMatchObject({ env: { CODEX_HOME: managedHome } });
});

it("refuses a live session, a closed unarchived conversation, and a signed-in CLI login", async () => {
  const { service, store, paseo, agent, signIn, logout } = await setup();
  agent.archivedAt = null;
  agent.status = "running";
  await store.update((draft) => { draft.sessions.old = { accountId: "codex-main", family: "codex", openedAt: at }; });
  await expect(service.remove(paseo, "codex-main")).rejects.toThrow("still has an open session");
  agent.status = "closed";
  await service.onAgentClosed("old");
  await expect(service.remove(paseo, "codex-main")).rejects.toThrow("Archive it");
  signIn(original);
  await expect(service.remove(paseo, "codex-main", true)).rejects.toThrow("Run `codex logout` yourself");
  expect(logout).not.toHaveBeenCalled();
  expect((await store.read()).accounts.map(({ id }) => id)).toContain("codex-main");
});

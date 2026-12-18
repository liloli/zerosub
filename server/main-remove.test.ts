import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginHookContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { missingAdapter, ProgressEmitter, type EnvPatch } from "./adapter";
import { AntigravityAdapter, AntigravityMonitor } from "./antigravity";
import type { FamilyResolver } from "./families";
import { statePath } from "./paths";
import { loadReadings } from "./usage";
import type { Reopener } from "./reopen";
import { Service } from "./service";
import { MAIN_ACCOUNT_ID, StateStore } from "./state";

const at = "2026-12-01T00:00:00Z";
let directory: string;
const services: Service[] = [];

afterEach(async () => {
  for (const service of services.splice(0)) await service.stop();
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

describe.each(["claude", "antigravity"] as const)("%s CLI login removal", (family) => {
  const mainId = MAIN_ACCOUNT_ID[family];
  const homeKey = family === "claude" ? "CLAUDE_CONFIG_DIR" : "HOME";
  const logoutHelp = family === "claude" ? "claude auth logout" : "/logout";

  async function setup() {
    directory = await mkdtemp(join(tmpdir(), "zerosub-main-remove-"));
    vi.stubEnv("HOME", directory);
    vi.stubEnv("PASEO_HOME", join(directory, "paseo"));
    vi.stubEnv("CLAUDE_CONFIG_DIR", join(directory, ".claude"));
    const cliHome = join(directory, family === "claude" ? ".claude" : ".gemini/antigravity-cli");
    await mkdir(cliHome, { recursive: true });
    const history = join(cliHome, "history.jsonl");
    await writeFile(history, "saved history");
    const identity = (name: string) => ({
      signedIn: true, identity: `${family}|${name}@example.com`, email: `${name}@example.com`, plan: null, organization: null,
    });
    let main = identity("original");
    let newLogin = identity("managed");
    const logout = vi.fn();
    const quotaAdapter = new AntigravityAdapter();
    const bin = join(directory, "bin");
    await mkdir(bin);
    await writeFile(join(bin, "agy"), `#!/bin/sh
set -eu
test "$1" = usage
test "$2" = --json
test "$AGY_CLI_DISABLE_AUTO_UPDATE" = 1
remain=0.25
if test -n "${"$"}{SSH_CONNECTION:-}"; then remain=0.75; fi
printf '{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"Gemini","buckets":[{"id":"gemini-5h","name":"Five Hour Limit Remaining","window":"5h","remaining_fraction":%s,"reset_time":"2099-01-01T00:00:00Z"}]}]}}}\n' "$remain"
`, { mode: 0o700 });
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    vi.stubEnv("SSH_CONNECTION", undefined);
    const adapter = {
      ...missingAdapter(family),
      portable: family === "claude",
      available: async () => ({ ok: true, detail: null }),
      identity: async (home: string | null) => home === null ? main : newLogin,
      env: async (home: string | null): Promise<EnvPatch> =>
        family === "antigravity" ? quotaAdapter.env(home) : home ? { [homeKey]: home } : {},
      prepareHome: async (home: string) => { await mkdir(home, { recursive: true }); },
      login: async () => Object.assign(new ProgressEmitter(), {
        finished: Promise.resolve({ ok: true, message: null }),
        submitCode: async () => undefined,
        cancel: vi.fn(),
      }),
      logout,
      ...(family === "antigravity" ? { usage: quotaAdapter.usage.bind(quotaAdapter), detectLimit: quotaAdapter.detectLimit.bind(quotaAdapter) } : {}),
    };
    const agent = { id: "old", provider: family, model: "test-model", status: "closed", archivedAt: at as string | null, lastUserMessageAt: at, cwd: directory };
    const create = vi.fn(async () => undefined);
    const paseo = { agents: {
      create,
      list: async ({ filter }: { filter?: { includeArchived: boolean } }) => ({
        entries: !agent.archivedAt || filter?.includeArchived ? [{ agent }] : [], pageInfo: { hasMore: false },
      }),
      ref: (id: string) => ({ refresh: async () => id === agent.id ? { agent } : null, timeline: { append: vi.fn() } }),
    } } as unknown as PluginHookContext["paseo"];
    const quota = new AntigravityMonitor(vi.fn(), Date.now, join(directory, "quota.json"));
    const refresh = vi.spyOn(quota, "refresh").mockResolvedValue();
    const run = (store: StateStore) => {
      const service = new Service({ claude: missingAdapter("claude"), codex: missingAdapter("codex"), [family]: adapter }, store,
        { resolve: async () => ({ [family]: family }) } as unknown as FamilyResolver,
        { locate: async () => null } as unknown as Reopener, undefined, undefined,
        family === "antigravity" ? quota : undefined);
      services.push(service);
      return service;
    };
    const store = new StateStore();
    const service = run(store);
    await service["ensureFamily"](family);
    await store.update((draft) => {
      draft.bindings.old = { accountId: mainId, source: "thread", at };
      draft.defaults[family] = mainId;
      draft.nextAgent[family] = { accountId: mainId, until: "2099-01-01T00:00:00Z" };
    });
    const open = (target: Service, agentId: string, reason: PluginSessionOpenRequest["reason"], purpose: PluginSessionOpenRequest["purpose"] = "interactive") =>
      target.onSessionOpen({ agentId, reason, purpose, provider: family, cwd: directory, env: {}, workspaceId: null },
        { paseo, signal: new AbortController().signal });
    const add = async (target: Service, name: string) => {
      newLogin = identity(name);
      const login = await target.startLogin(family, "code");
      await vi.waitFor(async () => expect((await target.view(paseo)).logins.find(({ id }) => id === login.id)?.step).toBe("done"));
      return (await target.view(paseo)).logins.find(({ id }) => id === login.id)!.accountId!;
    };
    return {
      store, service, run, paseo, agent, history, open, add, logout, refresh, create,
      signIn: (name: string) => { main = identity(name); },
      signOut: () => { main = { ...main, signedIn: false }; },
    };
  }

  it.skipIf(family !== "antigravity")("records account-specific CLI readings and preserves account changes on restart", async () => {
    const { store, service, run, paseo, agent, open, add, create } = await setup();
    const added = await add(service, "work");
    await Promise.all([service.refreshUsage(mainId), service.refreshUsage(added)]);
    const view = await service.view(paseo);
    expect(view.accounts.find(({ id }) => id === mainId)?.usage?.windows[0]?.usedPercent).toBe(75);
    expect(view.accounts.find(({ id }) => id === added)?.usage?.windows[0]?.usedPercent).toBe(25);
    agent.archivedAt = null;
    agent.status = "idle";
    await open(service, agent.id, "create");
    await service.onTurnEnded({
      agent: { ...agent, workspaceId: null, parentAgentId: null, title: "Quota test" }, turnId: "quota-turn", timeline: [{ type: "assistant_message", text: "Quota reached." }],
      outcome: { kind: "failed", error: { message: "The quota has been exceeded." } },
    } as Parameters<Service["onTurnEnded"]>[0], { paseo } as PluginHookContext);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.any(Object) }));
    const afterLimit = await store.read();
    expect(afterLimit.defaults.antigravity).toBe(mainId);
    expect(Object.values(afterLimit.bindings).some((binding) => binding.accountId === added)).toBe(true);
    await store.update((draft) => { draft.accounts.find(({ id }) => id === mainId)!.modelLimits = {}; });
    await service.setDefault(paseo, added);
    await service.setAccountEnabled(paseo, added, false);
    expect((await store.read()).accounts.find(({ id }) => id === added)?.disabled).toBe(true);
    await service.stop();
    expect((await loadReadings()).get(added)?.windows[0]?.usedPercent).toBe(25);
    const restarted = run(new StateStore());
    await restarted.remove(paseo, added);
    await restarted.stop();
    const disk = await new StateStore().read();
    expect(disk.accounts.map(({ id }) => id)).toEqual([mainId]);
    expect(disk.defaults.antigravity).toBeNull();
    expect((await loadReadings()).has(added)).toBe(false);
  });

  it("refuses signed-in and active CLI sessions, preserves history, and rediscovers only a new sign-in", async () => {
    const { store, service, run, paseo, agent, history, open, add, logout, refresh, signOut, signIn } = await setup();
    await expect(service.remove(paseo, mainId, true)).rejects.toThrow(logoutHelp);
    signOut();
    agent.archivedAt = null;
    agent.status = "running";
    await expect(service.remove(paseo, mainId)).rejects.toThrow("still has an open session");
    agent.status = "closed";
    agent.archivedAt = at;
    await expect(service.remove(paseo, mainId, true)).resolves.toMatchObject({ affected: 0 });
    expect((await store.read()).cleanup).toEqual({});
    expect(logout).not.toHaveBeenCalled();
    await service.stop();

    const disk = new StateStore();
    const restarted = run(disk);
    await restarted["startUp"]();
    const removed = await disk.read();
    expect(removed.accounts).toEqual([]);
    expect(removed.defaults[family]).toBeNull();
    expect(removed.nextAgent[family]).toBeNull();
    expect(removed.removedCliLogins[family]).toBe(true);
    expect(removed.bindings.old).toMatchObject({ accountId: mainId, removedCliIdentity: { email: "original@example.com" } });
    expect(await restarted.view(paseo, true)).toMatchObject({ accounts: [], antigravity: undefined });
    expect(refresh).not.toHaveBeenCalled();
    await expect(readFile(history, "utf8")).resolves.toBe("saved history");
    await expect(open(restarted, "old", "resume", "history")).resolves.toBeUndefined();

    const first = await add(restarted, "first");
    const second = await add(restarted, "second");
    await restarted.setDefault(paseo, first);
    await disk.update((draft) => {
      draft.accounts.find(({ id }) => id === first)!.limitedUntil = "2099-01-01T00:00:00Z";
    });
    await open(restarted, "new", "create");
    expect((await disk.read()).sessions.new?.accountId).toBe(second);
    expect((await disk.read()).defaults[family]).toBe(first);
    await expect(open(restarted, "old", "resume")).resolves.toMatchObject({ env: { [homeKey]: statePath() } });
    expect((await disk.read()).bindings.old).toEqual(removed.bindings.old);

    signIn("different");
    restarted["identityCheckedAt"].clear();
    await restarted["tick"]();
    await vi.waitFor(async () => expect((await disk.read()).removedCliLogins[family]).toBeUndefined());
    await expect(open(restarted, "old", "resume")).resolves.toMatchObject({ env: { [homeKey]: statePath() } });
    signIn("original");
    await restarted["refreshIdentity"](mainId);
    await expect(open(restarted, "old", "resume")).resolves.toMatchObject({ env: {} });
    expect((await disk.read()).sessions.old?.accountId).toBe(mainId);
    expect((await disk.read()).defaults[family]).toBe(first);
  });

  it("routes an archive of unknown ownership normally after the CLI login is removed", async () => {
    const { store, service, paseo, agent, open, add, signOut } = await setup();
    const managed = await add(service, "other");
    await service.setDefault(paseo, managed);
    await store.update((draft) => { delete draft.bindings.old; });
    signOut();
    agent.archivedAt = null;
    await service.remove(paseo, mainId);
    expect((await store.read()).bindings.old).toBeUndefined();
    const target = (await store.read()).accounts.find(({ id }) => id === managed);
    await expect(open(service, "old", "resume")).resolves.toMatchObject({ env: { [homeKey]: target!.home } });
    expect((await store.read()).sessions.old?.accountId).toBe(managed);
  });

  if (family === "antigravity") {
    it("still lists a signed-out CLI login so it can be removed", async () => {
      const { service, paseo, signOut } = await setup();
      service.signOutRecheckMs = 0;
      await service["startUp"]();
      signOut();
      await service["refreshIdentity"](mainId);
      const view = await service.view(paseo);
      expect(view.accounts).toMatchObject([{ id: mainId, status: "signed_out", agentCount: 0 }]);
      await expect(service.remove(paseo, mainId)).resolves.toMatchObject({ affected: 0 });
      expect((await service.view(paseo)).accounts).toEqual([]);
    });

    it("requires consent before removing a login that cannot be verified for resuming its history", async () => {
      const { store, service, paseo, open, signIn, signOut } = await setup();
      await store.update((draft) => {
        const main = draft.accounts.find(({ id }) => id === mainId)!;
        main.identity = main.email = null;
      });
      signOut();
      await expect(service.remove(paseo, mainId)).rejects.toThrow("can only be viewed in history");
      expect((await store.read()).accounts.map(({ id }) => id)).toContain(mainId);
      await service.remove(paseo, mainId, false, true);
      await expect(open(service, "old", "resume", "history")).resolves.toBeUndefined();
      await expect(open(service, "old", "resume")).resolves.toMatchObject({ env: { [homeKey]: statePath() } });

      signIn("identified");
      await service["ensureFamily"](family);
      signOut();
      await expect(service.remove(paseo, mainId)).resolves.toMatchObject({ affected: 0 });
    });
  }

  if (family === "claude") {
    it("changes the archived conversation's binding only on an explicit migration", async () => {
      const { service, store, paseo, open, add, signOut } = await setup();
      const managed = await add(service, "other");
      signOut();
      await service.remove(paseo, mainId);
      await expect(open(service, "old", "resume")).resolves.toMatchObject({ env: { [homeKey]: statePath() } });
      await service.setAgentAccount(paseo, "old", managed);
      const target = (await store.read()).accounts.find(({ id }) => id === managed);
      await expect(open(service, "old", "resume")).resolves.toMatchObject({ env: { [homeKey]: target!.home } });
      expect((await store.read()).bindings.old).toMatchObject({ accountId: managed, source: "user" });
    });
  }

  it("adds a separate account alongside the CLI login", async () => {
    const { service, store, add, open } = await setup();
    const added = await add(service, "other");
    expect((await store.read()).accounts.map(({ id }) => id)).toEqual([mainId, added]);
    await open(service, "new", "create");
    expect((await store.read()).sessions.new?.accountId).toBe(mainId);
  });
});

import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import { missingAdapter } from "./adapter";
import { StateViewSchema } from "../shared/model";
import { AntigravityAdapter, AntigravityLogin, AntigravityMonitor, antigravityEmail, parseAntigravityUsage, parseAntigravityWindows } from "./antigravity";
import * as processRunner from "./process";
import type { RunResult } from "./process";
import { Service } from "./service";
import { MAIN_ACCOUNT_ID, StateStore, StoredAccountSchema } from "./state";
import { ANTIGRAVITY_AUTH_ENV, FamilyResolver, familiesFromConfig } from "./families";
import { Reopener } from "./reopen";

vi.mock("./binaries", () => ({ providerCommand: vi.fn(async () => ({ command: "fake-agy", prefix: ["wrapper"] })) }));
const bucket = (id: string, window: string, fraction: unknown) => ({
  id, name: `${window} Limit Remaining`, description: "The limit will refresh soon.",
  window, remaining_fraction: fraction, reset_time: "2026-11-05T10:14:44Z",
});
const fixture = () => ({
  conversation_id: "", status: "SUCCESS", response: "Gemini Models\tWeekly Limit Remaining\t98%",
  duration_seconds: 0, num_turns: 0,
  usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 },
  command: { name: "usage", data: { description: "Models share weekly and five-hour limits.", groups: [
    { name: "Gemini Models", description: "Gemini Flash, Gemini Pro", buckets: [bucket("gemini-weekly", "weekly", 0.9803651571273804), bucket("gemini-5h", "5h", 0.9688877463340759)] },
    { name: "Claude and GPT models", description: "Claude Opus, Claude Sonnet, GPT-OSS", buckets: [bucket("3p-weekly", "weekly", 0.03831920027732849), bucket("3p-5h", "5h", 0.87)] },
    { name: "Gemini 4 Argon", description: "Argon", buckets: [bucket("gemini-argon-wtu-weekly", "weekly", 0.68)] },
  ] } },
});
const success = (): RunResult => ({ code: 0, stdout: JSON.stringify(fixture()), stderr: "", timedOut: false });
let directory: string;
let path: string;
let now: number;
const monitors: AntigravityMonitor[] = [];
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "zerosub-antigravity-"));
  path = join(directory, "antigravity-usage.json");
  now = Date.parse("2026-10-31T12:00:00Z");
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(async () => {
  monitors.splice(0).forEach((monitor) => monitor.stop());
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});
function monitor(runner = vi.fn(async () => success())) {
  const subject = new AntigravityMonitor(runner, () => now, path);
  monitors.push(subject);
  return subject;
}

describe("Antigravity parser", () => {
  it("keeps the real groups, bucket order and window labels", () => {
    const groups = parseAntigravityUsage(success().stdout);
    expect(groups.map((group) => group.name)).toEqual(["Gemini Models", "Claude and GPT models", "Gemini 4 Argon"]);
    expect(groups.flatMap((group) => group.buckets.map((b) => b.remainingPercent))).toEqual([98, 97, 4, 87, 68]);
    expect(groups.flatMap((group) => group.buckets.map((b) => b.label))).toEqual(["Weekly", "Five Hour", "Weekly", "Five Hour", "Weekly"]);
  });
  it("reads the captured CLI print envelope, including fractional quota and unset reset times", () => {
    // Paseo captured 1.5.21; PhoneBox #1683 shows 1.5.30's usage --json without bucket names.
    const realShape = { conversation_id: "", status: "SUCCESS", response: "", command: { name: "usage", data: { groups: [
      { name: "Gemini Models", buckets: [{ id: "gemini-weekly", window: "weekly",
        remaining_fraction: 0.9323641657829285, reset_time: "2026-12-08T06:03:55Z" }] },
      { name: "Claude and GPT models", buckets: [{ id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly",
        remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" }] },
    ] } } };
    expect(parseAntigravityWindows(JSON.stringify(realShape))).toEqual([
      { id: "gemini-weekly", label: "Weekly · Gemini Models", usedPercent: 7, resetsAt: "2026-12-08T06:03:55Z" },
      { id: "3p-weekly", label: "Weekly · Claude and GPT models", usedPercent: 0, resetsAt: null },
    ]);
  });

  it("reads a personal quota stop, and distinguishes policy and generic throttling from a quota", () => {
    const adapter = new AntigravityAdapter();
    const failed = (message: string) => adapter.detectLimit({ outcome: { kind: "failed", error: { message } }, timeline: [] });
    expect(failed("RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 40h32m16s."))
      .toMatchObject({ kind: "window", resetsAt: expect.any(String) });
    expect(failed("The quota has been exceeded.")).toMatchObject({ kind: "window", resetsAt: null });
    expect(failed("HTTP 429 Too Many Requests")).toMatchObject({ retryOnly: true });
    expect(failed("Account suspended, see Terms of Service")).toMatchObject({ retryOnly: true });
  });
  it("ignores an MCP 429 warning on a completed turn and still recognizes the exact ACP quota reply", () => {
    const adapter = new AntigravityAdapter();
    expect(adapter.detectLimit({ outcome: { kind: "completed" }, timeline: [
      { type: "notification", level: "warning", message: "MCP client for search failed to start: HTTP 429 Too Many Requests" },
      { type: "assistant_message", text: "Done." },
    ] })).toBeNull();
    expect(adapter.detectLimit({ outcome: { kind: "completed" }, timeline: [
      { type: "assistant_message", text: "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 40h." },
    ] })).toMatchObject({ kind: "window", resetsAt: expect.any(String) });
  });
  it("rejects signed-out, missing data and invalid JSON", () => {
    expect(() => parseAntigravityUsage(JSON.stringify({ status: "ERROR", response: "  Please sign in.  " }))).toThrow("Please sign in.");
    expect(() => parseAntigravityUsage('{"status":"SUCCESS"}')).toThrow("unavailable");
    expect(() => parseAntigravityUsage("not JSON")).toThrow();
    expect(() => parseAntigravityUsage("null")).toThrow("unavailable");
    expect(() => parseAntigravityUsage(JSON.stringify({ response: "x".repeat(300) }))).toThrow("x".repeat(200));
  });
  it("keeps invalid percentages unknown, zero real, and unknown windows separate", () => {
    const raw = fixture();
    raw.command.data.groups = [{ name: "New group", description: "New", buckets: [undefined, NaN, -1, 2, "0.5", 0].map((value, i) => ({ ...bucket(`bucket-${i}`, "daily", value), reset_time: "bad" })) }];
    const parsed = parseAntigravityUsage(JSON.stringify(raw))[0]!;
    expect(parsed.buckets.map((b) => b.remainingPercent)).toEqual([null, null, null, null, null, 0]);
    expect(parsed.buckets.every((b) => b.label === "daily Limit Remaining" && b.window === "daily" && b.resetsAt === null)).toBe(true);
  });
});

describe("Antigravity monitor", () => {
  it("shares one in-flight command and writes only the normalized cache", async () => {
    let finish!: (value: RunResult) => void;
    const runner = vi.fn(() => new Promise<RunResult>((resolve) => { finish = resolve; }));
    const subject = monitor(runner);
    const first = subject.refresh();
    expect(subject.refresh(true)).toBe(first);
    await vi.waitFor(() => expect(runner).toHaveBeenCalledTimes(1));
    expect(runner).toHaveBeenCalledWith("fake-agy", ["wrapper", "usage", "--json"], expect.objectContaining({ timeoutMs: 30_000, env: expect.objectContaining({ AGY_CLI_DISABLE_AUTO_UPDATE: "1" }) }));
    finish(success());
    await first;
    expect(subject.view()).toMatchObject({ status: "ok", refreshing: false, error: null });
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ version: 1, fetchedAt: new Date(now).toISOString(), groups: subject.view().groups });
  });
  it("throttles manual attempts for fifteen seconds", async () => {
    const runner = vi.fn(async () => success());
    const subject = monitor(runner);
    await subject.refresh(true);
    now += 14_999;
    await subject.refresh(true);
    expect(runner).toHaveBeenCalledTimes(1);
    now += 1;
    await subject.refresh(true);
    expect(runner).toHaveBeenCalledTimes(2);
  });
  it("preserves the last success after a failed refresh", async () => {
    const runner = vi.fn(async () => success());
    const subject = monitor(runner);
    await subject.refresh();
    const previous = subject.view();
    runner.mockRejectedValueOnce(new Error("Offline"));
    await subject.refresh();
    expect(subject.view()).toMatchObject({ status: "stale", groups: previous.groups, lastSuccessAt: previous.lastSuccessAt, error: "Could not read Antigravity usage. Check sign-in and try again." });
  });
  it.each([
    [{ code: null, stdout: "", stderr: "spawn agy ENOENT", timedOut: false }, "unavailable"],
    [{ code: null, stdout: "", stderr: "", timedOut: true }, "error"],
    [{ code: 0, stdout: '{"status":"ERROR","response":"Please sign in."}', stderr: "", timedOut: false }, "error"],
  ] as const)("reflects command failure without throwing", async (result, status) => {
    const subject = monitor(vi.fn(async () => result));
    await subject.refresh();
    expect(subject.view()).toMatchObject({ status, groups: [], refreshing: false });
  });
  it("loads cached data before a hanging first refresh", async () => {
    const groups = parseAntigravityUsage(success().stdout);
    await writeFile(path, JSON.stringify({ version: 1, fetchedAt: new Date(now).toISOString(), groups }));
    const subject = monitor(vi.fn(() => new Promise<RunResult>(() => undefined)));
    await subject.start();
    expect(subject.view()).toMatchObject({ status: "stale", groups, refreshing: true });
  });
  it("refreshes every ten minutes and clears its timer on stop", async () => {
    const runner = vi.fn(async () => success());
    const subject = monitor(runner);
    await subject.start();
    await subject.refresh();
    vi.useFakeTimers();
    subject.stop();
    await subject.start();
    await subject.refresh();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await subject.refresh();
    expect(runner).toHaveBeenCalledTimes(3);
    subject.stop();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(runner).toHaveBeenCalledTimes(3);
    vi.useRealTimers();
  });
  it.each(["reject", "hang"])("does not block service views when the runner will %s", async (mode) => {
    const subject = monitor(vi.fn(() => mode === "reject" ? Promise.reject(new Error("Offline")) : new Promise<RunResult>(() => undefined)));
    const service = new Service({} as never, new StateStore(join(directory, "service-state.json")),
      { resolve: async () => ({}) } as unknown as FamilyResolver,
      { locate: async () => null } as unknown as Reopener, undefined, undefined, subject);
    const paseo = { agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }) } } as unknown as PluginHookContext["paseo"];
    await expect(service.view(paseo, true)).resolves.toHaveProperty("antigravity");
    await expect(service.view(paseo)).resolves.toHaveProperty("accounts", []);
    await service.stop();
  });

  it("returns the existing grouped CLI quota contract in zerosub.state v1", async () => {
    const subject = monitor();
    await subject.refresh();
    const service = new Service({} as never, new StateStore(join(directory, "service-state.json")),
      { resolve: async () => ({}) } as unknown as FamilyResolver,
      { locate: async () => null } as unknown as Reopener, undefined, undefined, subject);
    const paseo = { agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }) } } as unknown as PluginHookContext["paseo"];
    try {
      const state = StateViewSchema.parse(await service.view(paseo));
      expect(state.version).toBe(1);
      const expectedBucket = (id: string, label: string, window: string, remainingPercent: number) => ({
        id, label, window, remainingPercent, resetsAt: "2026-11-05T10:14:44Z",
      });
      expect(state.antigravity).toStrictEqual({
        status: "ok", refreshing: false, lastSuccessAt: new Date(now).toISOString(),
        lastAttemptAt: new Date(now).toISOString(), error: null,
        groups: [
          { name: "Gemini Models", buckets: [expectedBucket("gemini-weekly", "Weekly", "weekly", 98), expectedBucket("gemini-5h", "Five Hour", "5h", 97)] },
          { name: "Claude and GPT models", buckets: [expectedBucket("3p-weekly", "Weekly", "weekly", 4), expectedBucket("3p-5h", "Five Hour", "5h", 87)] },
          { name: "Gemini 4 Argon", buckets: [expectedBucket("gemini-argon-wtu-weekly", "Weekly", "weekly", 68)] },
        ],
      });
    } finally {
      await service.stop();
    }
  });
});

describe("Antigravity accounts", () => {
  it("keeps the 40-hour turn limit after 15 minutes when both Gemini windows have zero remaining", async () => {
    const id = MAIN_ACCOUNT_ID.antigravity;
    const limitedAt = new Date(now).toISOString();
    const limitedUntil = new Date(now + 40 * 60 * 60_000).toISOString();
    vi.spyOn(Date, "now").mockReturnValue(now + 15 * 60_000 + 1);
    const raw = fixture();
    raw.command.data.groups = [{ name: "Gemini Models", description: "Gemini Flash, Gemini Pro", buckets: [
      bucket("gemini-5h", "5h", 0), bucket("gemini-weekly", "weekly", 0),
    ] }];
    const windows = parseAntigravityWindows(JSON.stringify(raw));
    expect(windows.map(({ usedPercent }) => usedPercent)).toEqual([100, 100]);
    const usage = vi.fn(async () => ({ fetchedAt: new Date(Date.now()).toISOString(), windows, error: null, cached: false, resets: null }));
    const store = new StateStore(join(directory, "service-state.json"));
    await store.update((draft) => {
      draft.accounts.push(StoredAccountSchema.parse({
        id, family: "antigravity", kind: "main", label: "Fixture", home: null, createdAt: limitedAt,
        limitedAt, limitedUntil, limitKind: "window", limitSource: "turn",
      }));
    });
    const service = new Service({
      claude: missingAdapter("claude"), codex: missingAdapter("codex"),
      antigravity: { ...missingAdapter("antigravity"), usage },
    }, store);
    try {
      await service.refreshUsage(id);
      expect(usage).toHaveBeenCalledOnce();
      expect((await store.read()).accounts[0]).toMatchObject({ limitedUntil, limitKind: "window" });
    } finally {
      await service.stop();
    }
  });

  it.each([
    { code: 0, stdout: "(@ao [], @ao [])", signedOut: true },
    { code: 0, stdout: "(@ao [], [objectpath '/org/freedesktop/secrets/item'])", signedOut: false },
    { code: 1, stdout: "", signedOut: false },
  ])("only confirms desktop logout when Secret Service has no matching item (%s)", async ({ code, stdout, signedOut }) => {
    for (const key of ["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"]) vi.stubEnv(key, undefined);
    const run = vi.spyOn(processRunner, "run")
      .mockResolvedValueOnce({ code: 1, stdout: "", stderr: "Please sign in.", timedOut: false })
      .mockResolvedValueOnce({ code, stdout, stderr: "", timedOut: false });
    const check = new AntigravityAdapter().identity(null, { fresh: true });
    if (signedOut) await expect(check).resolves.toMatchObject({ signedIn: false });
    else await expect(check).rejects.toThrow("could not confirm");
    expect(run.mock.calls.map(([command]) => command)).toEqual(["fake-agy", "gdbus"]);
    expect(run.mock.calls[1]?.[1]).toContain("org.freedesktop.Secret.Service.SearchItems");
  });

  it.skipIf(process.platform !== "linux" || !existsSync("/usr/bin/python3"))(
    "reads the desktop account identity when spawning secret-tool actually fails with ENOENT", async () => {
      const bin = join(directory, "bin");
      await mkdir(bin);
      await writeFile(join(bin, "fake-agy"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
      // The real Python subprocess imports a fixture instead of contacting the desktop keyring.
      const gi = join(directory, "gi");
      await mkdir(gi);
      await writeFile(join(gi, "__init__.py"), "def require_version(name, version): pass\n");
      await writeFile(join(gi, "repository.py"), `
from types import SimpleNamespace

secret = SimpleNamespace(get_text=lambda: '{"auth_method":"consumer","id_token_email":"original@example.com"}')
item = SimpleNamespace(get_locked=lambda: False, get_secret=lambda: secret)
service = SimpleNamespace(search_sync=lambda *args: [item])
Secret = SimpleNamespace(
    Service=SimpleNamespace(get_sync=lambda flags: service),
    ServiceFlags=SimpleNamespace(NONE=0),
    SearchFlags=SimpleNamespace(ALL=1, LOAD_SECRETS=2),
)
`);
      vi.stubEnv("HOME", directory);
      vi.stubEnv("PATH", bin);
      vi.stubEnv("PYTHONPATH", directory);
      vi.stubEnv("DBUS_SESSION_BUS_ADDRESS", `unix:path=${directory}/no-bus`);
      for (const key of ["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY", ...ANTIGRAVITY_AUTH_ENV]) vi.stubEnv(key, undefined);
      const adapter = new AntigravityAdapter();
      await expect(adapter.identity(null, { fresh: true })).resolves.toMatchObject({
        signedIn: true, identity: "antigravity|original@example.com", email: "original@example.com",
      });
      await expect(processRunner.run("secret-tool", [], { env: { PATH: bin } })).resolves.toMatchObject({
        code: null, spawnError: "ENOENT",
      });
      await writeFile(join(bin, "secret-tool"), '#!/bin/sh\nprintf "spawn secret-tool ENOENT" >&2\nexit 1\n', { mode: 0o700 });
      await expect(adapter.identity(null, { fresh: true })).resolves.toMatchObject({
        signedIn: true, identity: null, email: null,
      });
    },
  );

  it("routes the built-in provider and leaves independently configured homes and keys alone", () => {
    expect(familiesFromConfig({}).antigravity).toBe("antigravity");
    const families = familiesFromConfig({
      work: { extends: "antigravity" },
      separate: { extends: "antigravity", command: ["agy", "acp", "--gemini-dir", "/other"] },
      key: { extends: "antigravity", env: { GEMINI_API_KEY: "fixture" } },
    });
    expect(families).toMatchObject({ antigravity: "antigravity", work: "antigravity" });
    expect(families).not.toHaveProperty("separate");
    expect(families).not.toHaveProperty("key");
    expect(familiesFromConfig({ antigravity: { env: { HOME: "/other" } } }).antigravity).toBeUndefined();
    expect(familiesFromConfig({ antigravity: { command: ["agy", "acp", "--app-data-dir=/other"] } }).antigravity).toBeUndefined();
  });

  it.skipIf(process.platform !== "linux")("keeps the CLI environment and isolates the added sign-in", async () => {
    const adapter = new AntigravityAdapter();
    expect(await adapter.env(null)).toEqual({});
    expect(await adapter.env("/isolated")).toMatchObject({
      HOME: "/isolated", SSH_CONNECTION: "paseo", GEMINI_API_KEY: "", GOOGLE_APPLICATION_CREDENTIALS: "",
    });
  });

  it("clears only the isolated sign-in file when logging out", async () => {
    const directory = await mkdtemp(join(tmpdir(), "zerosub-agy-logout-"));
    const hostHome = join(directory, "host");
    const managedHome = join(directory, "managed");
    vi.stubEnv("HOME", hostHome);
    try {
      const hostConfig = join(hostHome, ".gemini", "antigravity-cli");
      const managedConfig = join(managedHome, ".gemini", "antigravity-cli");
      const tokenFile = "antigravity-oauth-token";
      await mkdir(hostConfig, { recursive: true });
      await mkdir(managedConfig, { recursive: true });
      await writeFile(join(hostConfig, tokenFile), "host fixture");
      await writeFile(join(managedConfig, tokenFile), "managed fixture");
      await writeFile(join(managedConfig, "settings.json"), "{}");

      const adapter = new AntigravityAdapter();
      await adapter.logout(managedHome);
      await adapter.logout(managedHome);
      await adapter.logout(hostHome);
      await expect(readFile(join(managedConfig, tokenFile))).rejects.toMatchObject({ code: "ENOENT" });
      await expect(readFile(join(hostConfig, tokenFile), "utf8")).resolves.toBe("host fixture");
      await expect(readFile(join(managedConfig, "settings.json"), "utf8")).resolves.toBe("{}");
    } finally {
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== "linux")("passes the pasted code to the official login process", async () => {
    const home = await mkdtemp(join(tmpdir(), "zerosub-agy-login-"));
    const command = join(home, "agy");
    await writeFile(command, '#!/bin/sh\nprintf "https://accounts.google.com/sign-in\\n"\nread -r code\n[ "$code" = "test-code" ]\n', { mode: 0o700 });
    const login = new AntigravityLogin(command, { ...process.env, HOME: home });
    try {
      await vi.waitFor(() => expect(login.progress).toMatchObject({ step: "waiting", codeUrl: "https://accounts.google.com/sign-in" }));
      await expect(login.submitCode("first\nsecond")).rejects.toThrow("single authorization code");
      await login.submitCode("test-code");
      await expect(login.finished).resolves.toMatchObject({ ok: true });
    } finally {
      login.cancel();
      await login.finished;
      await rm(home, { recursive: true });
    }
  });

  it("matches personal Google identities without retaining credential fields", () => {
    expect(antigravityEmail('{"auth_method":"consumer","id_token_email":" Example@Google.com ","token":{}}')).toBe("example@google.com");
    expect(antigravityEmail('{"auth_method":"enterprise","id_token_email":"example@google.com"}')).toBeNull();
    expect(antigravityEmail('{"auth_method":"consumer","id_token_email":"invalid"}')).toBeNull();
    expect(antigravityEmail("malformed JSON")).toBeNull();
  });

  it("shows quota buckets as usage and ignores disabled and malformed windows", () => {
    expect(parseAntigravityWindows(JSON.stringify({ response: [
      "Gemini Models\tWeekly Limit Remaining\t25%\t2026-11-30T19:58:00Z",
      "Claude and GPT models\tFive Hour Limit Remaining\t99.5%\t",
      "Gemini Models\tFive Hour Limit Remaining\tdisabled\t",
      "invalid",
      "Other\tWeekly Limit Remaining\t101%",
    ].join("\n") }))).toEqual([
      { id: "agy-gemini-models-weekly", label: "Weekly · Gemini Models", usedPercent: 75, resetsAt: "2026-11-30T19:58:00.000Z" },
      { id: "agy-claude-and-gpt-models-5-hour", label: "5-hour · Claude and GPT models", usedPercent: 0.5, resetsAt: null },
    ]);
    expect(parseAntigravityWindows("<error>")).toEqual([]);
  });
});

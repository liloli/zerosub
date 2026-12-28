import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import { missingAdapter, type Identity } from "./adapter";
import { shownFamilies, StateViewSchema } from "../shared/model";
import { AntigravityAdapter, AntigravityLogin, AntigravityMonitor, antigravityEmail, parseAntigravityUsage, parseAntigravityWindows, signedInAntigravityEmail } from "./antigravity";
import * as processRunner from "./process";
import type { RunResult } from "./process";
import { Service } from "./service";
import { findAccount, MAIN_ACCOUNT_ID, StateStore, StoredAccountSchema } from "./state";
import { acpCommand, ANTIGRAVITY_AUTH_ENV, FamilyResolver, familiesFromConfig } from "./families";
import { Reopener } from "./reopen";

import { preferences } from "../shared/preferences";
import { antigravityBinary } from "./binaries";
import { run } from "./process";
import { openTunnel } from "./proxy";
vi.mock("./binaries", () => ({ antigravityBinary: vi.fn(async () => "fake-agy"), providerCommand: vi.fn(async () => ({ command: "fake-agy", prefix: ["wrapper"] })) }));
vi.mock("./process", async (importOriginal) => {
  const original = await importOriginal<typeof import("./process")>();
  return { ...original,
  run: vi.fn((...args: Parameters<typeof import("./process").run>) => original.run(...args)),
}; });
// Nothing real is connected to: not Google's token service, nor a proxy the daemon's environment names.
vi.mock("node:tls", async (importOriginal) => ({ ...await importOriginal<typeof import("node:tls")>(), connect: vi.fn() }));
vi.mock("./proxy", async (importOriginal) => ({ ...await importOriginal<typeof import("./proxy")>(), openTunnel: vi.fn() }));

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
  vi.mocked(run).mockReset();
  vi.mocked(antigravityBinary).mockReset().mockResolvedValue("fake-agy");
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
  it("does not log when Antigravity usage is read successfully", async () => {
    const subject = monitor();
    await subject.refresh();
    expect(subject.view().status).toBe("ok");
    expect(console.warn).not.toHaveBeenCalled();
  });
  it("logs command failures with exit code, timeout and redacted truncated stderr", async () => {
    const secret = "S".repeat(500);
    const subject = monitor(vi.fn(async () => ({
      code: 1, stdout: "", timedOut: false,
      stderr: `Authorization: Bearer top-secret Cookie: session=abc; other=def access_token=query-secret "refresh_token":"json-secret" ${secret}`,
    })));
    await subject.refresh();
    expect(subject.view()).toMatchObject({ status: "error", error: "Could not read Antigravity usage. Check sign-in and try again." });
    const logged = vi.mocked(console.warn).mock.calls.map((call) => call.join(" ")).join("\n");
    expect(logged).toContain("exit=1");
    expect(logged).toContain("timedOut=false");
    expect(logged).toContain("stderr=");
    expect(logged).not.toContain("top-secret");
    expect(logged).not.toContain("session=abc");
    expect(logged).not.toContain("query-secret");
    expect(logged).not.toContain("json-secret");
    expect(logged).not.toContain(secret);
    expect(logged.length).toBeLessThan(800);
  });
  it.each([
    [{ code: null, stdout: "", stderr: "", timedOut: true }, "exit=null timedOut=true"],
    [{ code: 0, stdout: "not JSON", stderr: "stderr detail", timedOut: false }, "exit=0 timedOut=false"],
    [{ code: 0, stdout: '{"status":"ERROR","response":"Please sign in."}', stderr: "", timedOut: false }, 'error="Please sign in."'],
  ] as const)("logs timeout and parse failure reasons from usage", async (result, expected) => {
    const subject = monitor(vi.fn(async () => result));
    await subject.refresh();
    const logged = vi.mocked(console.warn).mock.calls.map((call) => call.join(" ")).join("\n");
    expect(logged).toContain(expected);
    expect(logged).toContain("stderr=");
    expect(subject.view().error).toBe("Could not read Antigravity usage. Check sign-in and try again.");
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
/** Whether Google's token service completes the handshake, or the network is down. */
function googleAnswers(answers: boolean): void {
  vi.mocked(tlsConnect).mockImplementation(() => {
    const socket = Object.assign(new EventEmitter(), { destroy: vi.fn() });
    setImmediate(() => (answers ? socket.emit("secureConnect") : socket.emit("error", new Error("getaddrinfo EAI_AGAIN"))));
    return socket as unknown as TLSSocket;
  });
}

describe.skipIf(process.platform !== "linux")("Antigravity identity checks", () => {
  const prompt = "Error: Please sign in to view available models. Launch the CLI without arguments to sign in.";
  const failure = { code: 1, stdout: "", stderr: prompt, timedOut: false };

  beforeEach(() => googleAnswers(false));

  it("only takes the sign-in prompt as signed out when the SSH token file is absent or Google answers", async () => {
    vi.mocked(antigravityBinary).mockResolvedValue("agy");
    vi.mocked(run).mockResolvedValue(failure);
    const adapter = new AntigravityAdapter();
    const home = await mkdtemp(join(tmpdir(), "zerosub-agy-identity-"));
    try {
      await expect(adapter.identity(home)).resolves.toMatchObject({ signedIn: false });
      const directory = join(home, ".gemini", "antigravity-cli");
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "antigravity-oauth-token"), JSON.stringify({
        auth_method: "consumer",
        token: { refresh_token: "fixture", expiry: "2000-01-01T00:00:00Z" },
      }));
      await expect(adapter.identity(home)).rejects.toThrow("could not check the sign-in");
      // Online, the same prompt means Google refused the stored sign-in (revoked, say).
      googleAnswers(true);
      await expect(adapter.identity(home)).resolves.toMatchObject({ signedIn: false });
      vi.mocked(run).mockResolvedValue({ ...failure, stderr: 'oauth2: "invalid_grant" "Bad Request"' });
      await expect(adapter.identity(home)).resolves.toMatchObject({ signedIn: false });
      vi.mocked(run).mockResolvedValue({ ...failure, timedOut: true });
      await expect(adapter.identity(home)).rejects.toThrow("could not check the sign-in");
    } finally {
      await rm(home, { recursive: true });
    }
  });

  it.each([
    ["empty", { code: 0, stdout: "(@ao [], @ao [])\n", stderr: "", timedOut: false }, false],
    ["unlocked entry", { code: 0, stdout: "([objectpath '/item'], @ao [])", stderr: "", timedOut: false }, true],
    ["locked entry", { code: 0, stdout: "(@ao [], [objectpath '/item'])", stderr: "", timedOut: false }, true],
    ["unavailable", { code: 1, stdout: "", stderr: "Service unavailable", timedOut: false }, true],
    ["not running", {
      code: 1, stdout: "", timedOut: false,
      stderr: "Error: GDBus.Error:org.freedesktop.DBus.Error.ServiceUnknown: The name org.freedesktop.secrets was not provided by any .service files\n",
    }, false],
    ["without a session bus", { code: 1, stdout: "", stderr: "Error connecting: Cannot autolaunch D-Bus without X11 $DISPLAY\n", timedOut: false }, false],
  ] as const)("checks the desktop keyring when it is %s", async (_label, keyring, indeterminate) => {
    const home = await mkdtemp(join(tmpdir(), "zerosub-agy-desktop-"));
    const adapter = new AntigravityAdapter();
    vi.spyOn(adapter, "env").mockResolvedValue({
      HOME: home, SSH_CONNECTION: "", SSH_CLIENT: "", SSH_TTY: "", AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/fixture",
    });
    vi.mocked(antigravityBinary).mockResolvedValue("agy");
    vi.mocked(run).mockClear().mockImplementation(async (command) => command === "agy" ? failure : keyring);
    try {
      if (indeterminate) await expect(adapter.identity(null)).rejects.toThrow("could not check the sign-in");
      else {
        await expect(adapter.identity(null)).resolves.toMatchObject({ signedIn: false });
        const directory = join(home, ".gemini", "antigravity-cli");
        await mkdir(directory, { recursive: true });
        await writeFile(join(directory, "antigravity-oauth-token"), "fixture");
        await expect(adapter.identity(null)).rejects.toThrow("could not check the sign-in");
      }
      // gdbus's messages are matched in English, whatever the daemon's locale.
      expect(run).toHaveBeenCalledWith("gdbus", expect.any(Array), expect.objectContaining({ env: expect.objectContaining({ LC_ALL: "C" }) }));
    } finally {
      await rm(home, { recursive: true });
    }
  });

  it.each([
    ["explicitly selects file storage", { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" }],
    ["runs in an SSH session", { SSH_CONNECTION: "192.0.2.1 50000 192.0.2.2 22", AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "" }],
    // Not "could not check": that would list a CLI login that was never signed in ahead of a gateway.
    ["has no D-Bus session bus", { DBUS_SESSION_BUS_ADDRESS: "", SSH_CONNECTION: "", SSH_CLIENT: "", SSH_TTY: "", AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "" }],
  ])("uses only the token file when the CLI login %s", async (_label, storage) => {
    const home = await mkdtemp(join(tmpdir(), "zerosub-agy-file-only-"));
    const adapter = new AntigravityAdapter();
    vi.spyOn(adapter, "env").mockResolvedValue({ HOME: home, ...storage });
    vi.mocked(antigravityBinary).mockResolvedValue("agy");
    vi.mocked(run).mockClear().mockImplementation(async (command) => command === "agy" ? failure : {
      code: 0, stdout: "(@ao [], [objectpath '/item'])", stderr: "", timedOut: false,
    });
    try {
      await expect(adapter.identity(null)).resolves.toMatchObject({ signedIn: false });
      expect(run).toHaveBeenCalledTimes(1);
    } finally {
      await rm(home, { recursive: true });
    }
  });

  it("asks Google's token service through the proxy agy would use", async () => {
    const home = await mkdtemp(join(tmpdir(), "zerosub-agy-proxy-"));
    const adapter = new AntigravityAdapter();
    const proxy = { https_proxy: "", HTTPS_PROXY: "http://127.0.0.1:7890", no_proxy: "", NO_PROXY: "" };
    vi.spyOn(adapter, "env").mockResolvedValue({ HOME: home, SSH_CONNECTION: "paseo", ...proxy });
    vi.mocked(antigravityBinary).mockResolvedValue("agy");
    vi.mocked(run).mockResolvedValue(failure);
    const tunnel = { destroy: vi.fn() };
    vi.mocked(openTunnel).mockClear().mockResolvedValue(tunnel as never);
    googleAnswers(true);
    try {
      const directory = join(home, ".gemini", "antigravity-cli");
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "antigravity-oauth-token"), "fixture");
      await expect(adapter.identity(home)).resolves.toMatchObject({ signedIn: false });
      expect(openTunnel).toHaveBeenCalledWith("http://127.0.0.1:7890", "oauth2.googleapis.com", 443, expect.any(AbortSignal));
      expect(tlsConnect).toHaveBeenLastCalledWith(expect.objectContaining({ servername: "oauth2.googleapis.com", socket: tunnel }));
      vi.mocked(openTunnel).mockRejectedValue(new Error("Proxy connection failed"));
      await expect(adapter.identity(home)).rejects.toThrow("could not check the sign-in");
    } finally {
      await rm(home, { recursive: true });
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
    const probe = vi.mocked(processRunner.run)
      .mockResolvedValueOnce({ code: 1, stdout: "", stderr: "Please sign in.", timedOut: false })
      .mockResolvedValueOnce({ code, stdout, stderr: "", timedOut: false });
    const check = new AntigravityAdapter().identity(null, { fresh: true });
    if (signedOut) await expect(check).resolves.toMatchObject({ signedIn: false });
    else await expect(check).rejects.toThrow("could not confirm");
    expect(probe.mock.calls.map(([command]) => command)).toEqual(["fake-agy", "gdbus"]);
    expect(probe.mock.calls[1]?.[1]).toContain("org.freedesktop.Secret.Service.SearchItems");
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
      gateway: { extends: "antigravity", env: { AGY_LLM_GATEWAY_URL: "https://gateway.example.test" } },
    });
    expect(families).toMatchObject({ antigravity: "antigravity", work: "antigravity" });
    expect(families).not.toHaveProperty("separate");
    expect(families).not.toHaveProperty("key");
    expect(families).not.toHaveProperty("gateway");
    expect(familiesFromConfig({ antigravity: { env: { HOME: "/other" } } }).antigravity).toBeUndefined();
    expect(familiesFromConfig({ antigravity: { command: ["agy", "acp", "--app-data-dir=/other"] } }).antigravity).toBeUndefined();
  });

  it("recognises custom ACP Antigravity profiles and leaves independently configured ones alone", () => {
    const base = {
      extends: "acp",
      command: ["/home/me/.local/bin/agy", "acp", "--disable-telemetry", "--include-default-customizations=false", "--agent", "custom-agent"],
      env: { SSH_CONNECTION: "paseo" },
    };
    const families = familiesFromConfig({
      custom: base,
      versioned: { extends: "acp", command: ["/opt/bin/agy-1.6.0", "acp", "--agent", "worker"] },
      blankHome: { ...base, env: { HOME: "", SSH_CONNECTION: "paseo" } },
      disabled: { ...base, enabled: false },
      noExtends: { command: ["agy", "acp"] },
      noAcp: { extends: "acp", command: ["agy", "--agent", "custom-agent"] },
      otherBinary: { extends: "acp", command: ["my-agy", "acp"] },
      geminiDir: { extends: "acp", command: ["agy", "acp", "--gemini-dir", "/other"] },
      geminiDirEq: { extends: "acp", command: ["agy", "acp", "--gemini_dir=/other"] },
      appDataDir: { extends: "acp", command: ["agy", "acp", "--app-data-dir", "/other"] },
      appDataDirEq: { extends: "acp", command: ["agy", "acp", "--app_data_dir=/other"] },
      cliDirName: { extends: "acp", command: ["agy", "acp", "--cli_dir_name", "custom"] },
      endpoint: { extends: "acp", command: ["agy", "acp", "--cloud_code_endpoint=https://example.test"] },
      stubby: { extends: "acp", command: ["agy", "acp", "--use_stubby_auth"] },
      ownHome: { ...base, env: { HOME: "/other", SSH_CONNECTION: "paseo" } },
      ownProfile: { ...base, env: { USERPROFILE: "C:\\Users\\other" } },
      apiKey: { ...base, env: { GEMINI_API_KEY: "fixture" } },
      googleKey: { ...base, env: { GOOGLE_API_KEY: "fixture" } },
      adcCreds: { ...base, env: { GOOGLE_APPLICATION_CREDENTIALS: "/creds.json" } },
      adcAuth: { ...base, env: { AGY_ADC_AUTH: "1" } },
      gcpProject: { ...base, env: { GOOGLE_CLOUD_PROJECT: "proj" } },
      gcpLocation: { ...base, env: { GOOGLE_CLOUD_LOCATION: "us-central1" } },
    });
    expect(families).toMatchObject({
      antigravity: "antigravity",
      custom: "antigravity",
      versioned: "antigravity",
      blankHome: "antigravity",
    });
    const ignored = [
      "disabled", "noExtends", "noAcp", "otherBinary",
      "geminiDir", "geminiDirEq", "appDataDir", "appDataDirEq", "cliDirName", "endpoint", "stubby",
      "ownHome", "ownProfile", "apiKey", "googleKey", "adcCreds", "adcAuth", "gcpProject", "gcpLocation",
    ];
    for (const id of ignored) expect(families[id], id).toBeUndefined();

    // Custom ACP profiles stay routed even when the built-in antigravity entry is disabled.
    const builtInOff = familiesFromConfig({ antigravity: { enabled: false }, custom: base });
    expect(builtInOff.antigravity).toBeUndefined();
    expect(builtInOff.custom).toBe("antigravity");

    expect(acpCommand("antigravity", base)).toBe("/home/me/.local/bin/agy");
    expect(acpCommand("antigravity", { extends: "acp", command: ["cursor-agent", "acp"] })).toBeNull();
    expect(acpCommand("cursor", base)).toBeNull();
    expect(acpCommand("grok", base)).toBeNull();
  });

  it("resolves the agy binary from the built-in provider, falling back to custom ACP profiles and PATH", async () => {
    const { antigravityBinary } = await vi.importActual<typeof import("./binaries")>("./binaries");
    const dir = await mkdtemp(join(tmpdir(), "zerosub-agy-bin-"));
    const prev = process.env.PASEO_HOME;
    process.env.PASEO_HOME = dir;
    try {
      expect(await antigravityBinary()).toBe("agy");

      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "config.json"), JSON.stringify({
        agents: {
          providers: {
            "antigravity-custom": { extends: "acp", command: ["/opt/local/bin/agy", "acp", "--agent", "custom"] },
          },
        },
      }));
      expect(await antigravityBinary()).toBe("/opt/local/bin/agy");

      await writeFile(join(dir, "config.json"), JSON.stringify({
        agents: {
          providers: {
            antigravity: { command: ["/usr/local/bin/agy", "acp"] },
            "antigravity-custom": { extends: "acp", command: ["/opt/local/bin/agy", "acp", "--agent", "custom"] },
          },
        },
      }));
      expect(await antigravityBinary()).toBe("/usr/local/bin/agy");

      await writeFile(join(dir, "config.json"), JSON.stringify({
        agents: {
          providers: {
            antigravity: { enabled: false, command: ["/disabled/agy", "acp"] },
            "antigravity-custom": { extends: "acp", command: ["/opt/local/bin/agy", "acp", "--agent", "custom"] },
          },
        },
      }));
      expect(await antigravityBinary()).toBe("/opt/local/bin/agy");
    } finally {
      if (prev === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prev;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== "linux")("keeps the CLI environment and isolates the added sign-in", async () => {
    const adapter = new AntigravityAdapter();
    expect(await adapter.env(null)).toEqual({});
    expect(await adapter.env("/isolated")).toMatchObject({
      HOME: "/isolated", SSH_CONNECTION: "paseo", GEMINI_API_KEY: "", GOOGLE_APPLICATION_CREDENTIALS: "",
      AGY_LLM_GATEWAY_API_KEY: "", AGY_LLM_GATEWAY_URL: "",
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

  it("logs Antigravity usage command failures with redacted stderr and keeps the API error", async () => {
    const adapter = new AntigravityAdapter();
    vi.mocked(run).mockResolvedValueOnce({
      code: 2, stdout: "", timedOut: false,
      stderr: `Cookie: sid=secret; x=y refresh_token=refresh-secret ${"x".repeat(500)}`,
    });
    await expect(adapter.usage(null)).resolves.toMatchObject({
      windows: [], error: "Antigravity did not report usage. Check /usage inside agy.",
    });
    const logged = vi.mocked(console.warn).mock.calls.map((call) => call.join(" ")).join("\n");
    expect(logged).toContain("exit=2");
    expect(logged).toContain("timedOut=false");
    expect(logged).toContain("stderr=");
    expect(logged).not.toContain("sid=secret");
    expect(logged).not.toContain("refresh-secret");
    expect(logged.length).toBeLessThan(800);
  });

  it("logs Antigravity usage timeouts and parse failures without logging success", async () => {
    const adapter = new AntigravityAdapter();
    vi.mocked(run).mockResolvedValueOnce({ code: null, stdout: "", timedOut: true, stderr: "" });
    await adapter.usage(null);
    expect(vi.mocked(console.warn).mock.calls[0]!.join(" ")).toContain("timedOut=true");
    vi.mocked(console.warn).mockClear();
    vi.mocked(run).mockResolvedValueOnce({ code: 0, stdout: "not JSON", timedOut: false, stderr: "diagnostic" });
    await adapter.usage(null);
    const parseLog = vi.mocked(console.warn).mock.calls[0]!.join(" ");
    expect(parseLog).toContain("exit=0");
    expect(parseLog).toContain('stderr="diagnostic"');
    expect(parseLog).toContain("error=");
    vi.mocked(console.warn).mockClear();
    vi.mocked(run).mockResolvedValueOnce(success());
    const read = await adapter.usage(null);
    expect(read.windows.length).toBeGreaterThan(0);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform !== "linux")("launches a gateway account with its own credentials and proxy", async () => {
    const home = await mkdtemp(join(tmpdir(), "zerosub-agy-gateway-"));
    const adapter = new AntigravityAdapter();
    const baseUrl = "https://gateway.example.test";
    const proxy = "http://127.0.0.1:7890";
    const key = "gateway-test-key";
    const config = {
      keyKind: "api_key" as const, key, baseUrl: baseUrl + "/v1beta/",
      disableTelemetry: false, disableErrorReporting: false, disableNonessentialTraffic: false,
    };
    try {
      await expect(adapter.setApi(home, { ...config, baseUrl: "http://127.evil.test" })).rejects.toThrow("https://");
      await adapter.setApi(home, config);
      await adapter.setProxy(home, proxy);
      expect((await stat(join(home, "zerosub-gateway.json"))).mode & 0o777).toBe(0o600);
      expect(await adapter.api(home)).toEqual({ baseUrl, keyHint: "-key" });
      expect(await adapter.env(home)).toMatchObject({
        HOME: home, AGY_LLM_GATEWAY_URL: baseUrl, AGY_LLM_GATEWAY_API_KEY: key,
        AGY_LLM_GATEWAY_WIRE_PROTOCOL: "genai", GOOGLE_GEMINI_BASE_URL: "",
        HTTPS_PROXY: proxy,
      });
      await expect(adapter.setApi(home, { ...config, key: null, baseUrl: "https://elsewhere.example.test" }))
        .rejects.toThrow("Enter the key again");
      await adapter.setApi(home, { ...config, key: null, baseUrl });
      await adapter.setProxy(home, null);
      expect(await adapter.env(home)).not.toHaveProperty("HTTPS_PROXY");
      expect(await adapter.usage(home)).toMatchObject({ windows: [], error: "The Antigravity gateway manages usage." });
      await adapter.setApi(home, { ...config, baseUrl: "http://127.0.0.2:8080" });
      expect(await adapter.env(home)).toMatchObject({
        NO_PROXY: expect.stringMatching(/(?:^|,)127\.0\.0\.2(?:,|$)/),
        no_proxy: expect.stringMatching(/(?:^|,)127\.0\.0\.2(?:,|$)/),
      });
    } finally {
      await rm(home, { recursive: true });
    }
  });

  it.skipIf(process.platform !== "linux")("routes the next Paseo agent through the account picked in ZeroSub", async () => {
    const root = await mkdtemp(join(tmpdir(), "zerosub-agy-route-"));
    vi.stubEnv("PASEO_HOME", root);
    vi.stubEnv("ZEROSUB_LAUNCHER_DIR", join(root, "launchers"));
    const store = new StateStore();
    const service = new Service({
      claude: missingAdapter("claude"), codex: missingAdapter("codex"), antigravity: new AntigravityAdapter(),
    }, store);
    const paseo = {
      config: { get: async () => ({ config: { agents: { providers: {} } } }) },
      agents: {
        list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
        ref: () => ({ get: async () => null }),
      },
    } as never;
    try {
      const gateway = { family: "antigravity" as const, label: "Gateway", key: "gateway-test-key", baseUrl: "https://gateway.example.test" };
      const id = await service.addApiAccount(gateway);
      await expect(service.addApiAccount({ ...gateway, baseUrl: gateway.baseUrl + "/v1beta" })).rejects.toThrow("already added");
      await service.setNextAgent(id, true);
      const opened = await service.onSessionOpen({
        provider: "antigravity", agentId: "test-steer", workspaceId: "test-workspace", cwd: root,
        reason: "create", purpose: "interactive", env: { GEMINI_API_KEY: "other-key" },
      }, { paseo } as never);
      expect(opened?.env).toMatchObject({
        AGY_LLM_GATEWAY_API_KEY: gateway.key, AGY_LLM_GATEWAY_URL: gateway.baseUrl,
        AGY_LLM_GATEWAY_WIRE_PROTOCOL: "genai", GEMINI_API_KEY: "",
      });
      const state = await store.read();
      expect(state.bindings["test-steer"]).toMatchObject({ accountId: id, source: "user" });
      expect(state.nextAgent.antigravity).toBeNull();
      expect(JSON.stringify(state)).not.toContain(gateway.key);
      await store.update((draft) => {
        const gatewayAccount = draft.accounts.find((account) => account.id === id)!;
        draft.accounts.push({
          ...gatewayAccount, id: "antigravity-main", label: "CLI login", kind: "main",
          auth: "subscription", home: null, identity: null,
        });
        draft.defaults.antigravity = id;
      });
      service.setPreferences(preferences.schema.parse({ balanceNewAgents: true }));
      const balanced = await service.onSessionOpen({
        provider: "antigravity", agentId: "gateway-default", workspaceId: "test-workspace", cwd: root,
        reason: "create", purpose: "interactive", env: {},
      }, { paseo } as never);
      expect(balanced?.env.AGY_LLM_GATEWAY_URL).toBe(gateway.baseUrl);
    } finally {
      await service.stop();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it("rejects signing in again through an already active unified Google session", async () => {
    vi.mocked(run).mockResolvedValueOnce({
      code: 0, stdout: "Signed in as person@example.com (Google OAuth)\n", stderr: "", timedOut: false,
    });
    const adapter = new AntigravityAdapter();
    await expect(adapter.login(null)).rejects.toThrow(/unified Google session.*agy login/);
    expect(run).toHaveBeenCalledWith("fake-agy", ["login", "--status"], expect.objectContaining({ timeoutMs: 10_000 }));
  });

  it.skipIf(process.platform !== "linux")("starts the normal login when the unified session check is not signed in", async () => {
    const home = await mkdtemp(join(tmpdir(), "zerosub-agy-status-"));
    const command = join(home, "agy-stub");
    await writeFile(command, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    vi.mocked(antigravityBinary).mockResolvedValue(command);
    vi.mocked(run).mockResolvedValueOnce({ code: 1, stdout: "", stderr: "Not signed in", timedOut: false });
    const adapter = new AntigravityAdapter();
    try {
      const login = await adapter.login(null);
      expect(login).toBeInstanceOf(AntigravityLogin);
      expect(run).toHaveBeenCalledWith(command, ["login", "--status"], expect.anything());
      login.cancel();
      await login.finished;
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== "linux")("does not check host sign-in status for an isolated account", async () => {
    const home = await mkdtemp(join(tmpdir(), "zerosub-agy-isolated-status-"));
    const command = join(home, "agy-stub");
    await writeFile(command, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    vi.mocked(antigravityBinary).mockResolvedValue(command);
    const adapter = new AntigravityAdapter();
    try {
      const login = await adapter.login(home);
      expect(login).toBeInstanceOf(AntigravityLogin);
      expect(run).not.toHaveBeenCalled();
      login.cancel();
      await login.finished;
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== "linux")("explains a unified session refusal from acp login", async () => {
    const home = await mkdtemp(join(tmpdir(), "zerosub-agy-unified-login-"));
    const command = join(home, "agy-unified");
    await writeFile(command, "#!/bin/sh\nprintf '%s\\n' \"Error: unified Google session is active; run 'agy login' to sign in again\" >&2\nexit 1\n", { mode: 0o700 });
    try {
      const result = await new AntigravityLogin(command, { ...process.env, HOME: home }).finished;
      expect(result.ok).toBe(false);
      expect(result.message).toContain("unified Google session");
      expect(result.message).toContain("agy login");
      expect(result.message).not.toContain("fresh link");
    } finally {
      await rm(home, { recursive: true, force: true });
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

  it.skipIf(process.platform !== "linux")("reads the headless CLI's token file without mistaking it for a desktop sign-in", async () => {
    vi.mocked(run).mockImplementation((await vi.importActual<typeof import("./process")>("./process")).run);
    const home = await mkdtemp(join(tmpdir(), "zerosub-agy-identity-"));
    const dir = join(home, ".gemini", "antigravity-cli");
    try {
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "antigravity-oauth-token"), '{"auth_method":"consumer","id_token_email":"file@example.test"}');
      const keyring = join(home, "secret-tool");
      await writeFile(keyring, '#!/bin/sh\nprintf \'%s\\n\' \'{"auth_method":"consumer","id_token_email":"desktop@example.test"}\'\n', { mode: 0o700 });
      const env = { HOME: home, PATH: home };
      const desktop = { ...env, DBUS_SESSION_BUS_ADDRESS: "unix:path=/fixture" };
      await expect(signedInAntigravityEmail(env)).resolves.toBe("file@example.test");
      await expect(signedInAntigravityEmail(desktop)).resolves.toBe("desktop@example.test");
      await expect(signedInAntigravityEmail({ ...desktop, SSH_CONNECTION: "fixture" })).resolves.toBe("file@example.test");
      await expect(signedInAntigravityEmail({ ...env, GEMINI_API_KEY: "fixture" })).resolves.toBeNull();
    } finally {
      await rm(home, { recursive: true });
    }
  });

  it.skipIf(process.platform !== "linux")("discovers a real CLI sign-in and pauses it when the same account is already used", async () => {
    const root = await mkdtemp(join(tmpdir(), "zerosub-agy-cli-discovery-"));
    vi.stubEnv("PASEO_HOME", root);
    vi.stubEnv("ZEROSUB_LAUNCHER_DIR", join(root, "launchers"));
    const store = new StateStore();
    const adapter = new AntigravityAdapter();
    const signedOut: Identity = { signedIn: false, email: null, identity: null, organization: null, plan: null };
    const signedIn: Identity = { ...signedOut, signedIn: true, email: "person@example.test", identity: "antigravity|person@example.test" };
    vi.spyOn(adapter, "available").mockResolvedValue({ ok: true, detail: null });
    const identify = vi.spyOn(adapter, "identity").mockResolvedValue(signedOut);
    vi.spyOn(adapter, "usage").mockResolvedValue({ fetchedAt: new Date().toISOString(), windows: [], error: null, cached: false, resets: null });
    const services: Service[] = [];
    const start = async () => {
      const service = new Service({ claude: missingAdapter("claude"), codex: missingAdapter("codex"), antigravity: adapter }, store);
      services.push(service);
      await service.start();
      await service.stop();
    };
    try {
      await start();
      expect(findAccount(await store.read(), "antigravity-main")).toBeUndefined();
      expect(shownFamilies([], true)).toContain("antigravity");
      await store.update((draft) => {
        draft.accounts.push(StoredAccountSchema.parse({
          id: "antigravity-managed", family: "antigravity", kind: "managed", auth: "subscription",
          label: "Managed", home: join(root, "managed"), signedIn: true,
          identity: signedIn.identity, email: signedIn.email, createdAt: new Date().toISOString(),
        }));
        draft.defaults.antigravity = "antigravity-managed";
      });
      identify.mockResolvedValue(signedIn);
      await start();
      const state = await store.read();
      expect(findAccount(state, "antigravity-main")).toMatchObject({
        email: signedIn.email, signedIn: true, disabled: true, pausedFor: "antigravity-managed",
      });
      expect(state.defaults.antigravity).toBe("antigravity-managed");

      await store.update((draft) => {
        const cli = findAccount(draft, "antigravity-main")!;
        cli.disabled = false;
        delete cli.pausedFor;
        draft.nextAgent.antigravity = { accountId: cli.id, until: new Date(Date.now() + 60_000).toISOString() };
      });
      await start();
      expect(findAccount(await store.read(), "antigravity-main")?.disabled).toBe(false);
      expect((await store.read()).nextAgent.antigravity?.accountId).toBe("antigravity-main");

      await store.update((draft) => { draft.nextAgent.antigravity = null; });
      await start();
      expect(findAccount(await store.read(), "antigravity-main")?.disabled).toBe(true);

      await store.update((draft) => {
        const cli = findAccount(draft, "antigravity-main")!;
        const managed = findAccount(draft, "antigravity-managed")!;
        cli.disabled = false;
        delete cli.pausedFor;
        managed.disabled = true;
        managed.pausedFor = cli.id;
        draft.defaults.antigravity = cli.id;
      });
      identify.mockImplementation(async (home) => home ? signedIn : {
        ...signedIn, email: "different@example.test", identity: "antigravity|different@example.test",
      });
      await start();
      expect(findAccount(await store.read(), "antigravity-managed")).toMatchObject({ disabled: false });
      expect(findAccount(await store.read(), "antigravity-managed")?.pausedFor).toBeUndefined();
    } finally {
      await Promise.all(services.map((service) => service.stop()));
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it.skipIf(process.platform !== "linux")("keeps new agents off a gateway when the CLI sign-in couldn't be checked", async () => {
    const root = await mkdtemp(join(tmpdir(), "zerosub-agy-unchecked-"));
    vi.stubEnv("PASEO_HOME", root);
    vi.stubEnv("ZEROSUB_LAUNCHER_DIR", join(root, "launchers"));
    const store = new StateStore();
    const adapter = new AntigravityAdapter();
    vi.spyOn(adapter, "available").mockResolvedValue({ ok: true, detail: null });
    // `agy models` failing for a reason other than a sign-out, such as no network yet at boot.
    vi.spyOn(adapter, "identity").mockRejectedValue(new Error("Antigravity could not check the sign-in."));
    vi.spyOn(adapter, "usage").mockResolvedValue({ fetchedAt: new Date().toISOString(), windows: [], error: null, cached: false, resets: null });
    const service = new Service({ claude: missingAdapter("claude"), codex: missingAdapter("codex"), antigravity: adapter }, store);
    const paseo = {
      config: { get: async () => ({ config: { agents: { providers: {} } } }) },
      agents: {
        list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
        ref: () => ({ get: async () => null }),
      },
    } as never;
    try {
      await service.addApiAccount({ family: "antigravity", label: "Gateway", key: "gateway-test-key", baseUrl: "https://gateway.example.test" });
      await service.start();
      await service.stop();
      expect(findAccount(await store.read(), "antigravity-main")).toMatchObject({ signedIn: false });
      const opened = await service.onSessionOpen({
        provider: "antigravity", agentId: "new-agent", workspaceId: "test-workspace", cwd: root,
        reason: "create", purpose: "interactive", env: {},
      }, { paseo } as never);
      expect(opened?.env).not.toHaveProperty("AGY_LLM_GATEWAY_URL");
      expect((await store.read()).sessions["new-agent"]?.accountId).toBe("antigravity-main");
    } finally {
      await service.stop();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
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

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StateViewSchema } from "../shared/model";
import { manageNotebookLM } from "../shared/rpc";
import { NotebookLMMonitor, changeNotebookLM, notebookLMRegistry, parseNotebookLMUsage } from "./notebooklm";
import type { RunResult, run } from "./process";
import { Service } from "./service";
import { StateStore } from "./state";

const okPayload = () => ({
  ok: true,
  status: "ready",
  windows: {
    five_hour: { remaining_percent: 70.5, resets_at: "2026-12-05T20:48:49+08:00" },
    weekly: { remaining_percent: 98, resets_at: "2026-12-09T20:48:49+08:00" },
  },
});

const okRun = (stdout = JSON.stringify(okPayload())): RunResult => ({
  code: 0,
  stdout,
  stderr: "",
  timedOut: false,
});

const failedRun = (stdout: string): RunResult => ({ code: 3, stdout, stderr: "", timedOut: false });
const profileOf = (options: Parameters<typeof run>[2]) => options?.env?.NOTEBOOKLM_PROFILE;

let directory: string;
let cachePath: string;
let now: number;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "zerosub-nlm-"));
  cachePath = join(directory, "notebooklm-usage.json");
  now = Date.parse("2026-12-05T12:00:00Z");
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(directory, { recursive: true, force: true });
});

function createMonitor(runner: typeof run = async () => okRun()) {
  return new NotebookLMMonitor(runner, () => now, cachePath, "/tmp/notebooklm_cli.py", async () => [
    { home: "/profiles/default", label: "alice" },
    { home: "/profiles/study-a", label: "bob" },
    { home: "/profiles/study-b", label: "carol" },
  ]);
}

describe("NotebookLM usage", () => {
  it("parses normal JSON from the last line and converts remaining_percent to usedPercent", () => {
    const stdout = `warning line\n${JSON.stringify(okPayload())}\n`;
    const parsed = parseNotebookLMUsage(stdout);
    expect(parsed).toEqual({
      ok: true,
      windows: [
        { id: "five_hour", label: "5-hour", usedPercent: 29.5, resetsAt: "2026-12-05T12:48:49.000Z" },
        { id: "weekly", label: "Weekly", usedPercent: 2, resetsAt: "2026-12-09T12:48:49.000Z" },
      ],
    });
  });

  it("keeps a missing single window or missing resets_at as null instead of dropping the row", () => {
    const partial = parseNotebookLMUsage(JSON.stringify({
      ok: true,
      status: "ready",
      windows: {
        five_hour: null,
        weekly: { remaining_percent: 80, resets_at: null },
      },
    }));
    expect(partial).toEqual({
      ok: true,
      windows: [
        { id: "five_hour", label: "5-hour", usedPercent: null, resetsAt: null },
        { id: "weekly", label: "Weekly", usedPercent: 20, resetsAt: null },
      ],
    });
    expect(() => parseNotebookLMUsage(JSON.stringify({
      ok: true,
      status: "ready",
      windows: { five_hour: null, weekly: null },
    }))).toThrow();
  });

  it("parses ok:false JSON by code without throwing and handles missing code as generic failure", () => {
    const authExpired = JSON.stringify({ ok: false, code: "auth_expired", reason: "Session expired" });
    expect(parseNotebookLMUsage(authExpired)).toEqual({ ok: false, code: "auth_expired" });
    expect(parseNotebookLMUsage(JSON.stringify({ ok: false }))).toEqual({ ok: false, code: "error" });
  });

  it("reads all three configured profiles and keeps their account names and windows separate", async () => {
    const fiveHourRemaining: Record<string, number> = { default: 70.5, "study-a": 80, "study-b": 90 };
    const runner = vi.fn(async (_command: string, _args: readonly string[], options: Parameters<typeof run>[2]) => {
      const profile = profileOf(options)!;
      const payload = okPayload();
      payload.windows.five_hour.remaining_percent = fiveHourRemaining[profile]!;
      payload.windows.weekly.remaining_percent = fiveHourRemaining[profile]! - 10;
      return okRun(JSON.stringify(payload));
    });
    const subject = createMonitor(runner);
    await subject.refresh();

    expect(subject.view()).toMatchObject({ status: "ok", refreshing: false, error: null });
    expect(subject.view().accounts.map((account) => ({
      profile: account.profile,
      label: account.label,
      status: account.status,
      fiveHourUsed: account.windows[0]?.usedPercent,
      weeklyUsed: account.windows[1]?.usedPercent,
    }))).toEqual([
      { profile: "default", label: "alice", status: "ok", fiveHourUsed: 29.5, weeklyUsed: 39.5 },
      { profile: "study-a", label: "bob", status: "ok", fiveHourUsed: 20, weeklyUsed: 30 },
      { profile: "study-b", label: "carol", status: "ok", fiveHourUsed: 10, weeklyUsed: 20 },
    ]);
    for (const profile of ["default", "study-a", "study-b"]) {
      expect(runner).toHaveBeenCalledWith(
        "python3",
        ["/tmp/notebooklm_cli.py", "auth", "usage"],
        { timeoutMs: 30_000, env: expect.objectContaining({ NOTEBOOKLM_PROFILE: profile }) },
      );
    }
    const cached = JSON.parse(await readFile(cachePath, "utf8"));
    expect(cached.accounts.map((account: { profile: string }) => account.profile)).toEqual(["default", "study-a", "study-b"]);
  });

  it("marks only the failing profile as logged out and keeps the other two fresh", async () => {
    const runner = vi.fn(async (_command: string, _args: readonly string[], options: Parameters<typeof run>[2]) => {
      if (profileOf(options) === "study-a") {
        return failedRun(JSON.stringify({ ok: false, code: "auth_expired", reason: "secret-auth-detail" }));
      }
      return okRun();
    });
    const subject = createMonitor(runner);
    await subject.refresh();

    expect(subject.view().status).toBe("stale");
    expect(subject.view().accounts.map((account) => ({
      profile: account.profile,
      status: account.status,
      windows: account.windows.length,
      error: account.error,
    }))).toEqual([
      { profile: "default", status: "ok", windows: 2, error: null },
      { profile: "study-a", status: "error", windows: 0, error: "Unknown / login required" },
      { profile: "study-b", status: "ok", windows: 2, error: null },
    ]);
    expect(JSON.stringify(subject.view())).not.toContain("secret");
  });

  it.each([
    ["non-zero exit", { code: 1, stdout: "", stderr: "secret-stderr-token", timedOut: false }],
    ["timeout", { code: null, stdout: "", stderr: "", timedOut: true }],
    ["invalid json", { code: 0, stdout: "not-json-secret", stderr: "", timedOut: false }],
    ["missing binary", { code: null, stdout: "", stderr: "ENOENT", timedOut: false }],
  ])("marks every profile unknown when all fail (%s) without leaking output", async (_kind, failure) => {
    const runner = vi.fn(async (): Promise<RunResult> => failure);
    const subject = createMonitor(runner);
    await subject.refresh();
    expect(subject.view()).toMatchObject({ status: "error", refreshing: false, error: "Unknown / login required" });
    expect(subject.view().accounts.map((account) => ({
      profile: account.profile,
      label: account.label,
      status: account.status,
      windows: account.windows,
      error: account.error,
    }))).toEqual([["default", "alice"], ["study-a", "bob"], ["study-b", "carol"]].map(([profile, label]) => ({
      profile,
      label,
      status: "error",
      windows: [],
      error: "Unknown / login required",
    })));
    expect(JSON.stringify(subject.view())).not.toContain("secret");
    await expect(readFile(cachePath)).rejects.toHaveProperty("code", "ENOENT");
  });

  it("restores cached windows per profile and clears only an expired login", async () => {
    await createMonitor().refresh();
    const runner = vi.fn(async (_command: string, _args: readonly string[], options: Parameters<typeof run>[2]) => {
      const profile = profileOf(options);
      if (profile === "default") return failedRun(JSON.stringify({ ok: false, code: "rate_limited" }));
      if (profile === "study-a") return failedRun(JSON.stringify({ ok: false, code: "auth_required" }));
      return okRun();
    });
    const subject = createMonitor(runner);
    await subject.start();

    expect(subject.view().accounts.map((account) => ({
      profile: account.profile,
      status: account.status,
      windows: account.windows.length,
      error: account.error,
    }))).toEqual([
      { profile: "default", status: "stale", windows: 2, error: "Stale / unknown (rate limited)" },
      { profile: "study-a", status: "error", windows: 0, error: "Unknown / login required" },
      { profile: "study-b", status: "ok", windows: 2, error: null },
    ]);
    const cached = JSON.parse(await readFile(cachePath, "utf8"));
    expect(cached.accounts.map((account: { profile: string }) => account.profile)).toEqual(["default", "study-b"]);
  });

  it("shares in-flight refreshes, throttles them, and integrates with Service.view", async () => {
    const pending: Array<(value: RunResult) => void> = [];
    const runner = vi.fn(() => new Promise<RunResult>((resolve) => { pending.push(resolve); }));
    const finishAll = () => pending.splice(0).forEach((resolve) => resolve(okRun()));
    const subject = createMonitor(runner);

    const first = subject.refresh();
    expect(subject.refresh(true)).toBe(first);
    await vi.waitFor(() => expect(runner).toHaveBeenCalledTimes(3));
    finishAll();
    await first;

    now += 14_999;
    await subject.refresh(true);
    expect(runner).toHaveBeenCalledTimes(3);

    now += 1;
    const second = subject.refresh(true);
    await vi.waitFor(() => expect(runner).toHaveBeenCalledTimes(6));
    finishAll();
    await second;

    now += 599_999;
    await subject.refresh();
    expect(runner).toHaveBeenCalledTimes(6);

    now += 1;
    const third = subject.refresh();
    await vi.waitFor(() => expect(runner).toHaveBeenCalledTimes(9));
    finishAll();
    await third;

    const service = new Service(
      {} as never,
      new StateStore(join(directory, "state.json")),
      { resolve: async () => ({}) } as never,
      { locate: async () => null } as never,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      subject,
    );
    const paseo = { agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }) } } as never;
    const state = await service.view(paseo, false);
    expect(StateViewSchema.parse(state).notebooklm?.accounts.map((account) => account.profile)).toEqual(["default", "study-a", "study-b"]);
    await service.stop();
  });
});

it("accepts a rename only with a non-blank label", () => {
  const input = manageNotebookLM.input;
  expect(input.parse({ profile: "work", action: "rename", label: " Study " })).toMatchObject({ label: "Study" });
  expect(input.safeParse({ profile: "work", action: "rename" }).success).toBe(false);
  expect(input.safeParse({ profile: "work", action: "rename", label: "  " }).success).toBe(false);
  expect(input.safeParse({ profile: "work", action: "disable" }).success).toBe(true);
});

it("logs in and registers a second local profile, then disables, enables and unregisters it", async () => {
  const home = join(directory, "nlm");
  const paseo = join(directory, "paseo");
  const executable = join(home, "venv", "bin", "notebooklm");
  const scriptDir = join(directory, ".agents", "skills", "notebooklm", "scripts");
  const local = join(home, "profiles", "personal");
  await Promise.all([mkdir(join(home, "venv", "bin"), { recursive: true }), mkdir(scriptDir, { recursive: true }), mkdir(local, { recursive: true })]);
  await writeFile(join(local, "storage_state.json"), "{}");
  await writeFile(executable, `#!/bin/sh
set -eu
test "$1" = --profile
test "$3" = login
mkdir -p "$NOTEBOOKLM_HOME/profiles/$2"
printf '{}' > "$NOTEBOOKLM_HOME/profiles/$2/storage_state.json"
`, { mode: 0o700 });
  await writeFile(join(scriptDir, "notebooklm_cli.py"), `
import json, os
print(json.dumps(dict(ok=True, status="ready", windows={
  "five_hour": {"remaining_percent": 90 if os.environ["NOTEBOOKLM_PROFILE"] == "work" else 50},
  "weekly": {"remaining_percent": 80},
})))
`);
  const cmd = (...args: string[]) => promisify(execFile)("scripts/notebooklm", args, {
    env: { ...process.env, HOME: directory, PASEO_HOME: paseo, NOTEBOOKLM_HOME: home },
  });
  await cmd("register", "personal");
  await cmd("login", "work");
  vi.stubEnv("PASEO_HOME", paseo);
  const runner = vi.fn(async (_command, _args, options) => {
    const data = okPayload();
    data.windows.five_hour.remaining_percent = profileOf(options) === "work" ? 90 : 50;
    return okRun(JSON.stringify(data));
  }) as typeof run;
  try {
    const monitor = new NotebookLMMonitor(runner, () => now, cachePath);
    await monitor.start();
    expect(monitor.view().accounts.map(({ profile, windows }) => [profile, windows[0]?.usedPercent])).toEqual([["personal", 50], ["work", 10]]);
    expect(JSON.parse((await cmd("pick")).stdout).chosen).toBe("work");
    await cmd("disable", "work");
    await expect(cmd("--profile", "work", "auth", "usage")).rejects.toHaveProperty("code", 2);
    expect(JSON.parse((await cmd("pick")).stdout).chosen).toBe("personal");
    await cmd("enable", "work");
    expect(JSON.parse((await cmd("pick")).stdout).chosen).toBe("work");
    await expect(cmd("remove", "work")).rejects.toHaveProperty("code", 2);
    await expect(cmd("rename", "work", "  ")).rejects.toHaveProperty("code", 2);
    await expect(cmd("rename", "missing", "Work")).rejects.toHaveProperty("code", 2);
    expect(JSON.parse((await cmd("rename", "work", " Work notes ")).stdout)).toEqual({ ok: true, profile: "work", action: "rename", label: "Work notes" });
    await monitor.reloadAccounts();
    expect(monitor.view().accounts.map(({ label }) => label)).toEqual(["personal", "Work notes"]);
    await changeNotebookLM("work", "rename", "Study");
    expect((await notebookLMRegistry()).notebooklmAccounts.find((account) => account.label === "Study")).toMatchObject({ autoLabel: false });
    await monitor.refresh();
    await cmd("remove", "work", "--yes");
    expect(JSON.parse((await cmd("pick")).stdout).chosen).toBe("personal");
    const restarted = new NotebookLMMonitor(runner, () => now, cachePath);
    await restarted.start();
    expect(restarted.view().accounts.map(({ profile }) => profile)).toEqual(["personal"]);
    await expect(readFile(join(home, "profiles", "work", "storage_state.json"), "utf8")).resolves.toBe("{}");
  } finally {
    vi.unstubAllEnvs();
  }
});

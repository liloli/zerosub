import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StateViewSchema } from "../shared/model";
import { NotebookLMMonitor, parseNotebookLMUsage } from "./notebooklm";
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
const profileOf = (args: readonly string[]) => args[args.indexOf("--profile") + 1];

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
  return new NotebookLMMonitor(runner, () => now, cachePath, "/tmp/notebooklm_cli.py", undefined, join(directory, "profiles"));
}

async function writeProfileEmail(profile: string, email: string) {
  const root = join(directory, "profiles", profile);
  await mkdir(root, { recursive: true });
  await writeFile(join(root, "storage_state.json"), JSON.stringify({ notebooklm: { account: { email } } }));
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
    await Promise.all([
      writeProfileEmail("default", "alice@example.com"),
      writeProfileEmail("free1", "bob@example.com"),
      writeProfileEmail("free2", "carol@example.com"),
    ]);
    const fiveHourRemaining: Record<string, number> = { default: 70.5, free1: 80, free2: 90 };
    const runner = vi.fn(async (_command: string, args: readonly string[]) => {
      const profile = profileOf(args)!;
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
      { profile: "free1", label: "bob", status: "ok", fiveHourUsed: 20, weeklyUsed: 30 },
      { profile: "free2", label: "carol", status: "ok", fiveHourUsed: 10, weeklyUsed: 20 },
    ]);
    for (const profile of ["default", "free1", "free2"]) {
      expect(runner).toHaveBeenCalledWith(
        "python3",
        ["/tmp/notebooklm_cli.py", "--profile", profile, "auth", "usage"],
        { timeoutMs: 30_000 },
      );
    }
    const cached = JSON.parse(await readFile(cachePath, "utf8"));
    expect(cached.accounts.map((account: { profile: string }) => account.profile)).toEqual(["default", "free1", "free2"]);
  });

  it("marks only the failing profile as logged out and keeps the other two fresh", async () => {
    const runner = vi.fn(async (_command: string, args: readonly string[]) => {
      if (profileOf(args) === "free1") {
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
      { profile: "free1", status: "error", windows: 0, error: "Unknown / login required" },
      { profile: "free2", status: "ok", windows: 2, error: null },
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
    }))).toEqual(["default", "free1", "free2"].map((profile) => ({
      profile,
      label: profile,
      status: "error",
      windows: [],
      error: "Unknown / login required",
    })));
    expect(JSON.stringify(subject.view())).not.toContain("secret");
    await expect(readFile(cachePath)).rejects.toHaveProperty("code", "ENOENT");
  });

  it("restores cached windows per profile and clears only an expired login", async () => {
    await createMonitor().refresh();
    const runner = vi.fn(async (_command: string, args: readonly string[]) => {
      const profile = profileOf(args);
      if (profile === "default") return failedRun(JSON.stringify({ ok: false, code: "rate_limited" }));
      if (profile === "free1") return failedRun(JSON.stringify({ ok: false, code: "auth_required" }));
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
      { profile: "free1", status: "error", windows: 0, error: "Unknown / login required" },
      { profile: "free2", status: "ok", windows: 2, error: null },
    ]);
    const cached = JSON.parse(await readFile(cachePath, "utf8"));
    expect(cached.accounts.map((account: { profile: string }) => account.profile)).toEqual(["default", "free2"]);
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
    expect(StateViewSchema.parse(state).notebooklm?.accounts.map((account) => account.profile)).toEqual(["default", "free1", "free2"]);
    await service.stop();
  });
});

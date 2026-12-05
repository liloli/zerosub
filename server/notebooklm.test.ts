import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StateViewSchema } from "../shared/model";
import { NotebookLMMonitor, parseNotebookLMUsage } from "./notebooklm";
import type { RunResult } from "./process";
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

function createMonitor(runner: (...args: unknown[]) => Promise<RunResult> = vi.fn(async () => okRun())) {
  return new NotebookLMMonitor(runner as never, () => now, cachePath, "/tmp/notebooklm_cli.py");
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

  it("parses ok:false JSON by code without throwing and handles missing code as generic failure", async () => {
    const authExpired = JSON.stringify({ ok: false, code: "auth_expired", reason: "Session expired" });
    expect(parseNotebookLMUsage(authExpired)).toEqual({ ok: false, code: "auth_expired" });
    expect(parseNotebookLMUsage(JSON.stringify({ ok: false }))).toEqual({ ok: false, code: "error" });

    // Existing valid cache should be cleared when auth is invalid (ok: false).
    await createMonitor().refresh();
    const subject = createMonitor(vi.fn(async (): Promise<RunResult> => ({
      code: 3,
      stdout: authExpired,
      stderr: "",
      timedOut: false,
    })));
    await subject.start();
    expect(subject.view()).toMatchObject({
      status: "error",
      windows: [],
      lastSuccessAt: null,
      error: "Unknown / login required",
      refreshing: false,
    });

    // Cached data + rate limit (ok: false) marks stale with Stale / unknown.
    await createMonitor().refresh();
    const rateLimited = createMonitor(vi.fn(async (): Promise<RunResult> => ({
      code: 3,
      stdout: JSON.stringify({ ok: false, code: "rate_limited", reason: "Rate limited" }),
      stderr: "",
      timedOut: false,
    })));
    await rateLimited.start();
    expect(rateLimited.view()).toMatchObject({
      status: "stale",
      windows: [
        { id: "five_hour", label: "5-hour", usedPercent: 29.5, resetsAt: "2026-12-05T12:48:49.000Z" },
        { id: "weekly", label: "Weekly", usedPercent: 2, resetsAt: "2026-12-09T12:48:49.000Z" },
      ],
      error: "Stale / unknown (rate limited)",
    });

    // Cached data + ok:false without code falls back to generic stale failure.
    await createMonitor().refresh();
    const genericFailure = createMonitor(vi.fn(async (): Promise<RunResult> => ({
      code: 3,
      stdout: JSON.stringify({ ok: false }),
      stderr: "",
      timedOut: false,
    })));
    await genericFailure.start();
    expect(genericFailure.view()).toMatchObject({
      status: "stale",
      error: "Stale / unknown",
    });
  });

  it.each([
    ["non-zero exit", { code: 1, stdout: "", stderr: "secret-stderr-token", timedOut: false }],
    ["timeout", { code: null, stdout: "", stderr: "", timedOut: true }],
    ["invalid json", { code: 0, stdout: "not-json-secret", stderr: "", timedOut: false }],
    ["missing binary", { code: null, stdout: "", stderr: "ENOENT", timedOut: false }],
  ])("handles command failure (%s) safely without leaking output", async (_kind, failure) => {
    const runner = vi.fn(async (): Promise<RunResult> => failure);
    const subject = createMonitor(runner);
    await subject.refresh();
    expect(subject.view()).toMatchObject({
      status: "error",
      windows: [],
      refreshing: false,
      error: "Unknown / login required",
    });
    expect(JSON.stringify(subject.view())).not.toContain("secret");
    await expect(readFile(cachePath)).rejects.toHaveProperty("code", "ENOENT");

    // Restores cached windows as stale when a prior cache exists and command fails.
    await createMonitor().refresh();
    const staleSubject = createMonitor(runner);
    await staleSubject.start();
    expect(staleSubject.view()).toMatchObject({
      status: "stale",
      windows: [
        { id: "five_hour", label: "5-hour", usedPercent: 29.5, resetsAt: "2026-12-05T12:48:49.000Z" },
        { id: "weekly", label: "Weekly", usedPercent: 2, resetsAt: "2026-12-09T12:48:49.000Z" },
      ],
      error: "Stale / unknown",
    });
  });

  it("shares in-flight requests, throttles refreshes, and integrates with Service.view", async () => {
    let finish!: (value: RunResult) => void;
    const runner = vi.fn(() => new Promise<RunResult>((resolve) => { finish = resolve; }));
    const subject = createMonitor(runner);

    const first = subject.refresh();
    expect(subject.refresh(true)).toBe(first);
    await vi.waitFor(() => expect(runner).toHaveBeenCalledOnce());
    expect(runner).toHaveBeenCalledWith("python3", ["/tmp/notebooklm_cli.py", "auth", "usage"], { timeoutMs: 30_000 });

    finish(okRun());
    await first;
    const cached = JSON.parse(await readFile(cachePath, "utf8"));
    expect(cached).toEqual({ fetchedAt: new Date(now).toISOString(), windows: subject.view().windows });

    // Respects 15s manual throttle and 10m automatic throttle.
    now += 14_999;
    await subject.refresh(true);
    expect(runner).toHaveBeenCalledOnce();

    now += 1;
    const second = subject.refresh(true);
    await vi.waitFor(() => expect(runner).toHaveBeenCalledTimes(2));
    finish(okRun());
    await second;

    now += 599_999;
    await subject.refresh();
    expect(runner).toHaveBeenCalledTimes(2);

    now += 1;
    const third = subject.refresh();
    await vi.waitFor(() => expect(runner).toHaveBeenCalledTimes(3));
    finish(okRun());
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
    expect(StateViewSchema.parse(state).notebooklm?.status).toBe("ok");
    await service.stop();
  });
});

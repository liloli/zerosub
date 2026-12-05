import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { NotebookLMViewSchema, type NotebookLMView } from "../shared/model";
import { readJson, writeJsonAtomic } from "./json-file";
import { dataDir } from "./paths";
import { run } from "./process";

const REFRESH_MS = 10 * 60_000;
const MANUAL_THROTTLE_MS = 15_000;
const DEFAULT_SCRIPT = join(homedir(), ".agents", "skills", "notebooklm", "scripts", "notebooklm_cli.py");

const WindowSchema = z.object({
  remaining_percent: z.number().finite().min(0).max(100),
  resets_at: z.string().nullable().optional(),
});

const SuccessPayloadSchema = z.object({
  ok: z.literal(true),
  status: z.string(),
  windows: z.object({
    five_hour: WindowSchema.nullable().optional(),
    weekly: WindowSchema.nullable().optional(),
  }),
});

const CacheSchema = z.object({
  fetchedAt: z.string().datetime(),
  windows: NotebookLMViewSchema.shape.windows,
});

export type NotebookLMParseResult =
  | { ok: true; windows: NotebookLMView["windows"] }
  | { ok: false; code: string };

/** Parses the last JSON line from `notebooklm_cli.py auth usage` into ZeroSub `UsageWindow`s. */
export function parseNotebookLMUsage(stdout: string): NotebookLMParseResult {
  const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const lastLine = lines.at(-1);
  if (!lastLine) throw new Error("NotebookLM usage returned empty output.");

  const raw: unknown = JSON.parse(lastLine);
  if (raw && typeof raw === "object" && (raw as { ok?: unknown }).ok === false) {
    const rawCode = (raw as { code?: unknown }).code;
    const code = typeof rawCode === "string" && rawCode.trim() ? rawCode.trim() : "error";
    return { ok: false, code };
  }

  const parsed = SuccessPayloadSchema.parse(raw);
  const windows: NotebookLMView["windows"] = [];
  let validCount = 0;
  for (const [id, label] of [["five_hour", "5-hour"], ["weekly", "Weekly"]] as const) {
    const entry = parsed.windows[id];
    if (!entry) {
      windows.push({ id, label, usedPercent: null, resetsAt: null });
      continue;
    }
    validCount += 1;
    const parsedReset = typeof entry.resets_at === "string" ? Date.parse(entry.resets_at) : NaN;
    windows.push({
      id,
      label,
      usedPercent: Math.max(0, Math.min(100, 100 - entry.remaining_percent)),
      resetsAt: Number.isFinite(parsedReset) ? new Date(parsedReset).toISOString() : null,
    });
  }
  if (validCount === 0) throw new Error("NotebookLM usage windows are unavailable.");
  return { ok: true, windows };
}

/** Read-only NotebookLM quota monitor; never participates in account routing. */
export class NotebookLMMonitor {
  private state: NotebookLMView = {
    status: "loading",
    refreshing: false,
    windows: [],
    lastSuccessAt: null,
    lastAttemptAt: null,
    error: null,
  };
  private inFlight: Promise<void> | null = null;

  constructor(
    private readonly runner: typeof run = run,
    private readonly now = Date.now,
    private readonly path = join(dataDir(), "notebooklm-usage.json"),
    private readonly scriptPath = DEFAULT_SCRIPT,
  ) {}

  view(): NotebookLMView {
    return { ...this.state };
  }

  async start(): Promise<void> {
    try {
      const cached = CacheSchema.safeParse(await readJson(this.path));
      if (cached.success) {
        this.state = { ...this.state, status: "stale", windows: cached.data.windows, lastSuccessAt: cached.data.fetchedAt };
      }
    } catch { /* A failed cache read must not prevent a fresh request. */ }
    await this.refresh();
  }

  // Called by the service's existing upkeep timer; no additional poller.
  refresh(manual = false): Promise<void> {
    if (this.inFlight) return this.inFlight;
    const now = this.now();
    if (this.state.lastAttemptAt && now - Date.parse(this.state.lastAttemptAt) < (manual ? MANUAL_THROTTLE_MS : REFRESH_MS)) {
      return Promise.resolve();
    }
    this.state = { ...this.state, refreshing: true, lastAttemptAt: new Date(now).toISOString() };
    this.inFlight = this.fetch().finally(() => {
      this.state = { ...this.state, refreshing: false };
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async fetch(): Promise<void> {
    try {
      const result = await this.runner("python3", [this.scriptPath, "auth", "usage"], { timeoutMs: 30_000 });
      if (result.timedOut || (result.code !== 0 && result.code !== 3)) {
        throw new Error("NotebookLM usage command failed.");
      }
      const parsed = parseNotebookLMUsage(result.stdout);
      if (!parsed.ok) {
        if (parsed.code === "rate_limited" && this.state.lastSuccessAt) {
          this.state = { ...this.state, status: "stale", error: "Stale / unknown (rate limited)" };
        } else if (parsed.code === "auth_expired" || parsed.code === "auth_required") {
          this.state = { ...this.state, status: "error", windows: [], lastSuccessAt: null, error: "Unknown / login required" };
        } else if (this.state.lastSuccessAt) {
          this.state = { ...this.state, status: "stale", error: "Stale / unknown" };
        } else {
          this.state = { ...this.state, status: "error", windows: [], lastSuccessAt: null, error: "Unknown / login required" };
        }
        return;
      }
      if (result.code !== 0) {
        throw new Error("NotebookLM usage command failed.");
      }
      const fetchedAt = new Date(this.now()).toISOString();
      await writeJsonAtomic(this.path, { fetchedAt, windows: parsed.windows });
      this.state = { ...this.state, status: "ok", windows: parsed.windows, lastSuccessAt: fetchedAt, error: null };
    } catch {
      // Never expose raw stdout/stderr: exceptions or CLI warnings can contain environment details.
      this.state = {
        ...this.state,
        status: this.state.lastSuccessAt ? "stale" : "error",
        error: this.state.lastSuccessAt ? "Stale / unknown" : "Unknown / login required",
      };
    }
  }
}

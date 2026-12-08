import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { NotebookLMAccountSchema, NotebookLMViewSchema, type NotebookLMAccount, type NotebookLMView } from "../shared/model";
import { readJson, writeJsonAtomic } from "./json-file";
import { dataDir } from "./paths";
import { run } from "./process";

const REFRESH_MS = 10 * 60_000;
const MANUAL_THROTTLE_MS = 15_000;
const DEFAULT_SCRIPT = join(homedir(), ".agents", "skills", "notebooklm", "scripts", "notebooklm_cli.py");
const DEFAULT_PROFILES_ROOT = join(homedir(), ".local", "share", "notebooklm", "profiles");
const DEFAULT_PROFILES = ["default", "free1", "free2"] as const;

const StorageSchema = z.object({
  notebooklm: z.object({
    account: z.object({ email: z.string().optional() }).optional(),
  }).optional(),
});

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
  accounts: z.array(z.object({
    profile: z.string(),
    fetchedAt: z.string().datetime(),
    windows: NotebookLMAccountSchema.shape.windows,
  })),
});

export type NotebookLMParseResult =
  | { ok: true; windows: NotebookLMAccount["windows"] }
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
  const windows: NotebookLMAccount["windows"] = [];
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

function failedAccount(account: NotebookLMAccount, code?: string): NotebookLMAccount {
  const authInvalid = code === "auth_expired" || code === "auth_required";
  const keepCache = !authInvalid && account.lastSuccessAt !== null;
  return {
    profile: account.profile,
    label: account.label,
    status: keepCache ? "stale" : "error",
    windows: keepCache ? account.windows : [],
    lastSuccessAt: keepCache ? account.lastSuccessAt : null,
    error: keepCache
      ? code === "rate_limited" ? "Stale / unknown (rate limited)" : "Stale / unknown"
      : "Unknown / login required",
  };
}

function latestSuccess(accounts: readonly NotebookLMAccount[]): string | null {
  return accounts.reduce<string | null>((latest, account) => {
    if (!account.lastSuccessAt) return latest;
    return !latest || Date.parse(account.lastSuccessAt) > Date.parse(latest) ? account.lastSuccessAt : latest;
  }, null);
}

/** Read-only NotebookLM quota monitor; never participates in account routing. */
export class NotebookLMMonitor {
  private state: NotebookLMView;
  private inFlight: Promise<void> | null = null;

  constructor(
    private readonly runner: typeof run = run,
    private readonly now = Date.now,
    private readonly path = join(dataDir(), "notebooklm-usage.json"),
    private readonly scriptPath = DEFAULT_SCRIPT,
    profiles: readonly string[] = DEFAULT_PROFILES,
    private readonly profilesRoot = DEFAULT_PROFILES_ROOT,
  ) {
    this.state = {
      status: "loading",
      refreshing: false,
      accounts: profiles.map((profile) => ({ profile, label: profile, status: "loading", windows: [], lastSuccessAt: null, error: null })),
      lastSuccessAt: null,
      lastAttemptAt: null,
      error: null,
    };
  }

  view(): NotebookLMView {
    return { ...this.state };
  }

  async start(): Promise<void> {
    try {
      const cached = CacheSchema.safeParse(await readJson(this.path));
      if (cached.success) {
        const accounts = this.state.accounts.map((account) => {
          const entry = cached.data.accounts.find((candidate) => candidate.profile === account.profile);
          return entry ? {
            ...account,
            status: "stale" as const,
            windows: entry.windows,
            lastSuccessAt: entry.fetchedAt,
            error: "Stale / unknown",
          } : account;
        });
        this.state = { ...this.state, status: "stale", accounts, lastSuccessAt: latestSuccess(accounts) };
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

  private async accountLabel(account: NotebookLMAccount): Promise<NotebookLMAccount> {
    try {
      const storage = StorageSchema.parse(await readJson(join(this.profilesRoot, account.profile, "storage_state.json")));
      const email = storage.notebooklm?.account?.email?.trim();
      return { ...account, label: email ? email.split("@")[0] || email : account.profile };
    } catch {
      return { ...account, label: account.profile };
    }
  }

  private async fetchAccount(account: NotebookLMAccount): Promise<NotebookLMAccount> {
    account = await this.accountLabel(account);
    try {
      const result = await this.runner(
        "python3",
        [this.scriptPath, "--profile", account.profile, "auth", "usage"],
        { timeoutMs: 30_000 },
      );
      if (result.timedOut || (result.code !== 0 && result.code !== 3)) {
        throw new Error("NotebookLM usage command failed.");
      }
      const parsed = parseNotebookLMUsage(result.stdout);
      if (!parsed.ok) return failedAccount(account, parsed.code);
      if (result.code !== 0) throw new Error("NotebookLM usage command failed.");
      return {
        profile: account.profile,
        label: account.label,
        status: "ok",
        windows: parsed.windows,
        lastSuccessAt: new Date(this.now()).toISOString(),
        error: null,
      };
    } catch {
      // Never expose raw stdout/stderr: exceptions or CLI warnings can contain environment details.
      return failedAccount(account);
    }
  }

  private async fetch(): Promise<void> {
    try {
      const accounts = await Promise.all(this.state.accounts.map((account) => this.fetchAccount(account)));
      const lastSuccessAt = latestSuccess(accounts);
      const status = accounts.every((account) => account.status === "ok")
        ? "ok"
        : lastSuccessAt ? "stale" : "error";
      this.state = {
        ...this.state,
        status,
        accounts,
        lastSuccessAt,
        error: status === "error" ? "Unknown / login required" : null,
      };
      const cachedAccounts = accounts.flatMap((account) => account.lastSuccessAt ? [{
        profile: account.profile,
        fetchedAt: account.lastSuccessAt,
        windows: account.windows,
      }] : []);
      if (cachedAccounts.length > 0) {
        await writeJsonAtomic(this.path, { accounts: cachedAccounts });
      }
    } catch {
      this.state = {
        ...this.state,
        status: this.state.lastSuccessAt ? "stale" : "error",
        error: this.state.lastSuccessAt ? "Stale / unknown" : "Unknown / login required",
      };
    }
  }
}

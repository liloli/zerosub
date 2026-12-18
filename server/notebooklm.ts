import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { z } from "zod";
import { NotebookLMAccountSchema, type NotebookLMAccount, type NotebookLMView } from "../shared/model";
import { readJson, writeJsonAtomic } from "./json-file";
import { dataDir, statePath } from "./paths";
import { run } from "./process";
import { StateStore, StoredStateSchema, type NotebookLMRegistryAccount } from "./state";

const REFRESH_MS = 10 * 60_000;
const MANUAL_THROTTLE_MS = 15_000;
export const NOTEBOOKLM_SCRIPT = join(homedir(), ".agents", "skills", "notebooklm", "scripts", "notebooklm_cli.py");

export async function notebookLMRegistry() {
  return StoredStateSchema.parse(await readJson(statePath()) ?? {});
}

/** The profile belongs to NotebookLM. Removing it here unregisters it from ZeroSub. */
export async function changeNotebookLM(profile: string, action: "enable" | "disable" | "remove" | "rename", label?: string): Promise<void> {
  await new StateStore().update((draft) => {
    const accounts = draft.notebooklmAccounts ?? [];
    const account = accounts.find((entry) => notebookLMProfile(entry) === profile);
    if (!account) throw new Error("NotebookLM profile is not registered.");
    if (action === "remove") draft.notebooklmAccounts = accounts.filter((entry) => entry !== account);
    else if (action === "rename") Object.assign(account, { label: label!, autoLabel: false });
    else account.disabled = action === "disable";
  });
}

export function notebookLMProfile(account: Pick<NotebookLMRegistryAccount, "home">): string {
  return basename(account.home);
}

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
    ...account,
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

/** Read-only NotebookLM quota monitor; shows the registered accounts. */
export class NotebookLMMonitor {
  private state: NotebookLMView;
  private inFlight: Promise<void> | null = null;

  constructor(
    private readonly runner: typeof run = run,
    private readonly now = Date.now,
    private readonly path = join(dataDir(), "notebooklm-usage.json"),
    private readonly scriptPath = NOTEBOOKLM_SCRIPT,
    private readonly accounts = async (): Promise<readonly (Pick<NotebookLMRegistryAccount, "home" | "label"> & { disabled?: boolean })[]> =>
      (await notebookLMRegistry()).notebooklmAccounts,
  ) {
    this.state = {
      status: "loading",
      refreshing: false,
      accounts: [],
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
      await this.loadAccounts();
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
    this.inFlight = this.fetch(manual).finally(() => {
      this.state = { ...this.state, refreshing: false };
      this.inFlight = null;
    });
    return this.inFlight;
  }

  async reloadAccounts(): Promise<void> {
    await this.loadAccounts();
    void this.refresh();
  }

  private async loadAccounts(): Promise<void> {
    const accounts = (await this.accounts()).map(({ home, label, disabled }) => {
      const profile = notebookLMProfile({ home });
      const previous = this.state.accounts.find((account) => account.profile === profile);
      if (previous?.label === label && previous.disabled === disabled) return previous;
      return previous ? { ...previous, label, disabled } : {
        profile, label, disabled, status: "loading" as const, windows: [], lastSuccessAt: null, error: null,
      };
    });
    const changed = accounts.length !== this.state.accounts.length || accounts.some((account, index) => account !== this.state.accounts[index]);
    if (changed) this.state = { ...this.state, accounts, lastAttemptAt: null };
  }

  private async fetchAccount(account: NotebookLMAccount): Promise<NotebookLMAccount> {
    try {
      const result = await this.runner(
        "python3",
        [this.scriptPath, "auth", "usage"],
        { timeoutMs: 30_000, env: { ...process.env, NOTEBOOKLM_PROFILE: account.profile } },
      );
      if (result.timedOut || (result.code !== 0 && result.code !== 3)) {
        throw new Error("NotebookLM usage command failed.");
      }
      const parsed = parseNotebookLMUsage(result.stdout);
      if (!parsed.ok) return failedAccount(account, parsed.code);
      if (result.code !== 0) throw new Error("NotebookLM usage command failed.");
      return {
        ...account,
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

  private async fetch(manual: boolean): Promise<void> {
    try {
      await this.loadAccounts();
      const now = this.now();
      if (this.state.lastAttemptAt && now - Date.parse(this.state.lastAttemptAt) < (manual ? MANUAL_THROTTLE_MS : REFRESH_MS)) return;
      this.state = { ...this.state, refreshing: true, lastAttemptAt: new Date(now).toISOString() };
      const before = this.state.accounts;
      const readings = await Promise.all(before.map((account) => account.disabled ? account : this.fetchAccount(account)));
      const accounts = this.state.accounts.map((account) => readings[before.indexOf(account)] ?? account);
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
      if (cachedAccounts.length) await writeJsonAtomic(this.path, { accounts: cachedAccounts });
      else await rm(this.path, { force: true });
    } catch {
      this.state = {
        ...this.state,
        status: this.state.lastSuccessAt ? "stale" : "error",
        error: this.state.lastSuccessAt ? "Stale / unknown" : "Unknown / login required",
      };
    }
  }
}

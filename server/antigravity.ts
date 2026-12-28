import { spawn } from "node:child_process";
import { once } from "node:events";
import { lstat, mkdir, readFile, rm } from "node:fs/promises";
import { isIPv4, type Socket } from "node:net";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import { z } from "zod";
import { AntigravityGroupSchema, type AntigravityView, type ApiSummary, type UsageWindow } from "../shared/model";
import { ProgressEmitter, spawnEnv, type EnvPatch, type FamilyAdapter, type Identity, type LoginHandle, type ProxyState, type RedeemReply, type TurnEvent, type UsageRead } from "./adapter";
import { antigravityBinary, providerCommand } from "./binaries";
import { ANTIGRAVITY_AUTH_ENV } from "./families";
import { normalizeBaseUrl, stillWanted, withHome, type ApiConfig } from "./homes";
import { readJson, writeJsonAtomic } from "./json-file";
import { detectAntigravityLimit } from "./limits";
import { dataDir } from "./paths";
import { firstUrl, run, stripAnsi, type RunResult } from "./process";
import { bypassesProxy, noProxyFromEnv, NO_PROXY_KEYS, openTunnel, PROXY_KEYS, proxyFromEnv, withRequiredNoProxy, withoutDomains } from "./proxy";

const REFRESH_MS = 10 * 60_000;
const MANUAL_THROTTLE_MS = 15_000;
const GroupsSchema = z.array(z.object({
  name: z.string(),
  buckets: z.array(z.object({
    id: z.string(), name: z.string().optional(), window: z.string(), disabled: z.boolean().optional(),
    remaining_fraction: z.unknown().optional(), reset_time: z.unknown().optional(),
  })),
}));

export function parseAntigravityUsage(stdout: string): AntigravityView["groups"] {
  const raw = JSON.parse(stdout);
  const parsed = GroupsSchema.safeParse(raw?.status === "SUCCESS" ? raw.command?.data?.groups : undefined);
  if (!parsed.success) {
    throw new Error(typeof raw?.response === "string" && raw.response.trim()
      ? raw.response.trim().slice(0, 200) : "Antigravity usage is unavailable.");
  }
  return parsed.data.map((group) => ({
    name: group.name,
    buckets: group.buckets.filter((bucket) => !bucket.disabled).map((bucket) => ({
      id: bucket.id,
      label: bucket.window === "weekly" ? "Weekly" : bucket.window === "5h" ? "Five Hour" : bucket.name ?? bucket.id,
      window: bucket.window,
      remainingPercent: typeof bucket.remaining_fraction === "number" && Number.isFinite(bucket.remaining_fraction)
        && bucket.remaining_fraction >= 0 && bucket.remaining_fraction <= 1
        ? Math.round(bucket.remaining_fraction * 100) : null,
      resetsAt: typeof bucket.reset_time === "string" && Date.parse(bucket.reset_time) > 0
        ? bucket.reset_time : null,
    })),
  }));
}

const CacheSchema = z.object({ version: z.literal(1), fetchedAt: z.string().refine((s) => Number.isFinite(Date.parse(s))), groups: z.array(AntigravityGroupSchema) });

const USAGE_LOG_LIMIT = 400;
const unifiedSessionMessage = "Antigravity is already signed in through the unified Google session. Run `agy login` in a terminal to sign in again.";

function redactUsageLogText(value: string): string {
  return stripAnsi(value)
    .replace(/\b(authorization)\s*[:=]\s*[^\r\n]+/gi, "$1=[redacted]")
    .replace(/\b((?:set-)?cookie)\s*[:=]\s*[^\r\n]+/gi, "$1=[redacted]")
    .replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [redacted]")
    .replace(/(["']?)\b((?:access|refresh|id|session|auth)?[_-]?token|api[_-]?key|client[_-]?secret)\b\1(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;&}]+)/gi, "$1$2$1$3[redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "[redacted]")
    .replace(/\s+/g, " ")
    .trim();
}

function truncateLogText(value: string): string {
  return value.length > USAGE_LOG_LIMIT ? `${value.slice(0, USAGE_LOG_LIMIT)}…` : value;
}

function usageFailureLog(result: RunResult, error?: unknown): string {
  const parts = [`exit=${result.code === null ? "null" : result.code}`, `timedOut=${result.timedOut}`];
  if (result.spawnError) parts.push(`spawnError=${result.spawnError}`);
  const stderr = redactUsageLogText(result.stderr);
  parts.push(`stderr=${stderr ? JSON.stringify(truncateLogText(stderr)) : '""'}`);
  if (error !== undefined) {
    const reason = redactUsageLogText(error instanceof Error ? error.message : String(error));
    parts.push(`error=${JSON.stringify(truncateLogText(reason))}`);
  }
  return parts.join(" ");
}

export class AntigravityMonitor {
  private state: AntigravityView = {
    status: "loading", refreshing: false, groups: [], lastSuccessAt: null, lastAttemptAt: null, error: null,
  };
  private inFlight: Promise<void> | null = null;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly runner: typeof run = run,
    private readonly now = Date.now,
    private readonly path = join(dataDir(), "antigravity-usage.json"),
  ) {}

  view(): AntigravityView { return { ...this.state }; }

  async start(): Promise<void> {
    if (this.timer) return;
    this.timer = setInterval(() => void this.refresh(), REFRESH_MS);
    this.timer.unref?.();
    try {
      const cached = CacheSchema.safeParse(await readJson(this.path));
      if (cached.success && !this.state.lastSuccessAt) {
        this.state = { ...this.state, status: "stale", groups: cached.data.groups, lastSuccessAt: cached.data.fetchedAt };
      }
    } catch (error) { this.log(error); }
    if (this.timer) void this.refresh();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  refresh(manual = false): Promise<void> {
    if (this.inFlight) return this.inFlight;
    const now = this.now();
    if (manual && this.state.lastAttemptAt && now - Date.parse(this.state.lastAttemptAt) < MANUAL_THROTTLE_MS) return Promise.resolve();
    this.state = { ...this.state, refreshing: true, lastAttemptAt: new Date(now).toISOString() };
    this.inFlight = this.fetch().finally(() => {
      this.state = { ...this.state, refreshing: false };
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async fetch(): Promise<void> {
    let unavailable = false;
    let result: RunResult | undefined;
    try {
      const cli = await providerCommand("antigravity");
      result = await this.runner(cli.command, [...cli.prefix, "usage", "--json"], { timeoutMs: 30_000, env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "1" } });
      unavailable = result.code === null && /ENOENT|not found|no such file/i.test(result.stderr);
      if (result.timedOut || result.code !== 0) {
        throw new Error("Antigravity usage failed.");
      }
      const groups = parseAntigravityUsage(result.stdout);
      const fetchedAt = new Date(this.now()).toISOString();
      await writeJsonAtomic(this.path, { version: 1, fetchedAt, groups });
      this.state = { ...this.state, status: "ok", groups, lastSuccessAt: fetchedAt, error: null };
    } catch (error) {
      this.log(result ? usageFailureLog(result, error) : error);
      this.state = { ...this.state, status: this.state.lastSuccessAt ? "stale" : unavailable ? "unavailable" : "error",
        error: "Could not read Antigravity usage. Check sign-in and try again." };
    }
  }

  private log(error: unknown): void { console.warn("[ZeroSub] Antigravity usage", error instanceof Error ? error.message : error); }
}

const unsupported = "Isolated Antigravity accounts are supported on Linux.";
const signInPrompt = /please sign in|authentication required|not signed in/i;
const invalidGrant = /oauth2:\s*["']invalid_grant["']/i;
/** Where agy renews a sign-in. */
const tokenHost = "oauth2.googleapis.com";

function forcesTokenFile(env: NodeJS.ProcessEnv): boolean {
  const flag = env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE?.trim().toLowerCase();
  return flag === "1" || flag === "true";
}

/** agy uses its file when told to, in SSH sessions, and on Linux hosts without a D-Bus session bus. */
function usesTokenFile(env: NodeJS.ProcessEnv): boolean {
  return forcesTokenFile(env) || Boolean(env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY) || !env.DBUS_SESSION_BUS_ADDRESS;
}

function tokenFile(env: NodeJS.ProcessEnv): string {
  return join(env.HOME || homedir(), ".gemini", "antigravity-cli", "antigravity-oauth-token");
}

/** A failed lookup leaves the presence of a sign-in unknown. */
async function signInStoreIsEmpty(env: NodeJS.ProcessEnv, isolated: boolean): Promise<boolean> {
  try {
    await lstat(tokenFile(env));
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
  }
  try {
    await lstat(join(env.HOME || homedir(), ".gemini", "antigravity-cli", "antigravity-oauth-token-unified"));
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
  }
  if (isolated || usesTokenFile(env)) return true;
  // The CLI login can fall back between the file and desktop keyring.
  // SearchItems reports locked entries as well, without unlocking the keyring or reading secrets.
  const result = await run("gdbus", [
    "call", "--session", "--dest", "org.freedesktop.secrets", "--object-path", "/org/freedesktop/secrets",
    "--method", "org.freedesktop.Secret.Service.SearchItems", "{'service': 'gemini', 'username': 'antigravity'}",
  ], { env: { ...env, LC_ALL: "C" }, timeoutMs: 3_000 });
  // Without a session bus, or a keyring on it, agy in this environment can't keep a sign-in there either.
  // LC_ALL=C keeps gdbus's own messages untranslated.
  if (!result.timedOut && /org\.freedesktop\.DBus\.Error\.ServiceUnknown|^Error connecting:/m.test(result.stderr)) return true;
  return result.code === 0 && !result.timedOut && result.stdout.trim() === "(@ao [], @ao [])";
}

/**
 * Whether Google's token service completes a TLS handshake, through the proxy agy would use: then a
 * sign-in agy couldn't renew was refused, not cut off. Nothing is sent past the handshake.
 */
async function tokenServiceAnswers(env: NodeJS.ProcessEnv): Promise<boolean> {
  const signal = AbortSignal.timeout(5_000);
  const proxy = bypassesProxy(noProxyFromEnv(env), `https://${tokenHost}`) ? null : proxyFromEnv(env);
  let tunnel: Socket | undefined;
  let socket: TLSSocket | undefined;
  try {
    if (proxy) tunnel = await openTunnel(proxy, tokenHost, 443, signal);
    socket = tlsConnect({ host: tokenHost, port: 443, servername: tokenHost, socket: tunnel });
    socket.on("error", () => undefined);
    await once(socket, "secureConnect", { signal });
    return true;
  } catch {
    return false;
  } finally {
    socket?.destroy();
    tunnel?.destroy();
  }
}

interface GatewayAccount {
  key?: string;
  baseUrl?: string;
  proxy?: string;
}

const gatewayPath = (home: string) => join(home, "zerosub-gateway.json");

async function readGateway(home: string): Promise<GatewayAccount | undefined> {
  return await readJson(gatewayPath(home)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOTDIR") return undefined;
    throw error;
  }) as GatewayAccount | undefined;
}

export function normalizeAntigravityGatewayUrl(input: string | null): string {
  if (!input) throw new Error("Enter the Gemini-compatible gateway's base URL.");
  const value = normalizeBaseUrl(input);
  const { protocol, hostname } = new URL(value);
  const loopback = hostname === "localhost" || hostname === "[::1]" || (isIPv4(hostname) && hostname.startsWith("127."));
  if (protocol === "http:" && !loopback) {
    throw new Error("Use https:// for a gateway outside this machine.");
  }
  return value.replace(/\/v1beta$/, "");
}

/** Only consumer OAuth establishes a match; an enterprise identity can cover several organizations. */
export function antigravityEmail(raw: string): string | null {
  try {
    const auth = JSON.parse(raw) as { auth_method?: unknown; id_token_email?: unknown } | null;
    const email = typeof auth?.id_token_email === "string" ? auth.id_token_email.trim().toLowerCase() : "";
    return auth?.auth_method === "consumer" && /^[^\s@]+@[^\s@]+$/.test(email) ? email : null;
  } catch {
    return null;
  }
}

export async function signedInAntigravityEmail(env: NodeJS.ProcessEnv): Promise<string | null> {
  if (ANTIGRAVITY_AUTH_ENV.some((key) => env[key])) return null;
  const configDir = join(env.HOME || homedir(), ".gemini", "antigravity-cli");
  const settings = await readJson(join(configDir, "settings.json")) as { auth?: { type?: unknown }; modelProvider?: unknown } | null | undefined;
  if (settings?.modelProvider || (settings?.auth?.type && settings.auth.type !== "oauth-personal")) return null;
  // With a desktop keyring, a token file may belong to a different Google account.
  if (usesTokenFile(env)) {
    const token = await readFile(tokenFile(env), "utf8").catch(() => null);
    return token ? antigravityEmail(token) : null;
  }
  const secret = await run("secret-tool", ["lookup", "service", "gemini", "username", "antigravity"], { env, timeoutMs: 3_000 });
  if (secret.code === 0) return antigravityEmail(secret.stdout);
  if (secret.spawnError !== "ENOENT") return null;
  // Ubuntu ships libsecret and its Python bindings independently of the secret-tool binary.
  // Load only an already-unlocked item and return only the fields used to identify the account.
  const desktop = await run("/usr/bin/python3", ["-c", `
import json
import gi
gi.require_version("Secret", "1")
from gi.repository import Secret

service = Secret.Service.get_sync(Secret.ServiceFlags.NONE)
items = service.search_sync(None, {"service": "gemini", "username": "antigravity"},
                            Secret.SearchFlags.ALL | Secret.SearchFlags.LOAD_SECRETS)
if len(items) == 1 and not items[0].get_locked():
    secret = items[0].get_secret()
    if secret:
        login = json.loads(secret.get_text())
        print(json.dumps({key: login.get(key) for key in ("auth_method", "id_token_email")}))
`], { env, timeoutMs: 3_000 });
  return desktop.code === 0 ? antigravityEmail(desktop.stdout) : null;
}

export function parseAntigravityWindows(output: string): UsageWindow[] {
  let body: unknown;
  try {
    return parseAntigravityUsage(output).flatMap(({ name, buckets }) => buckets.flatMap((bucket) =>
      bucket.remainingPercent === null ? [] : [{
        id: bucket.id,
        label: `${bucket.window === "5h" ? "5-hour" : bucket.label} · ${name}`,
        usedPercent: 100 - bucket.remainingPercent,
        resetsAt: bucket.resetsAt,
      }],
    ));
  } catch { /* Older CLI output renders the same windows as tab-separated text. */ }
  try {
    body = JSON.parse(output);
  } catch {
    return [];
  }
  if (!body || typeof body !== "object" || !("response" in body) || typeof body.response !== "string") return [];
  const windows = new Map<string, UsageWindow>();
  for (const line of body.response.split("\n")) {
    const [group, period, remaining, reset] = line.trim().split("\t");
    if (!group || !/^(Weekly|Five Hour) Limit Remaining$/.test(period ?? "") || !/^\d{1,3}(?:\.\d+)?%$/.test(remaining ?? "")) continue;
    const left = Number(remaining!.slice(0, -1));
    if (left > 100) continue;
    const span = period === "Weekly Limit Remaining" ? "Weekly" : "5-hour";
    const key = group.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    if (!key) continue;
    const id = `agy-${key}-${span.toLowerCase()}`;
    const resets = Date.parse(reset ?? "");
    windows.set(id, { id, label: `${span} · ${group}`, usedPercent: 100 - left, resetsAt: Number.isFinite(resets) ? new Date(resets).toISOString() : null });
  }
  return [...windows.values()];
}

export class AntigravityAdapter implements FamilyAdapter {
  readonly family = "antigravity" as const;
  readonly portable = false;
  readonly usageSpacingMs = 5 * 60_000;

  async env(home: string | null): Promise<EnvPatch> {
    if (!home) return {};
    if (process.platform !== "linux") throw new Error(unsupported);
    // Linux agy uses an account-specific token file in SSH mode instead of the shared desktop keyring.
    const env: Record<string, string> = { HOME: home, SSH_CONNECTION: "paseo", ...Object.fromEntries(ANTIGRAVITY_AUTH_ENV.map((key) => [key, ""])) };
    const gateway = await readGateway(home);
    if (!gateway?.key || !gateway.baseUrl) return env;
    env.AGY_LLM_GATEWAY_URL = gateway.baseUrl;
    env.AGY_LLM_GATEWAY_API_KEY = gateway.key;
    env.AGY_LLM_GATEWAY_WIRE_PROTOCOL = "genai";
    const { hostname, protocol } = new URL(gateway.baseUrl);
    if (gateway.proxy || protocol === "http:") {
      const inherited = noProxyFromEnv(spawnEnv({}, this.family));
      const noProxy = protocol === "http:"
        ? withRequiredNoProxy(inherited, [hostname.replace(/^\[|\]$/g, "")])
        : withRequiredNoProxy(withoutDomains(inherited, [hostname]));
      if (gateway.proxy) for (const key of PROXY_KEYS) env[key] = gateway.proxy;
      for (const key of NO_PROXY_KEYS) env[key] = noProxy;
    }
    return env;
  }

  async api(home: string | null): Promise<ApiSummary | null> {
    const gateway = home ? await readGateway(home) : undefined;
    if (!gateway?.key || !gateway.baseUrl) return null;
    return { baseUrl: gateway.baseUrl, keyHint: gateway.key.length >= 12 ? gateway.key.slice(-4) : "" };
  }

  async setApi(home: string | null, config: ApiConfig, wanted?: () => Promise<boolean>): Promise<void> {
    if (process.platform !== "linux") throw new Error(unsupported);
    if (!home) throw new Error("Add a separate Antigravity account to use a gateway.");
    if (config.keyKind !== "api_key") throw new Error("Enter a gateway API key.");
    const baseUrl = normalizeAntigravityGatewayUrl(config.baseUrl);
    await withHome(home, async () => {
      await stillWanted(wanted);
      const previous = await readGateway(home);
      const key = config.key ?? previous?.key;
      if (!key) throw new Error("Enter the gateway API key.");
      if (!config.key && previous?.baseUrl !== baseUrl) throw new Error("Enter the key again to use it with a different base URL.");
      await writeJsonAtomic(gatewayPath(home), { ...previous, key, baseUrl });
    });
  }

  async proxyState(home: string | null): Promise<ProxyState> {
    const gateway = home ? await readGateway(home) : undefined;
    return {
      own: gateway?.proxy ?? null, file: null, inherited: null,
      blocked: gateway?.key ? null : "Set a proxy on an Antigravity gateway account.",
    };
  }

  async setProxy(home: string | null, proxy: string | null, wanted?: () => Promise<boolean>): Promise<void> {
    if (process.platform !== "linux") throw new Error(unsupported);
    if (!home) throw new Error("Set a proxy on an Antigravity gateway account.");
    await withHome(home, async () => {
      await stillWanted(wanted);
      const gateway = await readGateway(home);
      if (!gateway?.key) throw new Error("Set a proxy on an Antigravity gateway account.");
      await writeJsonAtomic(gatewayPath(home), { ...gateway, proxy: proxy ?? undefined });
    });
  }

  async available(): Promise<{ ok: boolean; detail: string | null }> {
    if (process.platform !== "linux") return { ok: false, detail: unsupported };
    const command = await antigravityBinary();
    const result = await run(command, ["acp", "--help"], { timeoutMs: 10_000 }).catch(() => null);
    const ok = result?.code === 0 && /--login\b/.test(`${result.stdout}\n${result.stderr}`);
    return { ok, detail: ok ? null : "Install an agy version with ACP terminal sign-in (1.5 or later)." };
  }

  async prepareHome(home: string): Promise<void> {
    if (process.platform !== "linux") throw new Error(unsupported);
    await mkdir(home, { recursive: true, mode: 0o700 });
  }

  async identity(home: string | null, options?: { fresh?: boolean }): Promise<Identity> {
    const command = await antigravityBinary();
    const env = spawnEnv(await this.env(home), this.family);
    const result = await run(command, ["models"], { env, timeoutMs: 20_000 });
    if (options?.fresh && (result.timedOut || result.code === null || (result.code !== 0 && !signInPrompt.test(`${result.stdout}\n${result.stderr}`)))) {
      throw new Error("Antigravity could not check the sign-in.");
    }
    if (options?.fresh && result.code !== 0) {
      const directory = join(env.HOME || homedir(), ".gemini", "antigravity-cli");
      for (const name of ["antigravity-oauth-token", "antigravity-oauth-token-unified"]) {
        const empty = await lstat(join(directory, name)).then(() => false, (error: NodeJS.ErrnoException) => error.code === "ENOENT");
        if (!empty) throw new Error("Antigravity could not confirm its saved sign-in is signed out.");
      }
    }
    if (options?.fresh && result.code !== 0 && !home && !env.SSH_CONNECTION && !env.SSH_CLIENT && !env.SSH_TTY) {
      // A locked or unavailable keyring can look signed out to agy. Search item metadata, including
      // locked items, without opening a keyring session or looking up the secret.
      const items = await run("gdbus", [
        "call", "--session", "--dest", "org.freedesktop.secrets", "--object-path", "/org/freedesktop/secrets",
        "--method", "org.freedesktop.Secret.Service.SearchItems", "{'service': 'gemini', 'username': 'antigravity'}",
      ], { env, timeoutMs: 3_000 });
      if (items.timedOut || items.code !== 0 || !/^\((?:@ao )?\[\], (?:@ao )?\[\]\)$/.test(items.stdout.trim())) {
        throw new Error("Antigravity could not confirm its desktop keyring is signed out.");
      }
    }
    if (!options?.fresh && (result.code !== 0 || result.timedOut)) {
      // agy prints the same sign-in prompt when it can't renew a stored token offline as when Google
      // refuses it, so with one stored the prompt counts only while Google's token service answers.
      const output = stripAnsi(`${result.stdout}\n${result.stderr}`);
      if (result.timedOut || result.code === null || (!invalidGrant.test(output) && !(signInPrompt.test(output) &&
          (await signInStoreIsEmpty(env, home !== null) || await tokenServiceAnswers(env))))) {
        throw new Error("Antigravity could not check the sign-in.");
      }
    }
    const email = result.code === 0 ? await signedInAntigravityEmail(env).catch(() => null) : null;
    return { signedIn: result.code === 0, email, plan: null, organization: null, identity: email && `antigravity|${email}` };
  }

  async usage(home: string | null): Promise<UsageRead> {
    if (home && (await readGateway(home))?.key) {
      return { fetchedAt: new Date().toISOString(), windows: [], cached: false, resets: null, error: "The Antigravity gateway manages usage." };
    }
    const { command, prefix } = await providerCommand(this.family);
    const result = await run(command, [...prefix, "usage", "--json"], {
      env: { ...spawnEnv(await this.env(home), this.family), AGY_CLI_DISABLE_AUTO_UPDATE: "1" }, timeoutMs: 20_000,
    });
    if (result.timedOut || result.code !== 0) {
      console.warn("[ZeroSub] Antigravity usage", usageFailureLog(result));
      return {
        fetchedAt: new Date().toISOString(), windows: [], cached: false, resets: null,
        error: "Antigravity did not report usage. Check /usage inside agy.",
      };
    }
    const windows = parseAntigravityWindows(result.stdout);
    if (!windows.length) {
      let parseReason = "No usage windows parsed.";
      try {
        JSON.parse(result.stdout);
      } catch (error) {
        parseReason = error instanceof Error ? error.message : String(error);
      }
      console.warn("[ZeroSub] Antigravity usage", usageFailureLog(result, parseReason));
    }
    return {
      fetchedAt: new Date().toISOString(), windows, cached: false, resets: null,
      error: windows.length ? null : "Antigravity did not report usage. Check /usage inside agy.",
    };
  }

  async login(home: string | null): Promise<LoginHandle> {
    const command = await antigravityBinary();
    const env = spawnEnv(await this.env(home), this.family);
    if (!home) {
      const status = await run(command, ["login", "--status"], { env, timeoutMs: 10_000 }).catch(() => null);
      if (status?.code === 0 && /signed in/i.test(`${status.stdout}\n${status.stderr}`)) {
        throw new Error(unifiedSessionMessage);
      }
    }
    return new AntigravityLogin(command, env);
  }

  async logout(home: string): Promise<void> {
    if (!isAbsolute(home) || resolve(home) === resolve(homedir())) return;
    await rm(join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token"), { force: true });
  }

  async redeemReset(): Promise<RedeemReply> {
    return { outcome: "none", message: "Antigravity has no banked resets in ZeroSub.", left: null };
  }

  detectLimit(event: TurnEvent) { return detectAntigravityLimit(event); }
  detectSignOut(): null { return null; }
}

export class AntigravityLogin extends ProgressEmitter implements LoginHandle {
  readonly finished: Promise<{ ok: boolean; message: string | null }>;
  private readonly child;
  private ended = false;
  private submitted = false;

  constructor(command: string, env: NodeJS.ProcessEnv) {
    super();
    this.child = spawn(command, ["acp", "--login", "--disable-telemetry"], { env, stdio: ["pipe", "pipe", "pipe"] });
    let output = "";
    const read = (chunk: string) => {
      output = (output + chunk).slice(-8192);
      const codeUrl = firstUrl(stripAnsi(output), /^https:\/\/accounts\.google\.com\//);
      if (codeUrl && codeUrl !== this.progress.codeUrl) this.update({ step: "waiting", codeUrl });
    };
    this.child.stdout.setEncoding("utf8").on("data", read);
    this.child.stderr.setEncoding("utf8").on("data", read);
    this.child.stdin.on("error", () => undefined);
    this.finished = new Promise((resolve) => {
      this.child.once("error", () => resolve({ ok: false, message: "Could not start Antigravity sign-in." }));
      this.child.once("close", (code) => {
        this.ended = true;
        resolve({ ok: code === 0, message: code === 0 ? null
          : /unified Google session is active/i.test(stripAnsi(output)) ? unifiedSessionMessage
            : "Antigravity sign-in did not finish. Start again for a fresh link." });
      });
    });
  }

  async submitCode(code: string): Promise<void> {
    if (this.ended || this.submitted || !this.progress.codeUrl) throw new Error("Start Antigravity sign-in again for a fresh link.");
    if (!code.trim() || /[\r\n]/.test(code)) throw new Error("Paste a single authorization code or redirect URL.");
    this.submitted = true;
    this.child.stdin.end(`${code.trim()}\n`);
  }

  cancel(): void {
    if (this.ended) return;
    this.child.kill("SIGTERM");
    setTimeout(() => {
      if (!this.ended) this.child.kill("SIGKILL");
    }, 3_000).unref();
  }
}

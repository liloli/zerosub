import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { NOTEBOOKLM_SCRIPT, changeNotebookLM, notebookLMProfile, notebookLMRegistry, parseNotebookLMUsage } from "./notebooklm";
import { run } from "./process";
import { chooseAccount, isUsable } from "./routing";
import { NotebookLMRegistryAccountSchema, StateStore } from "./state";
import { UsageSchema, type Usage } from "../shared/model";

const root = process.env.ZEROSUB_ROOT!;

async function main(args: string[]): Promise<number> {
  if (!args.length || args[0] === "--help") {
    console.log("Usage: notebooklm login <profile> | register <profile>... | enable <profile> | disable <profile> | rename <profile> <label> | remove <profile> --yes | pick | [--profile <registered-profile>] <NotebookLM command>");
    return 0;
  }

  const [command, profile] = args;
  const validProfile = (name: string) => /^[a-z0-9][a-z0-9_-]*$/.test(name);
  if (command === "enable" || command === "disable" || command === "remove") {
    if (!profile || !validProfile(profile) || args.length !== (command === "remove" ? 3 : 2) ||
        (command === "remove" && args[2] !== "--yes")) {
      console.error("Pass a registered profile. To remove its ZeroSub registration, confirm with --yes.");
      return 2;
    }
    await changeNotebookLM(profile, command);
    console.log(JSON.stringify({ ok: true, profile, action: command }));
    return 0;
  }

  if (command === "rename") {
    const label = args[2]?.trim();
    if (!profile || !validProfile(profile) || args.length !== 3 || !label || label.length > 40) {
      console.error("Pass a registered profile and a name of 1 to 40 characters.");
      return 2;
    }
    await changeNotebookLM(profile, command, label);
    console.log(JSON.stringify({ ok: true, profile, action: command, label }));
    return 0;
  }

  if (command === "register" || command === "login") {
    const profiles = [...new Set(args.slice(1))];
    if (!profiles.length || profiles.some((name) => !validProfile(name)) || (command === "login" && args.length !== 2)) {
      console.error("Provide local profile aliases using lowercase letters, digits, hyphens, or underscores");
      return 2;
    }
    const home = resolve(process.env.NOTEBOOKLM_HOME || join(homedir(), ".local", "share", "notebooklm"));
    if (command === "login") {
      const env = { ...process.env, NOTEBOOKLM_HOME: home };
      delete (env as NodeJS.ProcessEnv).NOTEBOOKLM_AUTH_JSON;
      const code = await interact(join(home, "venv", "bin", "notebooklm"), ["--profile", profiles[0]!, "login"], env);
      if (code !== 0) return code;
    }
    const accounts = await Promise.all(profiles.map(async (profile) => {
      const profileHome = join(home, "profiles", profile);
      if (!(await stat(join(profileHome, "storage_state.json"))).isFile()) throw new Error();
      return NotebookLMRegistryAccountSchema.parse({
        id: `notebooklm:${profile}`, family: "notebooklm", label: profile, autoLabel: false,
        kind: "managed", home: profileHome, createdAt: new Date().toISOString(),
      });
    }));
    await new StateStore().update((draft) => {
      const registered = draft.notebooklmAccounts ??= [];
      for (const account of accounts) {
        if (!registered.some((entry) => entry.id === account.id || notebookLMProfile(entry) === account.label)) {
          registered.push(account);
        }
      }
    });
    console.log(JSON.stringify({ ok: true, registered: profiles }));
    return 0;
  }

  const requested = args[0] === "--profile" ? args.splice(0, 2)[1] : undefined;
  if (!args[0] || args[0].startsWith("-")) return 2;
  const pickOnly = args[0] === "pick";
  const state = await notebookLMRegistry();
  const accounts = state.notebooklmAccounts.filter((account) => account.signedIn && !account.disabled);
  let chosen: string | undefined;
  if (requested !== undefined) {
    chosen = accounts.find((account) => notebookLMProfile(account) === requested) && requested;
  } else {
    const now = Date.now();
    const usage = new Map<string, Usage>();
    const waits: string[] = [];
    for (const account of accounts) {
      const result = await run("python3", [NOTEBOOKLM_SCRIPT, "auth", "usage"], {
        env: { ...process.env, NOTEBOOKLM_PROFILE: notebookLMProfile(account) },
      });
      if (result.code !== 0 || result.timedOut) continue;
      const gate = await run("python3", [join(root, "server/notebooklm-quota.py")], { input: result.stdout });
      if (gate.code !== 0) continue;
      const verdict = JSON.parse(gate.stdout);
      if (!verdict.ok) {
        if (verdict.wait_until) waits.push(verdict.wait_until);
        continue;
      }
      const reading = parseNotebookLMUsage(result.stdout);
      if (!reading.ok) continue;
      // Both windows were checked above. Rank by 5-hour headroom, as in the podcast workflow.
      const fiveHour = reading.windows.find((window) => window.id === "five_hour");
      if (!fiveHour || fiveHour.usedPercent === null) continue;
      usage.set(account.id, UsageSchema.parse({
        fetchedAt: new Date(now).toISOString(),
        windows: [{ ...fiveHour, resetsAt: null }],
        error: null,
      }));
    }
    const decision = chooseAccount({ ...state, accounts: accounts.filter((account) => usage.has(account.id)) }, {
      family: "notebooklm", agentId: "", reason: "create", now, autoSwitch: true, balanceNewAgents: true,
      portable: true, usageOf: (id) => usage.get(id),
    });
    if (decision && isUsable(decision.account, now, null, usage.get(decision.account.id))) {
      chosen = notebookLMProfile(decision.account);
    }
    if (!chosen && waits.length) {
      const waitUntil = waits.reduce((earliest, time) => Date.parse(time) < Date.parse(earliest) ? time : earliest);
      console.log(JSON.stringify({ ok: false, decision: "wait", wait_until: waitUntil, reason: "Insufficient NotebookLM quota" }));
      return 1;
    }
  }

  if (!chosen) {
    console.log(JSON.stringify({ ok: false, decision: "error", reason: "ZeroSub found no usable NotebookLM account. Check registration, sign-in, and quota." }));
    return 2;
  }
  if (pickOnly) {
    console.log(JSON.stringify({ ok: true, decision: "ok", chosen }));
    return 0;
  }

  return interact("python3", [NOTEBOOKLM_SCRIPT, ...args], { ...process.env, NOTEBOOKLM_PROFILE: chosen });
}

function interact(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: "inherit", env });
    child.once("error", () => resolve(2));
    child.once("exit", (code) => resolve(code ?? 1));
  });
}

main(process.argv.slice(2)).then((code) => {
  process.exitCode = code;
}, () => {
  console.error("ZeroSub could not read the NotebookLM registry or quota");
  process.exitCode = 2;
});

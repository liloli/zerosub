import { ClaudeAdapter } from "../server/claude";
import { readJson } from "../server/json-file";
import { statePath } from "../server/paths";
import { StoredStateSchema } from "../server/state";

async function main([label, mode, ...extra]: string[]): Promise<number> {
  if (!label || label.startsWith("-") || (mode !== undefined && mode !== "--dry-run") || extra.length) {
    console.error("Usage: vite-node --script scripts/claude-reset.ts <account-label> [--dry-run]");
    return 2;
  }

  const { accounts } = StoredStateSchema.parse(await readJson(statePath()));
  const matches = accounts.filter((account) => account.family === "claude" && account.label === label);
  if (matches.length !== 1 || !matches[0]?.signedIn) {
    console.error("Expected one signed-in Claude account with that label.");
    return 2;
  }

  const adapter = new ClaudeAdapter();
  const { home } = matches[0];
  if (mode === "--dry-run") {
    const usage = await adapter.usage(home);
    const weeklyUsedPercent = usage.windows.find((window) => window.id === "seven_day")?.usedPercent;
    if (usage.cached || usage.retryAt || usage.error || weeklyUsedPercent == null) {
      console.error("Fresh Claude usage is unavailable for this account.");
      return 1;
    }
    console.log(JSON.stringify({
      account: label,
      resets: usage.resets?.available ?? 0,
      expiresAt: usage.resets?.expiresAt ?? null,
      weeklyUsedPercent,
    }));
    return 0;
  }

  const reply = await adapter.redeemReset(home);
  console.log(reply.message);
  return reply.outcome === "reset" ? 0 : 1;
}

main(process.argv.slice(2)).then((code) => {
  process.exitCode = code;
}).catch(() => {
  console.error("Could not read the ZeroSub account registry or complete the reset command.");
  process.exitCode = 1;
});

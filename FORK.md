# Fork Notes

This fork branch builds on upstream [ZeroSub](https://github.com/kapybara-org/zerosub) v1.40.0. The [README](README.md) covers everything shared with upstream. This page covers five fork features, their limits, and how to switch.

## Antigravity quota monitor and isolated sign-out

- The monitor reads the current CLI login with `agy usage --json` about every 10 minutes and shows each group's 5-hour and weekly quota and reset time. It never switches accounts.
- If a read fails, the last successful reading stays, marked `stale`.
- Removing an added account never deletes the token in your own home folder.
- Existing conversations stay with the home they started in.

## CLI login removal and recovery

Applies to Claude, Codex and Antigravity. ZeroSub does not sign the CLI out for you.

1. Sign out: `claude auth logout`, `codex logout`, or `agy logout` (or `/logout` inside `agy`).
2. Close sessions that use the login. For Codex and Antigravity, also archive, or continue on another account, its conversations that have history.
3. Choose **Remove** on the account card.

- Removal is refused if ZeroSub cannot confirm the sign-out. A desktop Antigravity login also needs a readable keyring.
- Saved history still opens. An old conversation bound to the removed login resumes only after you sign in to its original account. A Claude conversation can instead be moved to another Claude account with the account button.
- An old conversation with no binding and unknown ownership is not protected: it can be routed to another account.
- If the original Antigravity account could not be identified, the app warns you, and those conversations become history-only.
- To restore the account, sign in to the CLI again. ZeroSub picks it up automatically.

## NotebookLM accounts

ZeroSub does not ship the NotebookLM client. You need:

- The helper script at `.agents/skills/notebooklm/scripts/notebooklm_cli.py` in your home folder and `python3`.
- For `login`, the NotebookLM CLI at `$NOTEBOOKLM_HOME/venv/bin/notebooklm` (`NOTEBOOKLM_HOME` defaults to `.local/share/notebooklm` in your home folder).

Run these from the plugin checkout (`paseo plugin ls` shows it), with its Node dependencies installed.

```bash
scripts/notebooklm login work      # sign in and register the profile "work"
scripts/notebooklm register work   # register a profile that is already signed in
scripts/notebooklm pick            # print the profile with usable quota and most 5-hour room
scripts/notebooklm disable work    # or: enable work
scripts/notebooklm rename work "Study notes"  # name shown in ZeroSub, up to 40 characters
scripts/notebooklm remove work --yes
scripts/notebooklm --profile work <notebooklm command>
```

Without `--profile`, a NotebookLM command runs on the picked account. Profile names use lowercase letters, digits, hyphens and underscores. The card can enable, disable and remove profiles. Removing one only unregisters it; its login and notebooks stay.

## OpenCode Go quota card

- Set `OPENCODE_GO_API_KEY` in the daemon's environment, or put the key in `.config/zerosub/opencode-go-key` in your home folder.
- Shows 5-hour, weekly and monthly usage with reset times, refreshed about every 10 minutes. The card is hidden without a key.
- Display only: one account, no account switching, and no part in routing.

## Orchestration-safe routing

These rules cover agents with a `wf-role` label and agents ZeroSub started as continuations (`zerosub.continued-from`):

- When every account of their provider is out, they are not automatically forked to OpenCode.
- They are not automatically forked to the other provider either; they wait for a same-provider account. Agents labelled `wf-role=control` are the exception.
- Moves you start yourself still work.

Optionally, `commander-handover.json` in ZeroSub's data directory makes `commander` and `control` agents keep their account and hand over to a new session through your own command:

```json
{ "command": "/absolute/path/to/handover", "models": { "claude": "<model>", "codex": "<model>" }, "titlePrefix": "" }
```

Without the file, account moves for these agents work as usual.

## API additions

The read-only `zerosub.state` RPC gains these optional fields. All three have `status`, `refreshing`, `lastSuccessAt`, `lastAttemptAt` and `error`.

| Field | Additional content |
| --- | --- |
| `antigravity` | `groups[]`: `name`, `buckets[]` (`id`, `label`, `window`, `remainingPercent`, `resetsAt`). Omitted after the CLI login is removed. |
| `opencodeGo` | `windows[]`: `id`, `label`, `usedPercent`, `resetsAt`. |
| `notebooklm` | `accounts[]`: `profile`, `label`, `disabled`, `status`, `windows[]` (`usedPercent` may be `null`), `lastSuccessAt`, `error`. |

The fork also adds the `zerosub.notebooklm.manage` RPC: `{ "profile": "work", "action": "enable" | "disable" | "remove" | "rename" }`; `rename` also takes `label`.

## Install this branch

Use the [install command in the README](README.md#fork-highlights). If ZeroSub is already installed, run `paseo plugin remove zerosub` first; your account data stays in the `zerosub` folder under `$PASEO_HOME` (`.paseo` in your home folder by default).

## Return to upstream

Upstream does not know the fork's NotebookLM entries or removed-login records, so clean up first:

1. Back up `zerosub/state.json` under `$PASEO_HOME`.
2. Unregister each NotebookLM profile with `scripts/notebooklm remove <profile> --yes`.
3. Sign back in to any CLI login you removed, and wait for its account to reappear. Upstream does not protect conversations of a removed login from opening on another one.
4. Replace the plugin:

```bash
paseo plugin remove zerosub
paseo plugin install npm:@kapybara/zerosub
```

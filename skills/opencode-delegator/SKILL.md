---
name: opencode-delegator
description: Delegate coding, shell, refactoring, repository maintenance, test-fixing, QA backlog clearing, or implementation tasks from Codex to an Opencode subprocess while keeping verbose Opencode output out of the main context. Use when a task can be handed to Opencode for an implementation pass, test-fix pass, repo cleanup pass, or parallel investigation, then reviewed by Codex from a compact handoff.
---

# Opencode Delegator

Delegate implementation work to Opencode without importing the delegated session into the main conversation.

## Core Rule

Never stream raw Opencode output into the main context. Run the wrapper, read the generated `summary.md`, then review the resulting repo diff yourself.

## Fire-And-Forget Default

Use this default shape unless the user asks for a specific model or permission flow.

Windows PowerShell:

```powershell
& C:\path\to\opencode-delegator\scripts\delegate_opencode.ps1 `
  -WorkDir "C:\path\to\repo" `
  -Model "opencode-go/qwen3.7-max" `
  -TimeoutSeconds 900 `
  -PrintSummary `
  -Task "<precise delegated task>"
```

Bash/WSL:

```bash
OPENCODE_TIMEOUT_SECONDS=900 \
OPENCODE_WORKDIR="/path/to/repo" \
OPENCODE_USE_USER_STATE=1 \
/path/to/opencode-delegator/scripts/delegate_opencode.sh --print-summary "<precise delegated task>"
```

Prompt Opencode to do one bounded implementation pass, run relevant checks, and write the handoff summary. After it returns, inspect `git status`, review the diff, make any needed corrections yourself, and run final verification.

The PowerShell wrapper defaults to the Opencode Go subscription model `opencode-go/qwen3.7-max` and uses the normal user Opencode config for `opencode-go/*` models. The Bash/WSL wrapper uses the installed Linux `opencode` default unless `OPENCODE_MODEL` is set. To use Kimi, pass `-Model "opencode-go/kimi-k2.6"` on PowerShell or set `OPENCODE_MODEL=opencode-go/kimi-k2.6` for either wrapper. On Bash/WSL, set `OPENCODE_USE_USER_STATE=1` whenever using `opencode-go/*`; the provider credentials and model registry live in normal Opencode user state, and the wrapper's default isolated XDG data/state roots can otherwise hide the provider.

Both wrappers expose the summary path as `SUMMARY_PATH`, `OPENCODE_SUMMARY_PATH`, and `OPENCODE_HANDOFF_SUMMARY_PATH` inside the delegated process. If Opencode has trouble writing the exact prompt path, tell it to write to one of those environment variables.

The PowerShell wrapper isolates Opencode's XDG config/data/state roots under the handoff run directory for non-`opencode-go/*` models by default. The Bash/WSL wrapper uses the normal Linux user config by default but isolates XDG data/state under the handoff run directory so it works inside Codex-managed sandboxing. For `opencode-go/*`, set `OPENCODE_USE_USER_STATE=1`; for non-subscription providers, keep the isolated default unless you are intentionally reusing user data/state. Set `OPENCODE_ISOLATE_CONFIG=1` only when debugging config collisions.

On WSL/Linux, the wrapper runs `opencode run --dir "$OPENCODE_WORKDIR"` and converts Windows-style paths with `wslpath` when available. Use Linux paths like `/home/...` when possible.

On Windows, tell Opencode to run verification commands plainly, for example `rtk npm run build`, without `2>&1` or similar redirection. The wrapper already captures stdout/stderr, and PowerShell redirection can turn successful native commands into nonzero exits.

When running from Codex with managed sandboxing, Opencode may need network access to reach its provider API. If a delegated run times out with an empty/near-empty summary or the captured log shows `ConnectionRefused`, `stream error`, provider retry errors, or no token usage, rerun the same wrapper command through the orchestrator's normal escalation flow so Opencode can use network access. If a Bash/WSL run with an `opencode-go/*` model reports `ProviderModelNotFoundError`, `Provider not found: opencode-go`, or a missing model that appears in `opencode models opencode-go` outside the wrapper, rerun with `OPENCODE_USE_USER_STATE=1` and normal network escalation if needed.

If script execution policy blocks the wrapper, rerun the same command through a process-scoped bypass:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -Command "& C:\path\to\opencode-delegator\scripts\delegate_opencode.ps1 -WorkDir 'C:\path\to\repo' -TimeoutSeconds 900 -PrintSummary -Task '<precise delegated task>'"
```

## Windows Reliability Path

On Windows, the wrapper should keep Opencode config/state isolated in the handoff directory for free/non-subscription models, use the normal user config for `opencode-go/*`, and resolve npm `opencode.cmd` shims to the real `opencode.exe` when available. If a delegated run still fails before producing a useful handoff with errors like `EEXIST`, `EPERM`, `PRAGMA wal_checkpoint`, config mkdir failures, provider connection errors, or repeated timeouts:

1. Inspect only `summary.md` and the first small portion of `opencode.log` needed to classify the failure.
2. Rerun the same wrapper command with the orchestrator's normal escalation flow only if the failure clearly requires filesystem access outside the workspace or network access to the Opencode provider.
3. Keep `-TimeoutSeconds 900` or longer for implementation work.
4. Read only `summary.md` after the rerun unless the wrapper says no useful summary was created.

## Handoff Contract

Treat `summary.md` as the normal interface. It should include:

- Status: `success`, `partial`, `failed`, or `permission-needed`
- What changed
- Files modified
- Commands run
- Tests/checks performed
- Remaining issues or follow-ups

Always review `git diff` after Opencode returns. A `partial` wrapper summary can still mean Opencode changed files but failed to write its own summary; review the diff and continue from the repo state.

## Permission Bridge

If the summary status is `permission-needed`, read only the referenced `permission-request.md`, then handle the request through the orchestrator's normal approval tools.

After approval or denial, write a concise response file and rerun with that file:

```powershell
$env:OPENCODE_PERMISSION = '{"bash":{"git status*":"allow","*":"ask"}}'
& C:\path\to\opencode-delegator\scripts\delegate_opencode.ps1 `
  -WorkDir "C:\path\to\repo" `
  -PermissionResponseFile "C:\path\to\permission-response.md" `
  -TimeoutSeconds 900 `
  -PrintSummary `
  -Task "<same delegated task>"
```

Use a narrowly scoped `OPENCODE_PERMISSION` override only for the blocked action.

## Failure Handling

- If the wrapper exits nonzero, read `summary.md` first.
- If `summary.md` reports `permission-needed`, follow the permission bridge.
- If `summary.md` says Opencode failed before creating a useful handoff, inspect only the first small portion of `opencode.log` needed to classify the failure.
- If `summary.md` says the wrapper recovered the final log segment, treat it as a partial handoff and review the repo diff normally.
- If files changed despite a missing handoff, continue with a normal code review of the diff.
- If Opencode repeatedly times out with an empty or near-empty log and no file changes, treat the handoff as blocked. Do not keep retrying the same task; either improve the wrapper/skill with the observed failure mode or complete the bounded work directly.
- If Opencode cannot start after one escalated retry, stop delegating and complete or report the task directly.

## Token Discipline

Do not paste raw diffs, logs, install output, test output, or stack traces into the main response unless the user explicitly asks. Summarize the delegated result and your review outcome.

#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'USAGE'
Usage:
  delegate_opencode.sh [--print-summary] [--task-file FILE] [TASK]

Delegates a task to Opencode with stdout/stderr redirected to disk.
The script prints the generated summary.md path by default.

Environment variables:
  OPENCODE_BIN                 Opencode executable. Default: opencode
  OPENCODE_WORKDIR             Working directory. Default: current directory
  OPENCODE_HANDOFF_DIR          Handoff root. Default: $OPENCODE_WORKDIR/.opencode-handoffs
  OPENCODE_MODEL               Optional model identifier
  OPENCODE_MODEL_FLAG           Optional model flag. Default: --model
  OPENCODE_EXTRA_ARGS           Optional whitespace-split args appended before the prompt
  OPENCODE_PRINT_LOGS           Set to 0 to omit opencode --print-logs. Default: 1
  OPENCODE_USE_USER_STATE       Set to 1 to keep user XDG data/state. Default: 1 for opencode-go/*,
                               otherwise isolate under run dir
  OPENCODE_ISOLATE_CONFIG       Set to 1 to also isolate XDG config under the run dir
  OPENCODE_TIMEOUT_SECONDS      Optional timeout in seconds
  OPENCODE_SUMMARY_MAX_BYTES    Max bytes for --print-summary. Default: 12000
  OPENCODE_PERMISSION_RESPONSE_FILE
                               Optional orchestrator response to a previous permission request
USAGE
}

windows_path_to_wsl() {
  case "$1" in
    [A-Za-z]:[\\/]*)
      if command -v wslpath >/dev/null 2>&1; then
        wslpath -u "$1"
      else
        echo "error: Windows-style path requires wslpath: $1" >&2
        return 66
      fi
      ;;
    *)
      printf '%s\n' "$1"
      ;;
  esac
}

truthy() {
  case "${1:-}" in
    1|true|TRUE|yes|YES) return 0 ;;
    *) return 1 ;;
  esac
}

PRINT_SUMMARY=0
TASK_FILE=""
TASK=""

while [ "$#" -gt 0 ]; do
  case "$1" in
    --print-summary)
      PRINT_SUMMARY=1
      shift
      ;;
    --task-file)
      if [ "$#" -lt 2 ]; then
        echo "error: --task-file requires a path" >&2
        exit 64
      fi
      TASK_FILE="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    --)
      shift
      TASK="$*"
      break
      ;;
    *)
      if [ -z "$TASK" ]; then
        TASK="$1"
      else
        TASK="$TASK $1"
      fi
      shift
      ;;
  esac
done

if [ -n "$TASK_FILE" ]; then
  if [ ! -f "$TASK_FILE" ]; then
    echo "error: task file not found: $TASK_FILE" >&2
    exit 66
  fi
  TASK="$(cat "$TASK_FILE")"
fi

if [ -z "${TASK//[[:space:]]/}" ]; then
  echo "error: provide a task argument or --task-file" >&2
  usage >&2
  exit 64
fi

OPENCODE_BIN="${OPENCODE_BIN:-opencode}"
WORKDIR="$(windows_path_to_wsl "${OPENCODE_WORKDIR:-$(pwd)}")"
if [ ! -d "$WORKDIR" ]; then
  echo "error: working directory not found: $WORKDIR" >&2
  exit 66
fi
WORKDIR="$(cd "$WORKDIR" && pwd -P)"

HANDOFF_ROOT="$(windows_path_to_wsl "${OPENCODE_HANDOFF_DIR:-$WORKDIR/.opencode-handoffs}")"
case "$HANDOFF_ROOT" in
  /*) ;;
  *) HANDOFF_ROOT="$WORKDIR/$HANDOFF_ROOT" ;;
esac
RUN_ID="$(date +%Y%m%d-%H%M%S)-$$"
OUTDIR="$HANDOFF_ROOT/$RUN_ID"
PROMPT_FILE="$OUTDIR/prompt.md"
LOG_FILE="$OUTDIR/opencode.log"
SUMMARY_FILE="$OUTDIR/summary.md"
PERMISSION_REQUEST_FILE="$OUTDIR/permission-request.md"
PERMISSION_RESPONSE_FILE="${OPENCODE_PERMISSION_RESPONSE_FILE:-}"
STATUS_FILE="$OUTDIR/status.txt"
META_FILE="$OUTDIR/meta.env"
MAX_SUMMARY_BYTES="${OPENCODE_SUMMARY_MAX_BYTES:-12000}"

mkdir -p "$OUTDIR"

if [ -z "${OPENCODE_USE_USER_STATE+x}" ]; then
  case "${OPENCODE_MODEL:-}" in
    opencode-go/*)
      OPENCODE_USE_USER_STATE=1
      ;;
    *)
      OPENCODE_USE_USER_STATE=0
      ;;
  esac
fi

cat > "$PROMPT_FILE" <<EOF_PROMPT
You are a delegated implementation agent running under an orchestrator that must preserve context budget.

Task:
$TASK

Execution rules:
- Perform the requested work directly in the repository or working directory.
- Keep verbose reasoning, command output, package logs, test logs, stack traces, and full diffs out of your final response.
- Write a concise handoff summary to this exact path:
  $SUMMARY_FILE
- Do not rely on stdout for the handoff. Stdout and stderr are captured in a debug log and are not normally read by the orchestrator.
- If a tool call, command, network access, filesystem access, or other action is blocked by permissions, do not keep retrying and do not dump the transcript. Instead:
  1. Write a concise permission request to this exact path:
     $PERMISSION_REQUEST_FILE
  2. Include the requested action or command, why it is needed, the affected paths/services, and the consequence of denial.
  3. Write the handoff summary with Status: permission-needed and stop.
  4. Wait for the orchestrator to rerun you with the permission response included in this prompt.

The handoff summary must be markdown and include:
1. Status: success, partial, failed, or permission-needed
2. What changed
3. Files modified
4. Commands run
5. Tests/checks performed and their results
6. Remaining issues or follow-ups
7. Any files/logs the orchestrator should inspect only if debugging is needed
EOF_PROMPT

if [ -n "$PERMISSION_RESPONSE_FILE" ] && [ -f "$PERMISSION_RESPONSE_FILE" ]; then
  {
    echo
    echo "Orchestrator permission response:"
    cat "$PERMISSION_RESPONSE_FILE"
  } >> "$PROMPT_FILE"
fi

{
  echo "RUN_ID=$RUN_ID"
  echo "WORKDIR=$WORKDIR"
  echo "OUTDIR=$OUTDIR"
  echo "PROMPT_FILE=$PROMPT_FILE"
  echo "LOG_FILE=$LOG_FILE"
  echo "SUMMARY_FILE=$SUMMARY_FILE"
  echo "PERMISSION_REQUEST_FILE=$PERMISSION_REQUEST_FILE"
  echo "PERMISSION_RESPONSE_FILE=$PERMISSION_RESPONSE_FILE"
  echo "OPENCODE_BIN=$OPENCODE_BIN"
  echo "OPENCODE_MODEL=${OPENCODE_MODEL:-}"
  echo "OPENCODE_MODEL_FLAG=${OPENCODE_MODEL_FLAG:---model}"
  echo "OPENCODE_EXTRA_ARGS=${OPENCODE_EXTRA_ARGS:-}"
  echo "OPENCODE_PRINT_LOGS=${OPENCODE_PRINT_LOGS:-1}"
  echo "OPENCODE_USE_USER_STATE=${OPENCODE_USE_USER_STATE:-0}"
  echo "OPENCODE_ISOLATE_CONFIG=${OPENCODE_ISOLATE_CONFIG:-0}"
} > "$META_FILE"

cmd=("$OPENCODE_BIN")

if [ "${OPENCODE_PRINT_LOGS:-1}" != "0" ]; then
  cmd+=("--print-logs")
fi

cmd+=("run" "--dir" "$WORKDIR")

if [ -n "${OPENCODE_MODEL:-}" ]; then
  cmd+=("${OPENCODE_MODEL_FLAG:---model}" "$OPENCODE_MODEL")
fi

if [ -n "${OPENCODE_EXTRA_ARGS:-}" ]; then
  # shellcheck disable=SC2206
  extra_args=( ${OPENCODE_EXTRA_ARGS} )
  cmd+=("${extra_args[@]}")
fi

cmd+=("$(cat "$PROMPT_FILE")")

export SUMMARY_PATH="$SUMMARY_FILE"
export OPENCODE_SUMMARY_PATH="$SUMMARY_FILE"
export OPENCODE_HANDOFF_SUMMARY_PATH="$SUMMARY_FILE"

if ! truthy "${OPENCODE_USE_USER_STATE:-0}"; then
  export XDG_DATA_HOME="${XDG_DATA_HOME:-$OUTDIR/xdg-data}"
  export XDG_STATE_HOME="${XDG_STATE_HOME:-$OUTDIR/xdg-state}"
  mkdir -p "$XDG_DATA_HOME" "$XDG_STATE_HOME"
fi

if truthy "${OPENCODE_ISOLATE_CONFIG:-0}"; then
  export XDG_CONFIG_HOME="${XDG_CONFIG_HOME:-$OUTDIR/xdg-config}"
  mkdir -p "$XDG_CONFIG_HOME"
fi

set +e
(
  cd "$WORKDIR" || exit 66
  if [ -n "${OPENCODE_TIMEOUT_SECONDS:-}" ]; then
    timeout "$OPENCODE_TIMEOUT_SECONDS" "${cmd[@]}" > "$LOG_FILE" 2>&1
  else
    "${cmd[@]}" > "$LOG_FILE" 2>&1
  fi
)
EXIT_CODE=$?
set -e

echo "$EXIT_CODE" > "$STATUS_FILE"

if [ ! -f "$SUMMARY_FILE" ]; then
  {
    echo "# Opencode handoff"
    echo
    if [ -f "$PERMISSION_REQUEST_FILE" ]; then
      echo "Status: permission-needed"
      echo
      echo "Opencode requested an orchestrator permission decision."
      echo
      echo "Permission request: $PERMISSION_REQUEST_FILE"
    elif [ "$EXIT_CODE" -eq 0 ]; then
      echo "Status: partial"
      echo
      echo "Opencode exited successfully but did not create the requested summary file."
    else
      echo "Status: failed"
      echo
      echo "Opencode exited with code $EXIT_CODE and did not create the requested summary file."
    fi
    echo
    echo "Debug artifacts:"
    echo
    echo "- Prompt: $PROMPT_FILE"
    echo "- Full log: $LOG_FILE"
    echo "- Status: $STATUS_FILE"
  } > "$SUMMARY_FILE"
fi

if [ "$PRINT_SUMMARY" -eq 1 ]; then
  python3 - "$SUMMARY_FILE" "$MAX_SUMMARY_BYTES" <<'PY'
import pathlib
import sys
path = pathlib.Path(sys.argv[1])
limit = int(sys.argv[2])
data = path.read_bytes()
if len(data) > limit:
    sys.stdout.buffer.write(data[:limit])
    sys.stdout.write("\n\n[summary truncated; read the summary file for more]\n")
else:
    sys.stdout.buffer.write(data)
PY
else
  echo "$SUMMARY_FILE"
fi

exit "$EXIT_CODE"

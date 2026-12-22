#!/usr/bin/env bash
# ==============================================================================
# Script: bot-task.sh — gửi 1 task vào FreePi đang chạy (freepi-bridge) và chờ kết quả
# Chạy BÊN TRONG Ubuntu PRoot (cùng chỗ với FreePi đang mở trong tmux).
#
# Usage: bot-task.sh <task-id> <prompt-file|-> [timeout-seconds]
#   task-id      mã duy nhất, dùng làm tên file outbox/transcripts (vd. task-20261222-001)
#   prompt-file  file chứa prompt (self-contained), hoặc "-" để đọc từ stdin
#   timeout      giây chờ kết quả (mặc định 1800 = 30')
#
# Exit codes: 0 task completed, 1 timeout/lỗi, 2 input sai, 4 bridge đang reset/bận
# Output: JSON kết quả (outbox/<id>.json) ra stdout khi thành công.
# ==============================================================================
set -euo pipefail

BOT_DIR="${FREEPI_BOT_DIR:-$HOME/.freepi-bot}"
READY_WAIT="${FREEPI_BOT_READY_WAIT:-60}"
POLL_INTERVAL="${FREEPI_BOT_POLL_INTERVAL:-2}"

id="${1:-}"
prompt_file="${2:-}"
timeout="${3:-1800}"

if [ -z "$id" ] || [ -z "$prompt_file" ]; then
    echo "Usage: $0 <task-id> <prompt-file|-> [timeout-seconds]" >&2
    exit 2
fi
case "$id" in
    */*|*..*|.*) echo "task-id must be a plain file-name-safe string" >&2; exit 2 ;;
esac

mkdir -p "$BOT_DIR/inbox" "$BOT_DIR/outbox" "$BOT_DIR/error"

tmp_prompt=""
if [ "$prompt_file" = "-" ]; then
    tmp_prompt=$(mktemp)
    trap 'rm -f "$tmp_prompt"' EXIT
    cat > "$tmp_prompt"
    prompt_file="$tmp_prompt"
fi
if [ ! -s "$prompt_file" ]; then
    echo "prompt file is missing or empty: $prompt_file" >&2
    exit 2
fi

# --- 1. Chờ bridge sẵn sàng (session mới, không busy/resetting) -----------------
phase_of_state() {
    [ -f "$BOT_DIR/state.json" ] || { echo "none"; return; }
    jq -r '.phase // "none"' "$BOT_DIR/state.json" 2>/dev/null || echo "none"
}

waited=0
while :; do
    phase=$(phase_of_state)
    if [ "$phase" = "ready" ] && [ -f "$BOT_DIR/ready.json" ]; then
        break
    fi
    if [ "$waited" -ge "$READY_WAIT" ]; then
        echo "bridge not ready after ${READY_WAIT}s (phase=$phase). Is FreePi running in tmux and freepi-bridge installed?" >&2
        exit 4
    fi
    sleep 1
    waited=$((waited + 1))
done

# --- 2. Ghi task vào inbox (atomic rename) -------------------------------------
outbox="$BOT_DIR/outbox/$id.json"
errfile="$BOT_DIR/error/$id.json"
rm -f "$outbox" "$errfile"

staging="$BOT_DIR/inbox/.${id}.json.tmp"
jq -n --rawfile prompt "$prompt_file" --arg id "$id" '{id: $id, prompt: $prompt}' > "$staging"
mv "$staging" "$BOT_DIR/inbox/$id.json"
echo "[bot-task] queued $id" >&2

# --- 3. Chờ outbox/<id>.json (hoặc error/<id>.json) ---------------------------
deadline=$(( $(date +%s) + timeout ))
while :; do
    if [ -f "$outbox" ]; then
        status=$(jq -r '.status // "unknown"' "$outbox" 2>/dev/null || echo "unknown")
        if [ "$status" = "completed" ]; then
            cat "$outbox"
            exit 0
        fi
        echo "[bot-task] task $id ended with status=$status" >&2
        cat "$outbox" >&2
        exit 1
    fi
    if [ -f "$errfile" ]; then
        echo "[bot-task] task $id was rejected by the bridge:" >&2
        cat "$errfile" >&2
        exit 1
    fi
    if [ "$(date +%s)" -ge "$deadline" ]; then
        echo "[bot-task] timeout waiting for $id after ${timeout}s (phase=$(phase_of_state))" >&2
        exit 1
    fi
    sleep "$POLL_INTERVAL"
done

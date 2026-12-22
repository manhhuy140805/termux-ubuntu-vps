#!/bin/bash
# ==============================================================================
# Script: bot-watchdog.sh — giữ phiên FreePi sống, tự restart khi chết/treo (PRoot)
#
# Usage:
#   bot-watchdog.sh          one-shot check (dùng cho cron/pm2 cron)
#   bot-watchdog.sh loop     chạy liên tục, mỗi WATCHDOG_INTERVAL giây (mặc định 60)
#
# Kiểm tra:
#   - tmux session "freepi" còn sống?
#   - heartbeat.json mới hơn HEARTBEAT_MAX giây (mặc định 180)?
#   - state.json kẹt phase busy > BUSY_MAX_MIN phút (mặc định 60)?
#   - state.json kẹt phase resetting > RESET_MAX_MIN phút (mặc định 5)?
# Khi cần restart: ghi event watchdog_restart vào events.jsonl (telegram-relay báo),
# rồi gọi bot-services.sh restart.
#
# Env file tuỳ chọn: ~/.config/freepi-bot/bot.env (chmod 600)
# ==============================================================================
set -u
export PATH="/usr/local/bin:/usr/bin:/bin:$HOME/.local/bin:$HOME/.nvm/versions/node/$(ls "$HOME/.nvm/versions/node" 2>/dev/null | sort -V | tail -1)/bin:$PATH"
export HOME="${HOME:-/home/deploy}"

ENV_FILE="${BOT_ENV_FILE:-$HOME/.config/freepi-bot/bot.env}"
if [ -f "$ENV_FILE" ]; then
    # shellcheck disable=SC1090
    set -a; . "$ENV_FILE"; set +a
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SERVICES="${FREEPI_BOT_SERVICES:-$SCRIPT_DIR/bot-services.sh}"
BOT_DIR="${FREEPI_BOT_DIR:-$HOME/.freepi-bot}"
SESSION="${FREEPI_SESSION:-freepi}"
HEARTBEAT_MAX="${WATCHDOG_HEARTBEAT_MAX:-180}"
BUSY_MAX_MIN="${WATCHDOG_BUSY_MAX_MIN:-60}"
RESET_MAX_MIN="${WATCHDOG_RESET_MAX_MIN:-5}"
INTERVAL="${WATCHDOG_INTERVAL:-60}"
LOCK=/tmp/freepi-bot-watchdog.lock

age_of() { # age_of <file> → seconds since mtime, -1 if missing
    [ -f "$1" ] || { echo -1; return; }
    echo $(( $(date +%s) - $(stat -c %Y "$1" 2>/dev/null || echo 0) ))
}

emit_event() { # emit_event <event> <json-extra-fields...>
    local event="$1"; shift
    local extra=""
    local kv
    for kv in "$@"; do
        extra="${extra},\"${kv%%=*}\":\"${kv#*=}\""
    done
    mkdir -p "$BOT_DIR"
    printf '{"at":"%s","event":"%s"%s}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$event" "$extra" \
        >> "$BOT_DIR/events.jsonl" 2>/dev/null || true
}

restart_bot() { # restart_bot <reason>
    local reason="$1"
    emit_event watchdog_restart "reason=$reason"
    echo "[watchdog] restarting bot: $reason"
    FREEPI_BOT_WORKDIR="${FREEPI_BOT_WORKDIR:-$HOME}" "$SERVICES" restart 2>&1 | sed 's/^/[watchdog] /'
}

check_once() {
    local reason=""

    if ! tmux has-session -t "$SESSION" 2>/dev/null; then
        reason="tmux-session-missing"
    fi

    if [ -z "$reason" ]; then
        local hb_age
        hb_age=$(age_of "$BOT_DIR/heartbeat.json")
        if [ "$hb_age" -lt 0 ]; then
            reason="heartbeat-missing"
        elif [ "$hb_age" -gt "$HEARTBEAT_MAX" ]; then
            reason="heartbeat-stale-${hb_age}s"
        fi
    fi

    if [ -z "$reason" ] && [ -f "$BOT_DIR/state.json" ]; then
        local phase state_at state_age_min now
        phase=$(jq -r '.phase // "unknown"' "$BOT_DIR/state.json" 2>/dev/null || echo unknown)
        state_at=$(jq -r '.at // empty' "$BOT_DIR/state.json" 2>/dev/null)
        if [ -n "$state_at" ]; then
            now=$(date +%s)
            local ts
            ts=$(date -d "$state_at" +%s 2>/dev/null || echo "$now")
            state_age_min=$(( (now - ts) / 60 ))
            if [ "$phase" = "busy" ] && [ "$state_age_min" -ge "$BUSY_MAX_MIN" ]; then
                reason="busy-stuck-${state_age_min}min"
            elif [ "$phase" = "resetting" ] && [ "$state_age_min" -ge "$RESET_MAX_MIN" ]; then
                reason="resetting-stuck-${state_age_min}min"
            fi
        fi
    fi

    if [ -n "$reason" ]; then
        restart_bot "$reason"
        return 0
    fi
    return 0
}

if [ "${1:-}" = "loop" ]; then
    while true; do
        # Prevent overlapping watchdog runs; a long sleep loop keeps the lock only briefly.
        (
            exec 9>"$LOCK"
            flock -n 9 || exit 0
            check_once
        )
        sleep "$INTERVAL"
    done
else
    exec 9>"$LOCK"
    flock -n 9 || { echo "[watchdog] another instance is running"; exit 0; }
    check_once
fi

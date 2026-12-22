#!/bin/bash
# ==============================================================================
# Script: telegram-services.sh — quản lý telegram-relay (node, nohup + PID file)
# Chạy BÊN TRONG Ubuntu PRoot, cùng chỗ với bot-services.sh / freepi-bridge.ts.
#
# Usage: ./telegram-services.sh [start|stop|restart|status]
#
# Env file (chmod 600): ~/.config/freepi-bot/telegram.env
#   TELEGRAM_BOT_TOKEN=<token từ @BotFather>
#   TELEGRAM_CHAT_ID=123456789
#   FREEPI_BOT_DIR=/home/deploy/.freepi-bot        # tuỳ chọn
#   FREEPI_BOT_SERVICES=/home/deploy/scripts/bot-services.sh
#   TELEGRAM_STUCK_MINUTES=30
# ==============================================================================
set -u
export PATH="/usr/local/bin:/usr/bin:/bin:$HOME/.local/bin:$HOME/.nvm/versions/node/$(ls "$HOME/.nvm/versions/node" 2>/dev/null | sort -V | tail -1)/bin:$PATH"
export HOME="${HOME:-/home/deploy}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RELAY_JS="${TELEGRAM_RELAY_JS:-$SCRIPT_DIR/telegram-relay.mjs}"
ENV_FILE="${TELEGRAM_ENV_FILE:-$HOME/.config/freepi-bot/telegram.env}"
BOT_DIR="${FREEPI_BOT_DIR:-$HOME/.freepi-bot}"
PID_FILE="$BOT_DIR/telegram.pid"
LOG_DIR="$HOME/logs"
LOG="$LOG_DIR/telegram.log"

mkdir -p "$LOG_DIR" "$BOT_DIR"

pid_alive() { [ -f "$PID_FILE" ] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null; }

load_env() {
    if [ ! -f "$ENV_FILE" ]; then
        echo "[telegram] ERROR: env file not found: $ENV_FILE"
        echo "  Tạo file (chmod 600) với TELEGRAM_BOT_TOKEN và TELEGRAM_CHAT_ID."
        return 1
    fi
    # shellcheck disable=SC1090
    set -a; . "$ENV_FILE"; set +a
    if [ -z "${TELEGRAM_BOT_TOKEN:-}" ]; then
        echo "[telegram] ERROR: TELEGRAM_BOT_TOKEN is empty in $ENV_FILE"
        return 1
    fi
    if [ ! -f "$RELAY_JS" ]; then
        echo "[telegram] ERROR: relay script not found: $RELAY_JS"
        return 1
    fi
    if ! command -v node >/dev/null 2>&1; then
        echo "[telegram] ERROR: node not found in PATH"
        return 1
    fi
}

start_relay() {
    if pid_alive; then
        echo "[telegram] already running (pid $(cat "$PID_FILE"))."
        return 0
    fi
    load_env || return 1
    nohup node "$RELAY_JS" >> "$LOG" 2>&1 < /dev/null &
    echo $! > "$PID_FILE"
    sleep 2
    if pid_alive; then
        echo "[telegram] started (pid $(cat "$PID_FILE")), log: $LOG"
        return 0
    fi
    echo "[telegram] ERROR: exited immediately — tail $LOG:"
    tail -5 "$LOG"
    rm -f "$PID_FILE"
    return 1
}

stop_relay() {
    if pid_alive; then
        kill "$(cat "$PID_FILE")" 2>/dev/null
        for _ in $(seq 1 10); do pid_alive || break; sleep 1; done
        pkill -f "node $RELAY_JS" 2>/dev/null
        echo "[telegram] stopped."
    else
        echo "[telegram] not running."
    fi
    rm -f "$PID_FILE"
}

status_relay() {
    echo "=== telegram-relay ==="
    echo "process: $(pid_alive && echo "RUNNING (pid $(cat "$PID_FILE"))" || echo 'DOWN')"
    echo "env:     $([ -f "$ENV_FILE" ] && echo "$ENV_FILE ($(stat -c %a "$ENV_FILE" 2>/dev/null))" || echo 'MISSING')"
    echo "log:     $(ls -lh "$LOG" 2>/dev/null | awk '{print $5, $9}' || echo '-')"
    echo "spool:   $BOT_DIR"
    [ -f "$LOG" ] && echo "--- tail ---" && tail -3 "$LOG"
}

case "${1:-start}" in
    start)   start_relay ;;
    stop)    stop_relay ;;
    restart) stop_relay; sleep 1; start_relay ;;
    status)  status_relay ;;
    *)       start_relay ;;
esac

#!/bin/bash
# ==============================================================================
# Script: bot-services.sh — quản lý phiên FreePi sống lâu trong tmux (PRoot)
# Chạy BÊN TRONG Ubuntu PRoot (cùng chỗ với focus-services.sh / start-services.sh).
#
# Usage: ./bot-services.sh [start|stop|restart|status]
#   start    mở tmux session "freepi" chạy free-pi-cli (nếu chưa chạy) rồi chờ ready.json
#   stop     đóng tmux session "freepi"
#   restart  stop + start
#   status   tmux / ready.json / state.json / node RSS / log
#
# Biến môi trường:
#   FREEPI_BOT_DIR     thư mục spool (mặc định ~/.freepi-bot)
#   FREEPI_BOT_WORKDIR thư mục làm việc của agent (mặc định $HOME/work/<...> hoặc $HOME)
#   FREEPI_BIN         binary free-pi-cli (mặc định `free-pi-cli` trong PATH)
#   FREEPI_SESSION     tên tmux session (mặc định "freepi")
# ==============================================================================
set -u
export PATH="/usr/local/bin:/usr/bin:/bin:$HOME/.local/bin:$HOME/.nvm/versions/node/$(ls "$HOME/.nvm/versions/node" 2>/dev/null | sort -V | tail -1)/bin:$PATH"
export HOME="${HOME:-/home/deploy}"

# Optional shared env file (chmod 600): FREEPI_BOT_WORKDIR, FREEPI_BOT_DIR, ...
ENV_FILE="${BOT_ENV_FILE:-$HOME/.config/freepi-bot/bot.env}"
if [ -f "$ENV_FILE" ]; then
    # shellcheck disable=SC1090
    set -a; . "$ENV_FILE"; set +a
fi

BOT_DIR="${FREEPI_BOT_DIR:-$HOME/.freepi-bot}"
SESSION="${FREEPI_SESSION:-freepi}"
FREEPI_BIN="${FREEPI_BIN:-free-pi-cli}"
WORKDIR="${FREEPI_BOT_WORKDIR:-$HOME}"
LOG_DIR="$HOME/logs"
LOG="$LOG_DIR/freepi.log"
READY="$BOT_DIR/ready.json"

mkdir -p "$LOG_DIR" "$BOT_DIR"

session_alive() { tmux has-session -t "$SESSION" 2>/dev/null; }

ready_age_seconds() {
    [ -f "$READY" ] || { echo "-1"; return; }
    echo $(( $(date +%s) - $(stat -c %Y "$READY") ))
}

start_bot() {
    if session_alive; then
        echo "[freepi] tmux session '$SESSION' already running."
        return 0
    fi
    if ! command -v tmux >/dev/null 2>&1; then
        echo "[freepi] ERROR: tmux is not installed (apt-get install -y tmux)."
        return 1
    fi
    if ! command -v "$FREEPI_BIN" >/dev/null 2>&1; then
        echo "[freepi] ERROR: '$FREEPI_BIN' not found in PATH. Set FREEPI_BIN."
        return 1
    fi
    mkdir -p "$WORKDIR"
    # Marker so we only accept a ready.json written by THIS start, never a stale one.
    marker="$BOT_DIR/.start-marker"
    touch "$marker"
    # FreePi luôn mở InteractiveMode (TUI) — tmux cấp TTY cho nó.
    tmux new-session -d -s "$SESSION" -c "$WORKDIR" \
        "export FREEPI_NO_AUTO_UPDATE=1 FREEPI_BOT_DIR='$BOT_DIR'; exec $FREEPI_BIN 2>&1 | tee -a '$LOG'"
    # First boot after a workspace change can take up to ~45-60s (model catalog refresh).
    for _ in $(seq 1 60); do
        if [ -f "$READY" ] && [ "$READY" -nt "$marker" ]; then
            age=$(ready_age_seconds)
            echo "[freepi] ready (tmux '$SESSION', ready.json ${age}s old)"
            return 0
        fi
        sleep 1
    done
    echo "[freepi] WARN: tmux started but no fresh ready.json after 60s."
    echo "  - First run? Attach and finish sign-in/consent:  tmux attach -t $SESSION"
    echo "  - Extension installed? ~/.free-pi/agent/extensions/freepi-bridge.ts"
    echo "  - Log: $LOG"
    return 1
}

stop_bot() {
    if session_alive; then
        tmux kill-session -t "$SESSION"
        echo "[freepi] tmux session '$SESSION' stopped."
    else
        echo "[freepi] not running."
    fi
    # PRoot/tmux can leave the CLI process behind after kill-session; FreePi allows
    # only one session per account, so always clear a leftover process.
    pkill -x free-pi 2>/dev/null && echo "[freepi] leftover free-pi process cleared."
    return 0
}

status_bot() {
    echo "=== FreePi bot (freepi-bridge) ==="
    echo "tmux:    $(session_alive && echo "RUNNING ($SESSION)" || echo 'DOWN')"
    echo "binary:  $(command -v "$FREEPI_BIN" 2>/dev/null || echo 'NOT FOUND')"
    echo "workdir: $WORKDIR"
    echo "spool:   $BOT_DIR"
    if [ -f "$BOT_DIR/state.json" ]; then
        echo "state:   $(jq -c '.' "$BOT_DIR/state.json" 2>/dev/null || cat "$BOT_DIR/state.json")"
    else
        echo "state:   (none)"
    fi
    echo "ready:   $(ready_age_seconds)s old $( [ -f "$READY" ] && echo "- $(jq -c '{sessionId, reason, at}' "$READY" 2>/dev/null || true)")"
    echo "inbox:   $(ls "$BOT_DIR/inbox"/*.json 2>/dev/null | wc -l) pending"
    echo "outbox:  $(ls "$BOT_DIR/outbox"/*.json 2>/dev/null | wc -l) results"
    echo "rss:     $(ps -eo rss=,comm= 2>/dev/null | awk '$2 == "free-pi" || $2 == "node" {printf "%d MB (%s)  ", $1/1024, $2}' || echo 'n/a')"
    [ -f "$LOG" ] && echo "log:     $(ls -lh "$LOG" | awk '{print $5, $9}')"
}

case "${1:-start}" in
    start)   start_bot ;;
    stop)    stop_bot ;;
    restart) stop_bot; sleep 2; start_bot ;;
    status)  status_bot ;;
    *)       start_bot ;;
esac

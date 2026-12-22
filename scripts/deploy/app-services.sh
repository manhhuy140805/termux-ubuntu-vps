#!/bin/bash
# ==============================================================================
# Script: app-services.sh — quản lý RIÊNG 1 app trên Android VPS đa dịch vụ.
# KHÔNG đụng SSH, cloudflared hay các app PM2 khác.
# (Từ focus-services.sh của FocusProject, tham số hoá bằng env.)
#
# Location: ~/scripts/app-services.sh inside Ubuntu PRoot
# Usage: ./app-services.sh [start|stop|restart|status]
#
# Env (mặc định = FocusProject):
#   APP_NAME=focus-project   APP_DIR=~/projects/focus-project
#   BIN_NAME=vikunja         APP_PORT=3456
#   HEALTH_PATH=/api/v2/info DB_FILE=$APP_DIR/vikunja.db
# ==============================================================================
set -u
export PATH="/usr/local/bin:/usr/bin:/bin:$PATH"
export HOME="${HOME:-/home/deploy}"

APP_NAME="${APP_NAME:-focus-project}"
APP_DIR="${APP_DIR:-$HOME/projects/focus-project}"
BIN_NAME="${BIN_NAME:-vikunja}"
APP_PORT="${APP_PORT:-3456}"
HEALTH_PATH="${HEALTH_PATH:-/api/v2/info}"
DB_FILE="${DB_FILE-$APP_DIR/vikunja.db}"
BIN="$APP_DIR/$BIN_NAME"
LOG_DIR="${LOG_DIR:-$HOME/logs}"
PID_FILE="$LOG_DIR/$APP_NAME.pid"
LOG_FILE="$LOG_DIR/$APP_NAME.log"

mkdir -p "$LOG_DIR" "$APP_DIR"

# PRoot: ss/netlink và /proc/net/tcp đều bị chặn — dùng bash /dev/tcp builtin
# (exit 0 = connect OK = port busy; connection refused = port free)
port_busy() {
    local p="${1:-}"
    [ -n "$p" ] || return 1
    (exec 3<>"/dev/tcp/127.0.0.1/$p") 2>/dev/null || return 1
    exec 3<&- 3>&- 2>/dev/null
}

pid_alive() { [ -f "$PID_FILE" ] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null; }

start_app() {
    if port_busy "$APP_PORT"; then
        echo "[$APP_NAME] port $APP_PORT already in use — is it already running?"
        return 1
    fi
    if [ ! -x "$BIN" ]; then
        echo "[$APP_NAME] ERROR: binary not found at $BIN"
        return 1
    fi
    cd "$APP_DIR" || return 1
    nohup "$BIN" > "$LOG_FILE" 2>&1 < /dev/null &
    echo $! > "$PID_FILE"
    for _ in $(seq 1 20); do
        if curl -sf -o /dev/null "http://127.0.0.1:$APP_PORT$HEALTH_PATH"; then
            echo "[$APP_NAME] healthy on :$APP_PORT (pid $(cat "$PID_FILE"))"
            return 0
        fi
        sleep 1
    done
    echo "[$APP_NAME] WARN: not healthy after 20s — tail $LOG_FILE:"
    tail -5 "$LOG_FILE"
    return 1
}

stop_app() {
    if pid_alive; then
        kill "$(cat "$PID_FILE")" 2>/dev/null
        for _ in $(seq 1 10); do pid_alive || break; sleep 1; done
    fi
    # Fallback: match đúng binary path, không đụng process khác
    pkill -f "^$BIN( |$)" 2>/dev/null
    rm -f "$PID_FILE"
    port_busy "$APP_PORT" && echo "[$APP_NAME] WARN: port $APP_PORT still busy" \
        || echo "[$APP_NAME] stopped."
}

status_app() {
    echo "=== $APP_NAME ==="
    echo "Binary:  $(ls -lh "$BIN" 2>/dev/null | awk '{print $5, $9}' || echo 'NOT FOUND')"
    if [ -n "$DB_FILE" ]; then
        echo "DB:      $(ls -lh "$DB_FILE" 2>/dev/null | awk '{print $5, $9}' || echo 'NOT FOUND')"
    fi
    echo "Port:    $(port_busy "$APP_PORT" && echo "LISTENING :$APP_PORT" || echo 'DOWN')"
    echo "Health:  $(curl -sf -o /dev/null "http://127.0.0.1:$APP_PORT$HEALTH_PATH" && echo OK || echo FAIL)"
    echo "Log:     $(ls -lh "$LOG_FILE" 2>/dev/null | awk '{print $5, $9}')"
}

case "${1:-start}" in
    start)   start_app ;;
    stop)    stop_app ;;
    restart) stop_app; sleep 2; start_app ;;
    status)  status_app ;;
    *)       start_app ;;
esac

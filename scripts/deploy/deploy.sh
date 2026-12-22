#!/bin/bash
# ==============================================================================
# Script: deploy.sh — server-side artifact deploy trên Android VPS (Ubuntu PRoot)
# Quy trình này lấy từ FocusProject (Go + Vue, 1 binary arm64 + SQLite) và đã
# được tham số hoá bằng biến môi trường để dùng cho app khác.
#
# Chạy BÊN TRONG Ubuntu PRoot (do CI gọi qua SSH, hoặc chạy tay / từ máy dev).
# Usage:
#   ./deploy.sh <path-to-artifact.tar.gz>   — deploy từ file artifact có sẵn
#   ./deploy.sh --pull <release-tag>        — tải artifact từ GitHub Release
#
# Artifact: tar.gz chứa binary (mặc định ./vikunja) đã cross-compile arm64.
# Repo GitHub chứa release phải public (hoặc dùng curl với token qua GITHUB_TOKEN).
#
# Biến môi trường (mặc định = cấu hình FocusProject hiện tại):
#   APP_NAME=focus-project        tên PM2 + tên hiển thị
#   APP_DIR=~/projects/focus-project
#   BIN_NAME=vikunja              tên binary trong artifact (cũng mp tên file)
#   APP_PORT=3456
#   HEALTH_PATH=/api/v2/info
#   DB_FILE=$APP_DIR/vikunja.db   file DB SQLite cần backup (để trống nếu không có)
#   GITHUB_REPO=manhhuy140805/FocusProject
#   ARTIFACT_NAME=vikunja-arm64.tar.gz
#   KEEP_BACKUPS=5
#   SERVICES_SCRIPT=~/scripts/app-services.sh   fallback khi không có PM2
# ==============================================================================
set -euo pipefail

export PATH="/usr/local/bin:/usr/bin:/bin:$PATH"
export HOME="${HOME:-/home/deploy}"

APP_NAME="${APP_NAME:-focus-project}"
APP_DIR="${APP_DIR:-$HOME/projects/focus-project}"
BIN_NAME="${BIN_NAME:-vikunja}"
APP_PORT="${APP_PORT:-3456}"
HEALTH_PATH="${HEALTH_PATH:-/api/v2/info}"
DB_FILE="${DB_FILE-$APP_DIR/vikunja.db}"
GITHUB_REPO="${GITHUB_REPO:-manhhuy140805/FocusProject}"
ARTIFACT_NAME="${ARTIFACT_NAME:-vikunja-arm64.tar.gz}"
BACKUP_DIR="${BACKUP_DIR:-$HOME/backups}"
INCOMING_DIR="${INCOMING_DIR:-$HOME/incoming}"
LOG_DIR="${LOG_DIR:-$HOME/logs}"
KEEP_BACKUPS="${KEEP_BACKUPS:-5}"
SERVICES_SCRIPT="${SERVICES_SCRIPT:-$HOME/scripts/app-services.sh}"
BIN="$APP_DIR/$BIN_NAME"

MODE="${1:-}"
if [ "$MODE" = "--pull" ]; then
    TAG="${2:-deploy-latest}"
    mkdir -p "$INCOMING_DIR"
    ARTIFACT="$INCOMING_DIR/$ARTIFACT_NAME"
    URL="https://github.com/$GITHUB_REPO/releases/download/$TAG/$ARTIFACT_NAME"
    echo "Pulling artifact from $URL ..."
    CURL_AUTH=()
    [ -n "${GITHUB_TOKEN:-}" ] && CURL_AUTH=(-H "Authorization: Bearer $GITHUB_TOKEN")
    curl -fSL --retry 3 --retry-delay 2 "${CURL_AUTH[@]}" -o "$ARTIFACT.tmp" "$URL"
    mv "$ARTIFACT.tmp" "$ARTIFACT"
elif [ -n "$MODE" ] && [ -f "$MODE" ]; then
    ARTIFACT="$MODE"
else
    echo "Usage: $0 <path-to-artifact.tar.gz> | $0 --pull <release-tag>"
    exit 1
fi

mkdir -p "$APP_DIR" "$BACKUP_DIR" "$LOG_DIR"

# PRoot: ss/netlink và /proc/net/tcp đều bị chặn — dùng bash /dev/tcp builtin
# (exit 0 = connect OK = port busy; connection refused = port free)
port_busy() {
    local p="${1:-}"
    [ -n "$p" ] || return 1
    (exec 3<>"/dev/tcp/127.0.0.1/$p") 2>/dev/null || return 1
    exec 3<&- 3>&- 2>/dev/null
}

echo "=== Deploy $APP_NAME [$(date '+%Y-%m-%d %H:%M:%S')] ==="
echo "[1/5] Artifact: $ARTIFACT ($(du -h "$ARTIFACT" | cut -f1))"

# --- 1. Backup binary + DB hiện tại ---
if [ -x "$BIN" ]; then
    STAMP=$(date '+%Y%m%d-%H%M%S')
    cp "$BIN" "$BACKUP_DIR/$BIN_NAME-$STAMP.bak"
    if [ -n "$DB_FILE" ] && [ -f "$DB_FILE" ]; then
        cp "$DB_FILE" "$BACKUP_DIR/$APP_NAME-db-$STAMP.bak"
    fi
    ls -1t "$BACKUP_DIR/$BIN_NAME-"*.bak 2>/dev/null | tail -n +"$((KEEP_BACKUPS + 1))" | xargs -r rm -f
    echo "[2/5] Backup saved to $BACKUP_DIR (keep $KEEP_BACKUPS)."
else
    echo "[2/5] No previous binary — first deploy."
fi

# --- 2. Dừng app qua PM2 (chỉ app này — KHÔNG đụng SSH/tunnel/app khác) ---
if command -v pm2 >/dev/null 2>&1 && pm2 describe "$APP_NAME" >/dev/null 2>&1; then
    pm2 stop "$APP_NAME" >/dev/null
    for _ in $(seq 1 10); do
        port_busy "$APP_PORT" || break
        sleep 1
    done
    echo "[3/5] $APP_NAME stopped via PM2."
elif port_busy "$APP_PORT"; then
    pkill -f "$APP_DIR/$BIN_NAME" 2>/dev/null || true
    for _ in $(seq 1 10); do
        port_busy "$APP_PORT" || break
        sleep 1
    done
    echo "[3/5] $APP_NAME stopped (nohup fallback)."
else
    echo "[3/5] $APP_NAME was not running."
fi

# --- 3. Giải nén artifact ---
tar -xzf "$ARTIFACT" -C "$APP_DIR"
chmod +x "$BIN"
echo "[4/5] Unpacked: $(ls -lh "$BIN" | awk '{print $5}')"

# --- 4. Khởi động + health check ---
if command -v pm2 >/dev/null 2>&1; then
    if pm2 describe "$APP_NAME" >/dev/null 2>&1; then
        pm2 restart "$APP_NAME" --update-env >/dev/null
        echo "[4/5] $APP_NAME restarted via PM2."
    else
        pm2 start "$BIN" --name "$APP_NAME" --cwd "$APP_DIR" --time >/dev/null
        echo "[4/5] $APP_NAME started via PM2 (new)."
    fi
else
    if [ -x "$SERVICES_SCRIPT" ]; then
        "$SERVICES_SCRIPT" start
    else
        cd "$APP_DIR"
        nohup "$BIN" > "$LOG_DIR/$APP_NAME.log" 2>&1 < /dev/null &
        echo $! > "$LOG_DIR/$APP_NAME.pid"
        echo "[4/5] $APP_NAME started via nohup."
    fi
fi

for _ in $(seq 1 15); do
    if curl -sf -o /dev/null "http://127.0.0.1:$APP_PORT$HEALTH_PATH"; then
        echo "[5/5] Health check OK — http://127.0.0.1:$APP_PORT$HEALTH_PATH"
        echo "=== Deploy SUCCESS ==="
        exit 0
    fi
    sleep 1
done

echo "[5/5] FAILED — app not healthy. Log tail:"
tail -20 "$LOG_DIR/$APP_NAME.log" 2>/dev/null || tail -20 "$LOG_DIR/vikunja.log" 2>/dev/null || true
exit 1

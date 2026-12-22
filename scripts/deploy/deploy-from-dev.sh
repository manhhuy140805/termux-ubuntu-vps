#!/bin/bash
# ==============================================================================
# Script: deploy-from-dev.sh — deploy artifact lên Android VPS TỪ MÁY DEV (1 lệnh)
# Quy trình FocusProject: CI đã build + publish release "deploy-latest" (push main).
# Flow: SSH vào phone (Tailscale hoặc adb forward) → phone tự curl artifact từ
#       GitHub release → backup binary + DB → pm2 stop/restart → health check.
#
# Usage: ./deploy-from-dev.sh [release-tag]      (mặc định deploy-latest)
#
# Cấu hình qua env (mặc định khớp setup FocusProject hiện tại):
#   VPS_HOST (100.94.18.108 — IP Tailscale của phone; dùng 127.0.0.1 nếu adb forward)
#   VPS_PORT (2222), VPS_USER (deploy), VPS_KEY (~/.ssh/focusproject-deploy-ci)
#   APP_NAME (focus-project) — chỉ dùng cho lệnh status sau deploy
#   (tương thích ngược: FOCUS_VPS_HOST/PORT/USER/KEY cũng được chấp nhận)
#
# Ví dụ qua cáp USB (không cần Tailscale):  adb forward tcp:2222 tcp:2222
#   VPS_HOST=127.0.0.1 VPS_KEY=~/.ssh/id_ed25519 ./deploy-from-dev.sh
# ==============================================================================
set -euo pipefail

TAG="${1:-deploy-latest}"
HOST="${VPS_HOST:-${FOCUS_VPS_HOST:-100.94.18.108}}"
PORT="${VPS_PORT:-${FOCUS_VPS_PORT:-2222}}"
USER="${VPS_USER:-${FOCUS_VPS_USER:-deploy}}"
KEY="${VPS_KEY:-${FOCUS_VPS_KEY:-$HOME/.ssh/focusproject-deploy-ci}}"
APP_NAME="${APP_NAME:-focus-project}"

if [ ! -f "$KEY" ]; then
    echo "SSH key not found: $KEY (set VPS_KEY=...)" >&2
    exit 1
fi

echo "Deploy $TAG → $USER@$HOST:$PORT (app: $APP_NAME)"
exec ssh -i "$KEY" -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=15 \
    -p "$PORT" "$USER@$HOST" \
    "APP_NAME='$APP_NAME' bash ~/scripts/deploy.sh --pull '$TAG' && APP_NAME='$APP_NAME' bash ~/scripts/app-services.sh status"

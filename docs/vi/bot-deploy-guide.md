# Deploy & Setup Bot AI Worker (FreePi) trên Android VPS

[**[🇬🇧 Read English Version](../en/bot-deploy-guide.md)** • **[🏠 Trang chủ](../../README.vi.md)**]

Tài liệu này hướng dẫn triển khai **bot AI worker** chạy trong **Ubuntu PRoot (Termux trên Android)** — biến điện thoại Android VPS thành một con bot nhận task, tự làm việc trong thư mục dự án, lưu transcript, tự reset giữa các task, báo cáo và nhận lệnh qua **Telegram**.

Bộ script đi kèm: [`scripts/bot/`](../../scripts/bot/README.md).

---

## 1. Cách nó hoạt động

### 1.1. Kiến trúc

```text
┌─────────────────────────── Ubuntu PRoot (Android) ──────────────────────────┐
│  tmux "freepi"  ──  free-pi-cli (TUI, sống lâu, FREEPI_NO_AUTO_UPDATE=1)     │
│                       └─ extension freepi-bridge.ts                         │
│                            ├─ poll ~/.freepi-bot/inbox/*.json mỗi 1s        │
│                            ├─ pi.sendUserMessage(prompt)  → 1 lượt agent    │
│                            ├─ gom message_end → transcript                  │
│                            ├─ agent_settled → outbox + copy transcript      │
│                            └─ /bot-reset → ctx.newSession() (session mới)   │
│                                                                             │
│  bot-services.sh     start/stop/restart/status tmux "freepi"               │
│  bot-task.sh         gửi task (id + file prompt) và chờ outbox             │
│  telegram-relay.mjs  báo cáo ✅/⛔ → Telegram, nhận lệnh + menu nút        │
│  bot-watchdog.sh     tự restart khi tmux chết / heartbeat stale / kẹt     │
└─────────────────────────────────────────────────────────────────────────────┘
        │ HTTPS (model qua FreePi)           │ HTTPS Telegram Bot API
        ▼                                    ▼
   api.freepi.ai                        api.telegram.org
```

### 1.2. Vì sao chạy trong tmux + extension

`free-pi-cli` (v0.6.43) **không có** chế độ `--print`/`--mode json`; nó từ chối cờ lạ và luôn mở `InteractiveMode` (TUI) → cần TTY. Trong PRoot, `tmux` cấp TTY cho nó. Điều khiển không cần scrape màn hình nhờ extension API của pi/FreePi:

- `pi.sendUserMessage(text)` — bơm prompt vào session, luôn mở 1 lượt agent.
- Event: `message_end`, `agent_end`, `agent_settled` (Pi dừng hẳn), `session_start` (`reason: startup|new|reload|resume|fork`), `session_compact`, `ui_prompt_start`.
- `ctx.getContextUsage()` → `{tokens, contextWindow, percent}`.
- `ctx.sessionManager.getSessionFile()` / `getSessionId()`.
- Command `/bot-reset` (đăng ký bởi bridge) gọi `ctx.newSession()` → session mới **không restart tiến trình**.
- Extension nạp từ `~/.free-pi/agent/extensions/` (FreePi truyền `PI_CODING_AGENT_DIR` cho pi).

### 1.3. Vòng đời một task

1. Ghi `inbox/<name>.json` chứa `{"id":"task-42","prompt":"..."}` (qua `bot-task.sh`, Telegram, hoặc adapter).
2. Bridge rename sang `processing/`, gọi `pi.sendUserMessage(prompt)`, `state.json = busy`.
3. Agent làm việc; bridge gom `message_end` (text assistant, tool calls/results) vào bộ nhớ.
4. `agent_settled` → ghi `outbox/<id>.json` (status, text cuối, usage, sessionId/file, đường dẫn transcript) + `transcripts/<id>.json` + `transcripts/<id>.session.jsonl` (bản nguyên vẹn, mở lại được bằng `--resume`).
5. Bridge tự gửi `/bot-reset` → session mới sạch → `ready.json` mới, `state.json = ready`. Session cũ vẫn nằm trên đĩa (**giữ transcript đầy đủ, context sạch cho task sau**).

---

## 2. Yêu cầu & chuẩn bị

| Tài nguyên | Yêu cầu |
|---|---|
| Hệ điều hành | Ubuntu PRoot trong Termux (hoặc Linux thường) |
| RAM | Điện thoại tổng ≥ 3–4 GB khuyến nghị. FreePi Node ~155–185 MB RSS khi chạy, relay ~40 MB |
| Đĩa | ≥ 500 MB trống cho Node + FreePi + repo + transcript |
| Phần mềm | Node ≥ 22.15, `tmux`, `jq`, `git`, `curl` |
| Android | `termux-wake-lock`, tắt tối ưu pin cho Termux (doze whitelist) |
| PRoot | Không systemd/`swapon`/`ss` → dùng `nohup` + tmux + PM2 + `bash /dev/tcp` |

### Cây thư mục trên máy

```text
~/scripts/
  bot-services.sh      # start/stop/restart/status phiên FreePi trong tmux
  bot-task.sh          # gửi task + chờ kết quả (CLI)
  bot-watchdog.sh      # one-shot | loop: tự restart khi chết/treo
  telegram-relay.mjs   # daemon Node thuần (không npm deps) cho Telegram
  telegram-services.sh # start/stop/restart/status relay
~/.free-pi/agent/extensions/
  freepi-bridge.ts     # extension điều khiển FreePi
~/.freepi-bot/         # spool (xem §3)
~/.config/freepi-bot/
  bot.env              # chmod 600: FREEPI_BOT_WORKDIR, WATCHDOG_*
  telegram.env         # chmod 600: TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID
~/logs/                # freepi.log, telegram.log, bot-boot.log
```

### Bảo mật

- Token chỉ nằm trong env file **chmod 600** hoặc `~/.free-pi/agent/credentials.json`; không commit/không in log.
- Telegram relay chỉ thực thi lệnh cho chat id trong `TELEGRAM_CHAT_ID`; chat lạ chỉ nhận lại chat id của họ.
- pi/FreePi **không hỏi duyệt từng tool call** → chỉ cho agent làm việc trong thư mục đã định, không để credential production cạnh đó.
- Trong lúc bridge đang chạy task, **không gõ vào TUI** (prompt tay sẽ chen vào context task). Chat tay thì `bot-services.sh stop` trước.

---

## 3. Tham chiếu hệ thống

### 3.1. Lệnh

```sh
# Phiên FreePi trong tmux
FREEPI_BOT_WORKDIR=~/work/<repo> ~/scripts/bot-services.sh start|stop|restart|status

# Gửi 1 task (exit 0 = completed in JSON outbox; 1 = aborted/error/timeout; 4 = bridge chưa ready)
~/scripts/bot-task.sh <task-id> <prompt-file|-> [timeout-seconds]

# Telegram relay
~/scripts/telegram-services.sh start|stop|restart|status

# Watchdog
~/scripts/bot-watchdog.sh            # one-shot
~/scripts/bot-watchdog.sh loop       # chạy liên tục (PM2)
```

### 3.2. Spool (`FREEPI_BOT_DIR`, mặc định `~/.freepi-bot`)

```text
inbox/<name>.json            script → bridge   {"id":"task-42","prompt":"..."}
                                              {"cmd":"reset"} | {"cmd":"abort"}
processing/                  inbox đã nhận (rename atomic)
outbox/<id>.json             {id,status,text,usage,sessionId,sessionFile,transcript,nativeTranscript,startedAt,finishedAt}
error/<id>.json              task bị từ chối (JSON lỗi, thiếu field, gửi prompt lỗi)
transcripts/<id>.json        transcript gom (text + tool call/result, cắt 4000 ký tự)
transcripts/<id>.session.jsonl  bản nguyên vẹn file session FreePi
ready.json                   mỗi session_start: {sessionId, sessionFile, at, reason}
state.json                   {phase:"ready"|"busy"|"resetting", id, at}
heartbeat.json               {at, phase, id} — rewrite mỗi ~15s khi extension còn sống
events.jsonl                 sự kiện cho relay (ui_prompt_start, watchdog_restart)
bridge.log                   JSONL mọi sự kiện bridge
telegram-state.json          offset + đã báo gì (relay)
telegram.log                 log relay
```

### 3.3. Biến môi trường chính

| Biến | Mặc định | Ý nghĩa |
|---|---|---|
| `FREEPI_BOT_DIR` | `~/.freepi-bot` | thư mục spool |
| `FREEPI_BOT_WORKDIR` | `/home/dev` | cwd phiên FreePi (lưu trong `bot.env`, đổi qua Telegram) |
| `FREEPI_BOT_AUTO_RESET` | `1` | `0` = không tự reset sau task (debug) |
| `FREEPI_BOT_POLL_MS` | `1000` | chu kỳ poll inbox |
| `FREEPI_BOT_MAX_FIELD` | `4000` | cắt text/args trong transcript gom |
| `FREEPI_BOT_HEARTBEAT_MS` | `15000` | chu kỳ ghi heartbeat |
| `FREEPI_SESSION` | `freepi` | tên tmux session |
| `FREEPI_BIN` | `free-pi-cli` | binary FreePi |
| `WATCHDOG_INTERVAL` | `60` | chu kỳ watchdog loop |
| `WATCHDOG_HEARTBEAT_MAX` | `180` | giây tối đa heartbeat cũ |
| `WATCHDOG_BUSY_MAX_MIN` | `60` | phút tối đa kẹt `busy` |
| `WATCHDOG_RESET_MAX_MIN` | `5` | phút tối đa kẹt `resetting` |
| `TELEGRAM_BOT_TOKEN` | — | token @BotFather (bắt buộc cho relay) |
| `TELEGRAM_CHAT_ID` | — | chat id được phép (nhiều id cách dấu phẩy) |
| `TELEGRAM_STUCK_MINUTES` | `30` | ngưỡng báo task có thể bị block |
| `TELEGRAM_RESET_STUCK_MINUTES` | `5` | ngưỡng báo kẹt resetting |
| `WORKSPACES_ROOT` | `/home/dev` | root để picker duyệt workspace (nhiều root cách dấu phẩy; fallback `~/work`+`~/projects` nếu `/home/dev` chưa có) |
| `WORKSPACES_EXCLUDE` | _(trống)_ | tên thư mục ẩn khỏi workspace picker (cách dấu phẩy) |

### 3.4. Quy ước prompt

Mỗi prompt phải **self-contained** và kết thúc bằng yêu cầu báo cáo:

```text
<Mô tả việc + ngữ cảnh + tiêu chí hoàn thành.>
Kết thúc câu trả lời bằng 1 báo cáo ngắn (≤10 dòng): đã làm gì, file nào, test gì.
Nếu không thể tiếp tục, bắt đầu dòng cuối bằng: BLOCKED: <lý do>.
```

Relay dựa vào `BLOCKED:` để báo `⛔ bị BLOCKED` thay vì `✅ hoàn thành`.

---

## 4. Cài đặt từng bước

### Bước 1 — Cài phần mềm

```sh
sudo apt-get update
sudo apt-get install -y nodejs git jq tmux      # Node >= 22.15 (nodesource/nvm nếu Ubuntu cũ)
sudo npm install -g free-pi-cli@latest          # cài global, không dùng npx mỗi task
```

### Bước 2 — Đăng nhập FreePi + consent

```sh
free-pi-cli --device-login        # GitHub device code (mở link trên máy khác, nhập code)
# HOẶC đăng nhập bằng Google/email:
free-pi-cli                       # in link https://freepi.ai/connect#t=... + confirmation code
                                  # mở link, đăng nhập Google, so khớp code, bấm "Connect this terminal"
```

Lần đầu FreePi hỏi consent (điều khoản + đào tạo dữ liệu) và Secret Shield (khuyên bật). Sau đó chạy trong tmux để chọn model (`/model`), xem hạn mức (`/usage`).

### Bước 3 — Cài scripts + extension

```sh
mkdir -p ~/.free-pi/agent/extensions ~/scripts ~/logs ~/work
cp scripts/bot/freepi-bridge.ts ~/.free-pi/agent/extensions/
cp scripts/bot/{bot-services.sh,bot-task.sh,bot-watchdog.sh,telegram-relay.mjs,telegram-services.sh} ~/scripts/
chmod +x ~/scripts/*.sh

# env dùng chung
mkdir -p ~/.config/freepi-bot
cat > ~/.config/freepi-bot/bot.env <<'ENV'
FREEPI_BOT_WORKDIR=/home/dev
WORKSPACES_ROOT=/home/dev
WATCHDOG_INTERVAL=30
ENV
chmod 600 ~/.config/freepi-bot/bot.env

# bật bot
~/scripts/bot-services.sh start
~/scripts/bot-services.sh status
```

Kỳ vọng `status`: tmux RUNNING, `ready.json` mới (< 30s), `heartbeat.json` cập nhật, RSS free-pi ~155–185 MB.

### Bước 4 — Test task + transcript + reset

```sh
cat > /tmp/task-test-1.prompt <<'PROMPT'
Chạy lệnh pwd và ls -la trong thư mục làm việc hiện tại, rồi trả lời ngắn gọn ≤10 dòng.
Kết thúc bằng 1 báo cáo ngắn. Nếu không thể tiếp tục, bắt đầu dòng cuối bằng: BLOCKED: <lý do>.
PROMPT
~/scripts/bot-task.sh task-test-1 /tmp/task-test-1.prompt 300 | jq '{status,text,usage,sessionId}'
ls -la ~/.freepi-bot/transcripts/
cat ~/.freepi-bot/state.json ~/.freepi-bot/ready.json
```

Chạy thêm `task-test-2` để xác nhận sessionId khác task 1, transcript riêng cho từng task, `state.json` về `ready` sau mỗi task.

### Bước 5 — Telegram bot

1. `@BotFather` → `/newbot` → lấy **token**; nhắn cho bot mới để lấy **chat id** (hoặc dùng `@userinfobot`).
2. Tạo env file:

```sh
cat > ~/.config/freepi-bot/telegram.env <<'ENV'
TELEGRAM_BOT_TOKEN=<token từ BotFather>
TELEGRAM_CHAT_ID=<chat id của bạn>
ENV
chmod 600 ~/.config/freepi-bot/telegram.env
```

3. Chạy relay:

```sh
~/scripts/telegram-services.sh start
~/scripts/telegram-services.sh status
```

**Bot → bạn (chỉ báo việc cần thiết):**
- `✅ Task <id> hoàn thành (<thời gian>) · context N%` + tóm tắt text cuối.
- `⛔ Task <id> bị BLOCKED` (text cuối có dòng `BLOCKED: …`); `⛔ status=aborted`; `⚠️ Task <id> bị từ chối`.
- `⏸ Agent đang chờ trả lời trên terminal …` (event `ui_prompt_start`).
- `⏳ Task <id> đã chạy N phút — có thể bị block`; `⚠️ bridge kẹt resetting`; `♻️ Watchdog đã restart FreePi`.

**Bạn → bot:**
- Gõ nội dung bất kỳ = tạo task mới `tg-<timestamp>`.
- `/start` hoặc `/keyboard` → ghim **bàn phím 2 nút**: `☰ Menu`, `📁 Workspace`.
  - `☰ Menu` → inline menu: Status · Tasks · Workspace · Log · Abort · Reset · Restart.
  - `📁 Workspace` (hoặc `/ws`) → chọn thư mục làm việc bằng nút (ghi vào `bot.env` rồi restart FreePi ~40–60s; từ chối nếu bot đang chạy task).
- `/status` (có workspace + session), `/tasks`, `/result <id>`, `/abort`, `/reset`, `/restart`, `/log [n]`, `/workspace <dir>`, `/help`.
- Danh sách workspace = root trong `WORKSPACES_ROOT` (mặc định `/home/dev`) và các thư mục con trực tiếp của nó; mặc định **không ẩn gì** — đổi root bằng `WORKSPACES_ROOT=/path` (hoặc nhiều root cách dấu phẩy), thêm tên cần ẩn bằng `WORKSPACES_EXCLUDE=a,b` nếu muốn.
- **Workspace đã chọn được nhớ** trong `bot.env` → mặc định cho mọi lần chạy sau (kể cả restart/boot).

### Bước 6 — Watchdog + tự khởi động khi mở Ubuntu

```sh
pm2 start ~/scripts/bot-watchdog.sh --name freepi-watchdog --interpreter bash -- loop
pm2 save
```

Watchdog kiểm tra: tmux `freepi` còn sống, `heartbeat.json` < 180s, `state.json` không kẹt `busy` > 60' / `resetting` > 5'. Khi cần: ghi event `watchdog_restart` (relay báo Telegram) rồi gọi `bot-services.sh restart`.

**Tự khởi động khi Ubuntu bật lên (mở Termux thủ công, không cần Termux:Boot):**
- Trong Termux (ngoài PRoot): chạy `termux-wake-lock` rồi `proot-distro login ubuntu`.
- Shell tương tác không qua SSH → block autostart trong `~/.bashrc` chạy `~/scripts/start-services.sh start`.
- `scripts/start-services.sh` (bản trong repo này) đã có sẵn 2 hook cuối hàm `start_services()`: `bot-services.sh start` + `telegram-services.sh start` (có kiểm tra file env). PM2 `resurrect` đưa `freepi-watchdog` lên lại.
- Nếu khởi động Ubuntu bằng lệnh không tương tác (`.bashrc` không chạy): gọi `~/scripts/start-services.sh start` là đủ.

### Bước 7 — Hardening & vận hành

- Xoay log (`bridge.log`, `telegram.log`, `~/logs/freepi.log`), dọn `transcripts/*.session.jsonl` cũ theo chính sách (giữ N ngày), theo dõi `df -h`.
- Backup `~/.freepi-bot/{outbox,transcripts,state.json}` + `~/.config/freepi-bot/`.
- Token rotation: Telegram `/revoke` ở @BotFather rồi cập nhật `telegram.env` + restart relay; FreePi `free-pi-cli logout` hoặc đăng nhập lại.
- Giới hạn: 1 task/lần, timeout 30', max retry/giờ; theo dõi RSS (`ps -o rss,cmd -C free-pi`), hết allowance FreePi thì backoff/báo Telegram.
- Chạy thử 24–48h với vài task thật → không OOM, không kẹt resetting, không rò token vào log.

---

## 5. Telegram — bảng nhanh

| Việc | Cách |
|---|---|
| Tạo task | gõ nội dung bất kỳ |
| Mở menu | nút `☰ Menu` hoặc `/menu` |
| Chọn workspace | nút `📁 Workspace` hoặc `/ws` |
| Xem trạng thái | `☰ Menu → Status` hoặc `/status` |
| Xem inbox/task gần đây | `☰ Menu → Tasks` hoặc `/tasks` |
| Lấy kết quả + transcript | `/result <id>` |
| Huỷ task đang chạy | `☰ Menu → Abort` hoặc `/abort` |
| Reset session | `/reset` |
| Restart FreePi | `/restart` |
| Log bridge | `☰ Menu → Log` hoặc `/log [n]` |
| Ghim lại bàn phím | `/keyboard` |

---

## 6. Xử lý sự cố (PRoot/Android)

| Hiện tượng | Nguyên nhân & xử lý |
|---|---|
| `bridge not ready` | FreePi chưa chạy / thiếu `freepi-bridge.ts` / kẹt resetting. `bot-services.sh status`, attach tmux xem, `restart` |
| Task kẹt `busy` | Agent treo. Gửi `{"cmd":"abort"}` vào `inbox/` hoặc `/abort`; không xong thì `bot-services.sh restart` |
| `state.json` kẹt `resetting` | `/bot-reset` không hoàn tất. `bot-services.sh restart` |
| Relay báo `fetch failed (ETIMEDOUT)` | PRoot DNS trả IPv6 trước nhưng IPv6 không ra ngoài → relay đã đặt `setDefaultResultOrder("ipv4first")` + retry 3 lần (nếu bản cũ: cập nhật `telegram-relay.mjs`) |
| 2 tiến trình FreePi tranh nhau | FreePi chỉ cho 1 session/account. `bot-services.sh stop/restart` đã có `pkill -x free-pi` để dọn tiến trình sót (tên tiến trình là `free-pi`, không phải `node`) |
| FreePi TUI hiện popup nội bộ (khảo sát, gợi ý Agent Drive) | Bridge chỉ ghi event `ui_prompt_start`, không chặn task; relay báo `⏸ …` |
| Hết allowance FreePi | Chờ kỳ mới hoặc mua credits (`/buy-credits`), worker cần backoff |
| Android kill Termux | Bật `termux-wake-lock`, Termux trong doze whitelist, mở lại Termux + `proot-distro login ubuntu` |
| `tmux: Warning: extended-keys is off` | Vô hại; có thể thêm `set -g extended-keys on` vào `~/.tmux.conf` |

---

## 7. Tích hợp FocusProject (tuỳ chọn)

1. Tạo **bot user** trong FocusProject: Settings → Other → **Bot Users** → Create bot (`bot-<repo>`) → Create token (owner là bot), hoặc dùng `veans init` của repo FocusProject.
2. Thêm bot vào project (quyền write), Kanban buckets `Todo / In Progress / In Review / Done / Scrapped`.
3. Env cho bot: `~/.config/freepi-bot/veans.env` (chmod 600): `VEANS_SERVER=…`, `VEANS_TOKEN=tk_…`, `VEANS_NO_KEYRING=1` (không có TTY, veans cần `VEANS_SERVER` để trust server).
4. **Adapter** (script riêng, không sửa bridge): poll `veans list --ready` → tạo prompt self-contained → `bot-task.sh` → `veans update <id> --status review --comment "…"`. Chống trùng bằng claim trước khi chạy; không tự push `main`; không tự đóng task `Done`.
5. Extension `veans-prime.ts` (trong `~/.free-pi/agent/extensions/`) chèn `veans prime` vào system prompt để agent biết workflow.

---

## 8. Checklist triển khai

- [ ] Node ≥ 22.15, tmux, jq, git; `free-pi-cli` cài global, đăng nhập + consent + model
- [ ] `freepi-bridge.ts` trong `~/.free-pi/agent/extensions/`; scripts trong `~/scripts/`
- [ ] `~/.config/freepi-bot/bot.env` (600) với `FREEPI_BOT_WORKDIR`; `bot-services.sh start` → `ready.json` mới, heartbeat cập nhật
- [ ] 2 task test liên tiếp → sessionId khác nhau, `transcripts/<id>.json` + `.session.jsonl`, `state` về `ready`
- [ ] `telegram.env` (600) + `telegram-services.sh start`; `/start` ghim bàn phím 2 nút `☰ Menu` / `📁 Workspace`
- [ ] Task từ Telegram → `✅`; task có `BLOCKED:` → `⛔`; `/status`, `/ws`, `/abort` hoạt động
- [ ] `pm2 start bot-watchdog.sh --name freepi-watchdog --interpreter bash -- loop` + `pm2 save`
- [ ] `start-services.sh` có hook bot + telegram; mở lại Ubuntu → bot + relay + watchdog tự lên
- [ ] (tuỳ chọn) Kết nối FocusProject: bot token + adapter + veans-prime

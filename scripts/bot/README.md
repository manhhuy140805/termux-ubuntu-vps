# FreePi bot worker (chạy trong Ubuntu PRoot / Termux)

> Quy trình triển khai đầy đủ (kiến trúc, cài đặt từng bước, Telegram menu/workspace, watchdog,
> xử lý sự cố PRoot/Android): [`docs/vi/bot-deploy-guide.md`](../../docs/vi/bot-deploy-guide.md)
> (English: [`docs/en/bot-deploy-guide.md`](../../docs/en/bot-deploy-guide.md)).

Bộ file này biến một phiên **FreePi CLI chạy lâu dài** thành một bot làm việc theo task:
mỗi task được đưa vào qua file, chạy trong **session mới**, lưu **transcript** đầy đủ,
rồi reset session cho task kế tiếp.

## Vì sao cần bridge

FreePi CLI (v0.6.43) **không có** `--print` / `--mode json` — nó luôn mở
`InteractiveMode` (TUI) và từ chối cờ lạ. Vì vậy bot chạy FreePi trong `tmux`
(cấp TTY) và điều khiển nó qua **extension API** thay vì scrape màn hình:

- `pi.sendUserMessage(prompt)` — bơm prompt vào session (luôn kích hoạt 1 lượt agent)
- `message_end` — gom text assistant + tool calls/results
- `agent_settled` — thời điểm Pi dừng hẳn → ghi kết quả
- `ctx.getContextUsage()` — `{tokens, contextWindow, percent}`
- `ctx.sessionManager.getSessionFile()` / `getSessionId()` — file session JSONL gốc
- command `/bot-reset` → `ctx.newSession()` — session mới **không cần restart tiến trình**

## File

| File | Vai trò |
|---|---|
| `freepi-bridge.ts` | Extension: poll inbox, chạy task, gom transcript, ghi outbox, auto reset, heartbeat, events |
| `bot-services.sh` | `start\|stop\|restart\|status` phiên FreePi trong tmux (`FREEPI_NO_AUTO_UPDATE=1`) |
| `bot-task.sh` | Gửi 1 task (id + file prompt) và chờ kết quả JSON |
| `telegram-relay.mjs` | Daemon Node (không npm deps): gửi báo cáo cần thiết + nhận lệnh qua Telegram |
| `telegram-services.sh` | `start\|stop\|restart\|status` cho telegram-relay (nohup + PID file) |
| `bot-watchdog.sh` | `one-shot` hoặc `loop`: tự restart FreePi khi tmux chết / heartbeat stale / busy-resetting kẹt; ghi event `watchdog_restart` |

## Spool (`FREEPI_BOT_DIR`, mặc định `~/.freepi-bot`)

```text
inbox/<name>.json     script → bridge   {"id":"task-42","prompt":"..."}
                                        {"cmd":"reset"} | {"cmd":"abort"}
processing/           file inbox đã được bridge nhận (rename atomic)
outbox/<id>.json      bridge → script   status, text, usage, sessionId, transcript paths
error/<id>.json       task không nhận được (JSON lỗi, thiếu field, gửi lỗi)
transcripts/<id>.json          transcript do bridge gom (text + tool call/result, cắt 4000 ký tự)
transcripts/<id>.session.jsonl bản copy NGUYÊN VẸN file session FreePi
ready.json            ghi mỗi lần session_start {sessionId, sessionFile, at, reason}
state.json            {phase: "ready" | "busy" | "resetting", id, at}
heartbeat.json        {at, phase, id} — rewrite mỗi ~15s khi extension còn sống
events.jsonl          sự kiện cho relay, vd. ui_prompt_start khi agent chờ terminal
bridge.log            JSONL: mọi sự kiện của bridge
```

Luồng 1 task:

1. `bot-task.sh <id> <prompt-file>` chờ `state.json` = `ready`, ghi `inbox/<id>.json`.
2. Bridge rename sang `processing/`, gọi `pi.sendUserMessage(prompt)`, đặt `phase=busy`.
3. Agent làm việc; bridge gom `message_end` vào transcript.
4. `agent_settled` → ghi `outbox/<id>.json` + `transcripts/<id>.*` → gửi command `/bot-reset`.
5. Command gọi `ctx.newSession()` → `session_start` (reason `new`) → `phase=ready`,
   `ready.json` mới. Session cũ vẫn nằm nguyên trên đĩa (transcript).
6. `bot-task.sh` đọc outbox, in JSON ra stdout, exit 0 (hoặc exit 1 nếu `aborted`/lỗi/timeout).

## Cài đặt trong Ubuntu PRoot

```sh
# 1. Node >= 22.15 + tmux + jq (trong PRoot)
sudo apt-get install -y tmux jq
# Node: nodesource hoặc nvm; kiểm tra `node -v`

# 2. FreePi CLI (cài global, không dùng npx mỗi task)
npm install -g free-pi-cli@latest

# 3. Đăng nhập (device code — hợp SSH/điện thoại) và chạy lần đầu trong tmux
free-pi-cli --device-login
tmux new -s freepi-setup && free-pi-cli --model <model-id>   # nhận consent / Secret Shield / chọn model
# Ctrl-b d để detach, hoặc tmux kill-session -t freepi-setup

# 4. Cài extension + scripts
mkdir -p ~/.free-pi/agent/extensions ~/scripts ~/logs
cp scripts/bot/freepi-bridge.ts ~/.free-pi/agent/extensions/
cp scripts/bot/bot-services.sh scripts/bot/bot-task.sh ~/scripts/
chmod +x ~/scripts/*.sh

# 5. Bật bot
FREEPI_BOT_WORKDIR=~/work/<repo> ~/scripts/bot-services.sh start
~/scripts/bot-services.sh status
```

Khởi động cùng máy: gọi `~/scripts/bot-services.sh start` trong script Termux:Boot
(sau `termux-wake-lock` và `proot-distro login ubuntu -- ...`).

## Dùng

```sh
cat > /tmp/task-1.prompt <<'PROMPT'
Trong repo này, sửa lỗi X trong file Y. Tiêu chí: test `go test ./...` pass.
Trả lời cuối cùng tóm tắt file đã sửa và lệnh test đã chạy.
PROMPT

~/scripts/bot-task.sh task-1 /tmp/task-1.prompt 1800 > /tmp/task-1.result.json
jq -r '.text' /tmp/task-1.result.json
```

- Task id nên theo timestamp: `task-$(date +%Y%m%d-%H%M%S)`.
- Prompt phải **self-contained** (mô tả + acceptance criteria + nơi làm việc); không dựa vào
  lịch sử task trước vì mỗi task là session mới.
- Transcript của từng task: `~/.freepi-bot/transcripts/<id>.json` (đọc nhanh) và
  `<id>.session.jsonl` (đầy đủ, mở lại được bằng pi/FreePi `--resume`/`--import`).

## Biến môi trường

| Biến | Mặc định | Ý nghĩa |
|---|---|---|
| `FREEPI_BOT_DIR` | `~/.freepi-bot` | thư mục spool |
| `FREEPI_BOT_AUTO_RESET` | `1` | `0` = không tự reset sau task (dùng cho debug) |
| `FREEPI_BOT_POLL_MS` | `1000` | chu kỳ poll inbox của bridge |
| `FREEPI_BOT_MAX_FIELD` | `4000` | cắt text/tool args trong transcript gom |
| `FREEPI_BOT_WORKDIR` | `$HOME` | cwd của phiên FreePi (nơi agent làm việc) |
| `FREEPI_BIN` | `free-pi-cli` | binary FreePi |
| `FREEPI_SESSION` | `freepi` | tên tmux session |
| `FREEPI_NO_AUTO_UPDATE` | set `1` bởi bot-services | không tự update giữa chừng |

## Giám sát / xử lý sự cố

```sh
tmux attach -t freepi            # xem TUI (Ctrl-b d để detach)
tail -f ~/.freepi-bot/bridge.log
cat ~/.freepi-bot/state.json ~/.freepi-bot/ready.json
~/scripts/bot-services.sh status # có READY? node RSS?
```

| Hiện tượng | Nguyên nhân & xử lý |
|---|---|
| `bridge not ready` | FreePi chưa chạy / extension chưa có trong `~/.free-pi/agent/extensions/` / đang chờ consent. Attach tmux xem, sửa rồi restart |
| Task kẹt `busy` mãi | Agent treo hoặc chờ duyệt điều gì đó. Ghi `{"cmd":"abort"}` vào `inbox/` hoặc `bot-services.sh restart` |
| Sau task `state.json` vẫn `resetting` | `/bot-reset` không chạy (`session_start` không tới). Restart tiến trình |
| Hết hạn mức FreePi | Log/TUI báo thiếu allowance → chờ kỳ mới hoặc credits; caller nên backoff, không retry dồn |
| Android kill Termux | Bot dừng; kiểm tra Termux:Boot + wake lock + tối ưu pin; `bot-services.sh start` lại |

Lưu ý: khi bridge đang chạy, **đừng gõ vào TUI** (prompt lạ sẽ lẫn vào task hiện tại).
Muốn chat tay thì `bot-services.sh stop` trước, xong `start` lại.

## Always-on + watchdog

- Env dùng chung `~/.config/freepi-bot/bot.env` (chmod 600): `FREEPI_BOT_WORKDIR`, `WATCHDOG_INTERVAL`,
  `WATCHDOG_HEARTBEAT_MAX`, `WATCHDOG_BUSY_MAX_MIN`, `WATCHDOG_RESET_MAX_MIN` — được `bot-services.sh`,
  `bot-watchdog.sh` tự source nếu có.
- Chạy watchdog dưới PM2 (đã có sẵn trong stack deploy):
  ```sh
  pm2 start ~/scripts/bot-watchdog.sh --name freepi-watchdog --interpreter bash -- loop
  pm2 save
  ```
- Watchdog kiểm tra: tmux session `freepi` còn sống, `heartbeat.json` < 180s, `state.json` không kẹt
  `busy` > 60' / `resetting` > 5'. Khi cần: ghi `watchdog_restart` vào `events.jsonl`
  (relay báo Telegram `♻️ Watchdog đã restart FreePi`) rồi gọi `bot-services.sh restart`.
- `bot-services.sh stop/restart` có `pkill -x free-pi` để dọn tiến trình sót lại sau `tmux kill-session`
  (trên PRoot, FreePi hiện tên tiến trình là `free-pi`, không phải `node`).
- Boot: thêm vào `~/scripts/start-services.sh` (được gọi từ `.bashrc`/Termux:Boot) 2 dòng start
  `bot-services.sh` + `telegram-services.sh` — hoặc để watchdog tự bật khi boot.

## Ghi chú PRoot/Android (đã gặp thật khi triển khai)

- **DNS IPv6**: PRoot trả IPv6 trước nhưng IPv6 không ra ngoài → Node `fetch` báo `fetch failed (ETIMEDOUT)`.
  `telegram-relay.mjs` gọi `setDefaultResultOrder("ipv4first")` và retry 3 lần.
- **FreePi TUI** hiện popup nội bộ (vd. khảo sát "How did you find Freepi?", gợi ý Agent Drive) —
  bridge ghi event `ui_prompt_start` nhưng không chặn task.
- **Một session mỗi tài khoản**: FreePi không cho 2 instance sống song song; `bot-services.sh stop/restart`
  dọn tiến trình cũ trước khi mở phiên mới.
- **Termux:Boot** (`com.termux.boot`) là app riêng, cần cài từ F-Droid thì `~/.termux/boot/*.sh` mới chạy;
  ngoài ra cần `termux-wake-lock` và Termux nằm trong doze whitelist.

## Telegram (báo cáo + ra lệnh)

`telegram-relay.mjs` là bot Telegram riêng của bạn, chạy độc lập với FreePi:

- **Bridge → Telegram** (chỉ báo việc cần thiết):
  - `✅ Task <id> hoàn thành (<thời gian>) · context N%` + tóm tắt text cuối
  - `⛔ Task <id> bị BLOCKED` khi text cuối của agent có dòng bắt đầu bằng `BLOCKED: …`
  - `⛔ Task <id> kết thúc với status=aborted/…` (bị abort) hoặc `⚠️ Task <id> bị từ chối` (inbox lỗi)
  - `⏸ Agent đang chờ trả lời trên terminal …` (event `ui_prompt_start`)
  - `⏳ Task <id> đã chạy N phút — có thể bị block` (quá `TELEGRAM_STUCK_MINUTES`), `⚠️ bridge kẹt resetting`
- **Telegram → Bot**:
  - gõ nội dung bất kỳ → tạo task mới (`tg-<YYYYMMDD-HHMMSS>`), bot chạy khi rảnh
  - `/start` hoặc `/keyboard` → ghim **bàn phím 2 nút** cố định dưới chat: `☰ Menu`, `📁 Workspace`
    — bấm là chạy, không cần gõ lệnh (các lệnh khác nằm trong inline menu của `☰ Menu`)
  - `/menu` (hoặc `/start`) → **menu nút bấm** inline keyboard: Status · Tasks · Workspace · Log · Abort · Reset · Restart
  - Bot tự gọi `setMyCommands` khi khởi động để các lệnh hiện trong gợi ý `/` của Telegram
  - `/ws` (hoặc `/workspace [thư mục]`) → **chọn thư mục làm việc** bằng nút bấm; đổi thư mục sẽ
    ghi `FREEPI_BOT_WORKDIR` vào `bot.env` rồi `bot-services.sh restart` (từ chối nếu bot đang chạy task)
  - `/status` `/tasks` `/result <id>` `/abort` `/reset` `/restart` `/log [n]` `/help`

  Danh sách workspace lấy từ root trong `WORKSPACES_ROOT` (mặc định `/home/dev`, nhiều root cách dấu phẩy;
  fallback `~/work` + `~/projects` nếu `/home/dev` chưa có) — picker liệt kê root và các thư mục con trực tiếp
  của nó; mặc định **không ẩn gì** — thêm tên cần ẩn vào env `WORKSPACES_EXCLUDE=a,b` nếu muốn (vd. khi root là
  `~/projects` chứa thư mục app + DB production).

Khuyến nghị khi viết prompt task (để báo cáo gọn):

```text
<Mô tả việc + tiêu chí hoàn thành.>
Kết thúc câu trả lời bằng 1 báo cáo ngắn (≤10 dòng): đã làm gì, file nào, test gì.
Nếu không thể tiếp tục, bắt đầu dòng cuối bằng: BLOCKED: <lý do>.
```

### Tạo bot Telegram

1. Nhắn `@BotFather` → `/newbot` → lấy **token**.
2. Nhắn bất kỳ cho bot vừa tạo → relay sẽ trả lời `Chat id của bạn: <id>` (khi chưa cấu hình chat id).
3. Tạo env file (chmod 600):

```sh
mkdir -p ~/.config/freepi-bot
cat > ~/.config/freepi-bot/telegram.env <<'ENV'
TELEGRAM_BOT_TOKEN=<token từ BotFather>
TELEGRAM_CHAT_ID=<chat id của bạn>
# tuỳ chọn:
# FREEPI_BOT_DIR=/home/deploy/.freepi-bot
# FREEPI_BOT_SERVICES=/home/deploy/scripts/bot-services.sh
# TELEGRAM_STUCK_MINUTES=30
ENV
chmod 600 ~/.config/freepi-bot/telegram.env
```

4. Cài script + chạy:

```sh
cp scripts/bot/telegram-relay.mjs scripts/bot/telegram-services.sh ~/scripts/
chmod +x ~/scripts/telegram-services.sh
~/scripts/telegram-services.sh start
~/scripts/telegram-services.sh status
```

Chỉ các chat id trong `TELEGRAM_CHAT_ID` mới ra lệnh được; chat lạ chỉ nhận lại chat id của họ,
không thực thi gì. Token chỉ nằm trong env file 600, không ghi ra log.

### `/remote` của FreePi (bổ sung)

FreePi có sẵn lệnh `/remote` (Telegram) nối tài khoản với bot Freepi: tin nhắn gửi bot Freepi
vào thẳng session đang chạy, và FreePi hỏi duyệt lệnh ngay trên Telegram. Dùng khi TUI mở câu
hỏi chặn (relay chỉ báo `⏸ …` chứ không trả lời hộ được). Đừng dùng cùng lúc khi bridge đang
chạy task vì prompt tay sẽ chen vào context của task đó.

Phần đã kiểm chứng trên máy dev: state machine của `freepi-bridge.ts` (test bằng `pi` giả:
session_start → nhận task → message_end → agent_settled → outbox + transcript + reset →
session_start mới; JSON lỗi, thiếu field, `cmd: abort/reset`, task `aborted`),
`bot-task.sh` chạy end-to-end với bridge giả, `bash -n` cho cả hai script.
Chưa chạy trên PRoot/FreePi thật.

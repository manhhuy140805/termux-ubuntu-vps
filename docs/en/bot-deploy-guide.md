# Deploy & Set Up a FreePi AI Bot Worker on the Android VPS

[**[🇻🇳 Đọc bản Tiếng Việt](../vi/bot-deploy-guide.md)** • **[🏠 Home](../../README.md)**]

This guide deploys an **AI bot worker** inside **Ubuntu PRoot (Termux on Android)** — turning your Android VPS into a bot that receives tasks, works inside a project directory, keeps full transcripts, resets the agent session after every task, and reports to / takes commands from **Telegram**.

Scripts live in [`scripts/bot/`](../../scripts/bot/README.md).

---

## 1. How it works

### 1.1. Architecture

```text
┌─────────────────────────── Ubuntu PRoot (Android) ──────────────────────────┐
│  tmux "freepi"  ──  free-pi-cli (TUI, long-lived, FREEPI_NO_AUTO_UPDATE=1)  │
│                       └─ extension freepi-bridge.ts                         │
│                            ├─ polls ~/.freepi-bot/inbox/*.json every 1s     │
│                            ├─ pi.sendUserMessage(prompt)  → one agent turn  │
│                            ├─ collects message_end → transcript             │
│                            ├─ agent_settled → outbox + copies transcript    │
│                            └─ /bot-reset → ctx.newSession() (fresh session) │
│                                                                             │
│  bot-services.sh     start/stop/restart/status tmux "freepi"               │
│  bot-task.sh         send a task (id + prompt file) and wait for outbox    │
│  telegram-relay.mjs  sends ✅/⛔ reports to Telegram, takes commands/menus │
│  bot-watchdog.sh     restarts when tmux dies / heartbeat stale / stuck     │
└─────────────────────────────────────────────────────────────────────────────┘
        │ HTTPS (model via FreePi)           │ HTTPS Telegram Bot API
        ▼                                    ▼
   api.freepi.ai                        api.telegram.org
```

### 1.2. Why tmux + an extension

`free-pi-cli` (v0.6.43) has **no** `--print` / `--mode json`: unknown flags are rejected and it always starts `InteractiveMode` (TUI), so it needs a TTY — `tmux` provides it inside PRoot. Control is done through the pi/FreePi extension API (no screen scraping):

- `pi.sendUserMessage(text)` — inject a prompt, always triggers an agent turn.
- Events: `message_end`, `agent_end`, `agent_settled` (Pi fully stopped), `session_start` (`reason: startup|new|reload|resume|fork`), `session_compact`, `ui_prompt_start`.
- `ctx.getContextUsage()` → `{tokens, contextWindow, percent}`.
- `ctx.sessionManager.getSessionFile()` / `getSessionId()`.
- `/bot-reset` command (registered by the bridge) calls `ctx.newSession()` — a fresh session **without restarting the process**.
- Extensions load from `~/.free-pi/agent/extensions/` (FreePi passes `PI_CODING_AGENT_DIR` to pi).

### 1.3. Lifecycle of one task

1. Write `inbox/<name>.json` with `{"id":"task-42","prompt":"..."}` (via `bot-task.sh`, Telegram, or an adapter).
2. Bridge renames it to `processing/`, calls `pi.sendUserMessage(prompt)`, sets `state.json = busy`.
3. Agent works; the bridge collects `message_end` events (assistant text, tool calls/results).
4. `agent_settled` → writes `outbox/<id>.json` (status, final text, usage, sessionId/file, transcript paths) + `transcripts/<id>.json` + `transcripts/<id>.session.jsonl` (the raw FreePi session file, resumable with `--resume`).
5. Bridge sends `/bot-reset` → fresh session → new `ready.json`, `state.json = ready`. Old sessions stay on disk (**full transcripts kept, context clean for the next task**).

---

## 2. Requirements & preparation

| Resource | Requirement |
|---|---|
| OS | Ubuntu PRoot in Termux (or plain Linux) |
| RAM | Phone total ≥ 3–4 GB recommended. FreePi Node ~155–185 MB RSS while running, relay ~40 MB |
| Disk | ≥ 500 MB free for Node + FreePi + repo + transcripts |
| Software | Node ≥ 22.15, `tmux`, `jq`, `git`, `curl` |
| Android | `termux-wake-lock`, battery optimisation disabled for Termux (doze whitelist) |
| PRoot | No systemd/`swapon`/`ss` → use `nohup` + tmux + PM2 + bash `/dev/tcp` |

### Directory layout on the device

```text
~/scripts/
  bot-services.sh      # start/stop/restart/status the FreePi tmux session
  bot-task.sh          # send a task + wait for result (CLI)
  bot-watchdog.sh      # one-shot | loop: self-heal restarts
  telegram-relay.mjs   # pure Node daemon (no npm deps) for Telegram
  telegram-services.sh # start/stop/restart/status the relay
~/.free-pi/agent/extensions/
  freepi-bridge.ts     # extension that drives FreePi
~/.freepi-bot/         # spool (see §3)
~/.config/freepi-bot/
  bot.env              # chmod 600: FREEPI_BOT_WORKDIR, WATCHDOG_*
  telegram.env         # chmod 600: TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID
~/logs/                # freepi.log, telegram.log, bot-boot.log
```

### Security

- Tokens live only in **chmod 600** env files or `~/.free-pi/agent/credentials.json`; never committed, never logged.
- The Telegram relay only executes commands for chat ids listed in `TELEGRAM_CHAT_ID`; unknown chats only get their own chat id back.
- pi/FreePi **does not ask approval for each tool call** → point the bot at a dedicated directory only; keep production credentials out of it.
- While the bridge is running a task, **don't type into the TUI** (a manual prompt would mix into the task context). For manual chat, `bot-services.sh stop` first.

---

## 3. Reference

### 3.1. Commands

```sh
# FreePi session in tmux
FREEPI_BOT_WORKDIR=~/work/<repo> ~/scripts/bot-services.sh start|stop|restart|status

# Send one task (exit 0 = completed JSON outbox; 1 = aborted/error/timeout; 4 = bridge not ready)
~/scripts/bot-task.sh <task-id> <prompt-file|-> [timeout-seconds]

# Telegram relay
~/scripts/telegram-services.sh start|stop|restart|status

# Watchdog
~/scripts/bot-watchdog.sh            # one-shot
~/scripts/bot-watchdog.sh loop       # continuous (run under PM2)
```

### 3.2. Spool (`FREEPI_BOT_DIR`, default `~/.freepi-bot`)

```text
inbox/<name>.json            script → bridge   {"id":"task-42","prompt":"..."}
                                              {"cmd":"reset"} | {"cmd":"abort"}
processing/                  claimed inbox files (atomic rename)
outbox/<id>.json             {id,status,text,usage,sessionId,sessionFile,transcript,nativeTranscript,startedAt,finishedAt}
error/<id>.json              task rejected (bad JSON, missing fields, send error)
transcripts/<id>.json        bridge-collected transcript (text + tool calls/results, fields truncated at 4000 chars)
transcripts/<id>.session.jsonl  raw FreePi session file copy
ready.json                   on every session_start: {sessionId, sessionFile, at, reason}
state.json                   {phase:"ready"|"busy"|"resetting", id, at}
heartbeat.json               {at, phase, id} — rewritten every ~15s while the extension lives
events.jsonl                 relay events (ui_prompt_start, watchdog_restart)
bridge.log                   JSONL of every bridge event
telegram-state.json          relay offset + what has been reported
telegram.log                 relay log
```

### 3.3. Main environment variables

| Variable | Default | Meaning |
|---|---|---|
| `FREEPI_BOT_DIR` | `~/.freepi-bot` | spool directory |
| `FREEPI_BOT_WORKDIR` | `/home/dev` | FreePi session cwd (stored in `bot.env`, changeable from Telegram) |
| `FREEPI_BOT_AUTO_RESET` | `1` | `0` = don't reset after a task (debug) |
| `FREEPI_BOT_POLL_MS` | `1000` | inbox poll interval |
| `FREEPI_BOT_MAX_FIELD` | `4000` | truncation limit in the collected transcript |
| `FREEPI_BOT_HEARTBEAT_MS` | `15000` | heartbeat interval |
| `FREEPI_SESSION` | `freepi` | tmux session name |
| `FREEPI_BIN` | `free-pi-cli` | FreePi binary |
| `WATCHDOG_INTERVAL` | `60` | watchdog loop interval (seconds) |
| `WATCHDOG_HEARTBEAT_MAX` | `180` | max heartbeat age (seconds) |
| `WATCHDOG_BUSY_MAX_MIN` | `60` | max minutes stuck in `busy` |
| `WATCHDOG_RESET_MAX_MIN` | `5` | max minutes stuck in `resetting` |
| `TELEGRAM_BOT_TOKEN` | — | @BotFather token (required for the relay) |
| `TELEGRAM_CHAT_ID` | — | allowed chat ids (comma-separated) |
| `TELEGRAM_STUCK_MINUTES` | `30` | "possibly blocked" alert threshold |
| `TELEGRAM_RESET_STUCK_MINUTES` | `5` | stuck-resetting alert threshold |
| `WORKSPACES_ROOT` | `/home/dev` | root folder(s) the workspace picker browses (comma-separated; falls back to `~/work`+`~/projects` if `/home/dev` is absent) |
| `WORKSPACES_EXCLUDE` | `focus-project` | folder names hidden from the workspace picker |

### 3.4. Prompt convention

Every prompt must be **self-contained** and end with a report request:

```text
<What to do + context + acceptance criteria.>
End your reply with a short report (≤10 lines): what you did, which files, which tests.
If you cannot continue, start your last line with: BLOCKED: <reason>.
```

The relay uses `BLOCKED:` to report `⛔ BLOCKED` instead of `✅ completed`.

---

## 4. Step-by-step setup

### Step 1 — Install software

```sh
sudo apt-get update
sudo apt-get install -y nodejs git jq tmux      # Node >= 22.15 (nodesource/nvm if needed)
sudo npm install -g free-pi-cli@latest          # install globally; avoid npx per task
```

### Step 2 — Sign in to FreePi + consent

```sh
free-pi-cli --device-login        # GitHub device code (open the link on another device, enter code)
# OR sign in with Google/email:
free-pi-cli                       # prints https://freepi.ai/connect#t=... + a confirmation code
                                  # open the link, sign in with Google, check the code, click "Connect this terminal"
```

First run asks for consent (terms + training on data) and Secret Shield (recommended). Then run inside tmux to pick a model (`/model`) and check the allowance (`/usage`).

### Step 3 — Install scripts + extension

```sh
mkdir -p ~/.free-pi/agent/extensions ~/scripts ~/logs ~/work
cp scripts/bot/freepi-bridge.ts ~/.free-pi/agent/extensions/
cp scripts/bot/{bot-services.sh,bot-task.sh,bot-watchdog.sh,telegram-relay.mjs,telegram-services.sh} ~/scripts/
chmod +x ~/scripts/*.sh

# shared env
mkdir -p ~/.config/freepi-bot
cat > ~/.config/freepi-bot/bot.env <<'ENV'
FREEPI_BOT_WORKDIR=/home/dev
WORKSPACES_ROOT=/home/dev
WATCHDOG_INTERVAL=30
ENV
chmod 600 ~/.config/freepi-bot/bot.env

# start the bot
~/scripts/bot-services.sh start
~/scripts/bot-services.sh status
```

Expected `status`: tmux RUNNING, fresh `ready.json` (< 30s), heartbeat updating, free-pi RSS ~155–185 MB.

### Step 4 — Test a task + transcript + reset

```sh
cat > /tmp/task-test-1.prompt <<'PROMPT'
Run pwd and ls -la in the current working directory, then answer briefly (≤10 lines).
End with a short report. If you cannot continue, start your last line with: BLOCKED: <reason>.
PROMPT
~/scripts/bot-task.sh task-test-1 /tmp/task-test-1.prompt 300 | jq '{status,text,usage,sessionId}'
ls -la ~/.freepi-bot/transcripts/
cat ~/.freepi-bot/state.json ~/.freepi-bot/ready.json
```

Run a `task-test-2` too: its sessionId must differ, each task gets its own transcripts, and `state.json` returns to `ready`.

### Step 5 — Telegram bot

1. `@BotFather` → `/newbot` → get the **token**; message the new bot to learn your **chat id** (or use `@userinfobot`).
2. Create the env file:

```sh
cat > ~/.config/freepi-bot/telegram.env <<'ENV'
TELEGRAM_BOT_TOKEN=<token from BotFather>
TELEGRAM_CHAT_ID=<your chat id>
ENV
chmod 600 ~/.config/freepi-bot/telegram.env
```

3. Start the relay:

```sh
~/scripts/telegram-services.sh start
~/scripts/telegram-services.sh status
```

**Bot → you (only what matters):**
- `✅ Task <id> completed (<duration>) · context N%` + final text summary.
- `⛔ Task <id> BLOCKED` (final text contains a `BLOCKED:` line); `⛔ status=aborted`; `⚠️ Task <id> rejected`.
- `⏸ Agent is waiting for terminal input …` (`ui_prompt_start` event).
- `⏳ Task <id> has run N minutes — possibly blocked`; `⚠️ bridge stuck in resetting`; `♻️ Watchdog restarted FreePi`.

**You → bot:**
- Any plain text = a new task `tg-<timestamp>`.
- `/start` or `/keyboard` → pins a **2-button reply keyboard**: `☰ Menu`, `📁 Workspace`.
  - `☰ Menu` → inline menu: Status · Tasks · Workspace · Log · Abort · Reset · Restart.
  - `📁 Workspace` (or `/ws`) → pick a working directory with buttons (writes `bot.env`, restarts FreePi ~40–60s; refused while a task is running).
- `/status` (includes workspace + session), `/tasks`, `/result <id>`, `/abort`, `/reset`, `/restart`, `/log [n]`, `/workspace <dir>`, `/help`.
- Workspace list = root(s) in `WORKSPACES_ROOT` (default `/home/dev`) plus their direct subdirectories; `focus-project` (production app + DB) is hidden by default — change roots with `WORKSPACES_ROOT=/path` (comma-separated for several), hidden names with `WORKSPACES_EXCLUDE`.
- **The chosen workspace is remembered** in `bot.env` → default for every later run (including restarts/boot).

### Step 6 — Watchdog + autostart when Ubuntu starts

```sh
pm2 start ~/scripts/bot-watchdog.sh --name freepi-watchdog --interpreter bash -- loop
pm2 save
```

Watchdog checks: tmux `freepi` alive, `heartbeat.json` < 180s old, `state.json` not stuck in `busy` > 60' / `resetting` > 5'. When needed: logs a `watchdog_restart` event (relay reports to Telegram) and calls `bot-services.sh restart`.

**Autostart when Ubuntu starts (manual Termux start, no Termux:Boot needed):**
- In Termux (outside PRoot): run `termux-wake-lock`, then `proot-distro login ubuntu`.
- Interactive non-SSH shell → the `.bashrc` autostart block runs `~/scripts/start-services.sh start`.
- `scripts/start-services.sh` in this repo already has two hooks at the end of `start_services()`: `bot-services.sh start` + `telegram-services.sh start` (guarded by file existence). PM2 `resurrect` brings `freepi-watchdog` back.
- If you launch Ubuntu non-interactively (`.bashrc` won't run): just call `~/scripts/start-services.sh start`.

### Step 7 — Hardening & operations

- Rotate logs (`bridge.log`, `telegram.log`, `~/logs/freepi.log`), prune old `transcripts/*.session.jsonl`, watch `df -h`.
- Back up `~/.freepi-bot/{outbox,transcripts,state.json}` + `~/.config/freepi-bot/`.
- Token rotation: Telegram `/revoke` in @BotFather then update `telegram.env` + restart relay; FreePi `free-pi-cli logout` or sign in again.
- Limits: one task at a time, 30' timeout, retry/hour cap; watch RSS (`ps -o rss,cmd -C free-pi`); on exhausted FreePi allowance back off and report to Telegram.
- Run 24–48h with a few real tasks → no OOM, no stuck resetting, no tokens leaked into logs.

---

## 5. Telegram quick table

| Action | How |
|---|---|
| Create a task | type any text |
| Open menu | `☰ Menu` button or `/menu` |
| Pick workspace | `📁 Workspace` button or `/ws` |
| Status | `☰ Menu → Status` or `/status` |
| Inbox + recent tasks | `☰ Menu → Tasks` or `/tasks` |
| Result + transcript path | `/result <id>` |
| Abort running task | `☰ Menu → Abort` or `/abort` |
| Reset session | `/reset` |
| Restart FreePi | `/restart` |
| Bridge log | `☰ Menu → Log` or `/log [n]` |
| Re-pin the keyboard | `/keyboard` |

---

## 6. Troubleshooting (PRoot/Android)

| Symptom | Cause & fix |
|---|---|
| `bridge not ready` | FreePi not running / `freepi-bridge.ts` missing / stuck resetting. `bot-services.sh status`, attach tmux, `restart` |
| Task stuck `busy` | Agent hung. Write `{"cmd":"abort"}` into `inbox/` or send `/abort`; otherwise `bot-services.sh restart` |
| `state.json` stuck `resetting` | `/bot-reset` did not finish. `bot-services.sh restart` |
| Relay logs `fetch failed (ETIMEDOUT)` | PRoot DNS returns IPv6 first while IPv6 is unreachable → `telegram-relay.mjs` sets `setDefaultResultOrder("ipv4first")` + 3 retries (update the script on old installs) |
| Two FreePi processes fighting | FreePi allows one session per account. `bot-services.sh stop/restart` runs `pkill -x free-pi` to clear leftovers (the process name is `free-pi`, not `node`) |
| Internal FreePi TUI popups (survey, Agent Drive nudge) | Bridge only logs `ui_prompt_start`, tasks are not blocked; relay reports `⏸ …` |
| FreePi allowance exhausted | Wait for the daily reset or buy credits (`/buy-credits`); worker should back off |
| Android killed Termux | Enable `termux-wake-lock`, whitelist Termux from doze, reopen Termux + `proot-distro login ubuntu` |
| `tmux: Warning: extended-keys is off` | Harmless; optionally add `set -g extended-keys on` to `~/.tmux.conf` |

---

## 7. FocusProject integration (optional)

1. Create a **bot user** in FocusProject: Settings → Other → **Bot Users** → Create bot (`bot-<repo>`) → Create token (owned by the bot), or use `veans init` from the FocusProject repo.
2. Share the project with the bot (write access) and create Kanban buckets `Todo / In Progress / In Review / Done / Scrapped`.
3. Bot env: `~/.config/freepi-bot/veans.env` (chmod 600): `VEANS_SERVER=…`, `VEANS_TOKEN=tk_…`, `VEANS_NO_KEYRING=1` (no TTY → veans requires `VEANS_SERVER` to trust the server).
4. **Adapter** (separate script, bridge untouched): poll `veans list --ready` → build a self-contained prompt → `bot-task.sh` → `veans update <id> --status review --comment "…"`. Claim before running to avoid duplicates; never push to `main`; never close tasks as `Done` automatically.
5. `veans-prime.ts` extension (in `~/.free-pi/agent/extensions/`) injects `veans prime` into the system prompt so the agent knows the workflow.

---

## 8. Deployment checklist

- [ ] Node ≥ 22.15, tmux, jq, git; `free-pi-cli` installed globally, signed in + consent + model chosen
- [ ] `freepi-bridge.ts` in `~/.free-pi/agent/extensions/`; scripts in `~/scripts/`
- [ ] `~/.config/freepi-bot/bot.env` (600) with `FREEPI_BOT_WORKDIR`; `bot-services.sh start` → fresh `ready.json`, heartbeat updates
- [ ] Two consecutive test tasks → different sessionIds, `transcripts/<id>.json` + `.session.jsonl`, `state` back to `ready`
- [ ] `telegram.env` (600) + `telegram-services.sh start`; `/start` pins the 2-button keyboard (`☰ Menu` / `📁 Workspace`)
- [ ] Task from Telegram → `✅`; task with `BLOCKED:` → `⛔`; `/status`, `/ws`, `/abort` work
- [ ] `pm2 start bot-watchdog.sh --name freepi-watchdog --interpreter bash -- loop` + `pm2 save`
- [ ] `start-services.sh` has the bot + telegram hooks; reopening Ubuntu brings bot + relay + watchdog up
- [ ] (optional) FocusProject integration: bot token + adapter + veans-prime

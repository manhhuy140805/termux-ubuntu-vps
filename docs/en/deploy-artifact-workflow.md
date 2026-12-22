# Artifact-based CI Deploy + Deploy from the Dev Machine (FocusProject workflow)

[**[🇻🇳 Đọc bản Tiếng Việt](../vi/deploy-artifact-workflow.md)** • **[🏠 Home](../../README.md)**]

This is the newer deploy workflow proven on **FocusProject** (Vikunja: Go API + Vue 3 frontend, one arm64 binary with the frontend embedded, SQLite, Cloudflare Tunnel), parameterised so other apps on the same Android VPS can reuse it.

Unlike the older pipeline in [cicd-github-actions.md](cicd-github-actions.md) (CI SSHes into the phone → `git pull` → `npm install` → migrate → pm2 restart), this workflow **builds everything on the cloud runner**. The phone only downloads a ~20 MB artifact from a GitHub Release, **backs up the DB**, swaps the binary and restarts — fast, light on RAM, no Go/Node toolchain needed on the phone.

---

## 1. Architecture

```text
   [ Dev: git push main ]
             │
             ▼
 ┌──────────────────────── GitHub Actions (cloud, free) ────────────────────────┐
 │  1. checkout                                                                │
 │  2. build frontend (pnpm build → frontend/dist, go:embed into the binary)   │
 │  3. cross-compile arm64 (CGO_ENABLED=1 GOARCH=arm64 CC=aarch64-linux-gnu-gcc│
 │     — required by mattn/go-sqlite3)                                         │
 │  4. tar -czf vikunja-arm64.tar.gz                                           │
 │  5. publish rolling GitHub Release "deploy-latest" (artifact ~20 MB)        │
 │  6. (optional) deploy job over Tailscale SSH with retries                   │
 └─────────────────────────────────────────────────────────────────────────────┘
             │ (1) release deploy-latest
             ▼
 ┌──────────────── Android VPS (Ubuntu PRoot, Tailscale :2222) ────────────────┐
 │  Dev machine runs: scripts/deploy/deploy-from-dev.sh                        │
 │         │ ssh                                                               │
 │         ▼                                                                   │
 │  Phone: ~/scripts/deploy.sh --pull deploy-latest                            │
 │    1. curl the artifact from the GitHub Release                             │
 │    2. back up old binary + vikunja.db (keep 5)                              │
 │    3. stop the app via PM2 (only this app)                                  │
 │    4. tar -xzf into APP_DIR, chmod +x                                       │
 │    5. pm2 restart + health check /api/v2/info (~seconds of downtime)        │
 └─────────────────────────────────────────────────────────────────────────────┘
             │ localhost:3456
             ▼
      Cloudflare Tunnel → https://app.myserverdemo.net
```

---

## 2. Why this workflow

| | Old pipeline (`git pull` on the phone) | Artifact workflow (FocusProject) |
|---|---|---|
| Build | On the phone → RAM/CPU heavy, OOM-prone | On the cloud runner; phone downloads ~20 MB |
| Toolchain on phone | Node + npm/pnpm + devDeps | Just the binary + `tar`, `curl`, `pm2` |
| Deploy time | 1–3 minutes (re-installing deps) | ~5–15 seconds (artifact + restart) |
| Rollback | Hard (git revert + rebuild) | Binary + DB backups available (5 kept) |
| Network reliability | Depends on cloud runner → phone over Tailscale relay | Deploy FROM THE DEV MACHINE (direct SSH/Tailscale or USB) |

> [!TIP]
> For an app living on the phone, prefer **deploying from the dev machine** (`deploy-from-dev.sh`): cloud runner → phone via Tailscale relay frequently times out when the phone is on 4G (`dial tcp i/o timeout`). The workflow's `deploy` job is gated behind the repo variable `ENABLE_CI_DEPLOY=true` and retries.

---

## 3. Bundled files

| File | Role |
|---|---|
| [`scripts/deploy/deploy.sh`](../../scripts/deploy/deploy.sh) | Server-side (inside PRoot): pull/receive artifact, backup, stop, unpack, start, health check |
| [`scripts/deploy/deploy-from-dev.sh`](../../scripts/deploy/deploy-from-dev.sh) | Dev machine: one SSH command → `deploy.sh --pull <tag>` → prints status |
| [`scripts/deploy/app-services.sh`](../../scripts/deploy/app-services.sh) | Manage this app only (`start|stop|restart|status`, nohup fallback without PM2) |
| [`.github/workflows/deploy-artifact.yml.example`](../../.github/workflows/deploy-artifact.yml.example) | Example workflow: build arm64 → publish release `deploy-latest` (+ optional deploy job) |

---

## 4. `deploy.sh` environment variables

Defaults match the FocusProject setup; override via env for other apps:

| Variable | Default | Meaning |
|---|---|---|
| `APP_NAME` | `focus-project` | PM2 process name + display name |
| `APP_DIR` | `~/projects/focus-project` | App directory (binary, config, DB) |
| `BIN_NAME` | `vikunja` | Binary name inside the artifact |
| `APP_PORT` | `3456` | App listening port |
| `HEALTH_PATH` | `/api/v2/info` | Health check endpoint (HTTP 200) |
| `DB_FILE` | `$APP_DIR/vikunja.db` | SQLite file to back up (empty if none) |
| `GITHUB_REPO` | `manhhuy140805/FocusProject` | Repo hosting the release artifact |
| `ARTIFACT_NAME` | `vikunja-arm64.tar.gz` | Artifact file name in the release |
| `KEEP_BACKUPS` | `5` | Number of binary backups kept |
| `SERVICES_SCRIPT` | `~/scripts/app-services.sh` | Fallback when PM2 is absent |

`deploy-from-dev.sh`: `VPS_HOST` (default `100.94.18.108` — phone Tailscale IP), `VPS_PORT` (`2222`), `VPS_USER` (`deploy`), `VPS_KEY` (`~/.ssh/focusproject-deploy-ci`), `APP_NAME`; legacy `FOCUS_VPS_*` names still accepted.

---

## 5. One-time phone preparation

```sh
# Inside Ubuntu PRoot (user deploy)
mkdir -p ~/scripts ~/logs ~/projects/focus-project ~/incoming ~/backups

# Copy the deploy scripts (from this repo or the FocusProject repo)
cp scripts/deploy/{deploy.sh,deploy-from-dev.sh,app-services.sh} ~/scripts/   # deploy-from-dev.sh stays on the dev machine
chmod +x ~/scripts/*.sh

# App config (Vikunja example) — never commit
cat > ~/projects/focus-project/config.yml <<'YAML'
service:
  publicurl: "https://app.myserverdemo.net"
  JWTSecret: "<openssl rand -base64 32>"
  port: 3456
database:
  type: sqlite
  path: "/home/deploy/projects/focus-project/vikunja.db"
mailer:
  enabled: false
YAML
```

PM2 (already part of this repo) manages the app: `pm2 start ~/projects/focus-project/vikunja --name focus-project --cwd ~/projects/focus-project --time`, or let `deploy.sh` create it on first deploy.

---

## 6. CI build + publish release

Copy `.github/workflows/deploy-artifact.yml.example` → `.github/workflows/deploy.yml` in the app repo and adapt it:

1. **Checkout** → set up Go (if Go) + Node/pnpm (frontend build).
2. **Build frontend** (`pnpm build`) → dist is `go:embed`ded into the binary (build the frontend **before** `go build`, otherwise the UI renders blank).
3. **Cross-compile arm64**: `CGO_ENABLED=1 GOOS=linux GOARCH=arm64 CC=aarch64-linux-gnu-gcc go build -trimpath -ldflags "-s -w" -o vikunja .` (CGO is required by `mattn/go-sqlite3`).
4. **Package**: `tar -czf vikunja-arm64.tar.gz vikunja`.
5. **Publish a rolling release** `deploy-latest` (delete the old one, create it with `--target $GITHUB_SHA`) — the phone always pulls that tag.
6. **Optional deploy job**: runs only when repo variable `ENABLE_CI_DEPLOY=true`; uses Tailscale + SSH + `nick-fields/retry` (3 attempts, 60s apart) calling `bash ~/scripts/deploy.sh --pull deploy-latest`.

Public repos need no token on the phone; for private repos set `GITHUB_TOKEN` in the phone env for `deploy.sh`.

**Other stacks:** Node/NestJS → build on CI, package `dist` (+ production `node_modules`, or `pnpm-lock.yaml` and install on the phone if light) as `app.tar.gz`; Python → package code + `vendor/` (`pip install -t`) or wheels; set `BIN_NAME` / `HEALTH_PATH` / `APP_PORT` accordingly in `deploy.sh`'s env.

---

## 7. Deploy from the dev machine (recommended)

```sh
# Dev machine — after CI published the deploy-latest release
cd your-app-repo
scripts/deploy/deploy-from-dev.sh                 # deploy-latest
scripts/deploy/deploy-from-dev.sh deploy-latest   # or another tag
```

By default it SSHes to `deploy@100.94.18.108:2222` with key `~/.ssh/focusproject-deploy-ci` (override with `VPS_HOST/PORT/USER/KEY`).

**Over USB (no Tailscale needed):**
```sh
adb forward tcp:2222 tcp:2222
VPS_HOST=127.0.0.1 VPS_KEY=~/.ssh/id_ed25519 scripts/deploy/deploy-from-dev.sh
```

**Deploy a local artifact (no release):**
```sh
scp -P 2222 vikunja-arm64.tar.gz deploy@100.94.18.108:~/incoming/
ssh -p 2222 deploy@100.94.18.108 '~/scripts/deploy.sh ~/incoming/vikunja-arm64.tar.gz && ~/scripts/app-services.sh status'
```

---

## 8. What `deploy.sh` does (5 steps)

1. **Get the artifact**: `--pull <tag>` → `curl` from `https://github.com/<repo>/releases/download/<tag>/<artifact>`, or a local path.
2. **Backup**: copy the old binary → `~/backups/<bin>-<stamp>.bak` and the SQLite DB → `~/backups/<app>-db-<stamp>.bak`; keep `KEEP_BACKUPS=5`.
3. **Stop the app** via PM2 (`pm2 stop <APP_NAME>` — only this app; never touches SSH/tunnel/other pm2 apps), or a `pkill` fallback. Port checks use bash `/dev/tcp` (PRoot blocks `ss`/netlink).
4. **Unpack** the artifact into `APP_DIR`, `chmod +x` the binary, **pm2 restart** (or first-time `pm2 start` / nohup fallback).
5. **Health check** `http://127.0.0.1:<APP_PORT><HEALTH_PATH>` for 15s → prints `Deploy SUCCESS`; on failure exits 1 with the log tail.

App downtime is ~2–5 seconds. The DB backup is taken right after stopping the app, so it is safe for SQLite.

---

## 9. Coexisting with the bot worker (FreePi)

- `deploy.sh` only stops/restarts the app with the same PM2 name (`APP_NAME`); it never touches other pm2 apps (`freepi-watchdog`, mongodb, …) or the `freepi` tmux session.
- During those seconds of downtime a bot calling the app API will get network errors → share a **flock** (`/tmp/deploy.lock`) between the bot adapter and the deploy script, or let the adapter retry on the next tick.
- If the bot touches the DB directly (not recommended), stop it before deploying to avoid `database is locked`.
- Deploy RAM cost is tiny (curl ~20 MB + tar), no need to stop the bot.

---

## 10. Troubleshooting

| Symptom | Cause & fix |
|---|---|
| `deploy.sh` says the binary won't run | Wrong architecture — `file vikunja` must say `ARM aarch64`. Missing `CC=aarch64-linux-gnu-gcc` or `CGO_ENABLED=0` causes `undefined: sqlite3.Error` |
| App dies on start | Missing `config.yml` next to the binary, or empty `JWTSecret` — check `~/logs/focus-project.log` / `pm2 logs` |
| `database is locked` | Two app processes running — `~/scripts/app-services.sh restart` |
| Blank UI after update | Stale artifact — make sure `pnpm build` runs **before** `go build` (embed reads `frontend/dist`) |
| Health check FAIL | App not up yet / wrong port. Check `pm2 logs <APP_NAME>`, `HEALTH_PATH`, `APP_PORT` |
| `deploy-from-dev.sh` times out | Phone offline / Tailscale flapping → check `tailscale status`, or use USB + `adb forward` |
| Release download 404 | Private repo or `deploy-latest` tag missing — check Releases on GitHub |

---

## 11. Verification

This workflow is a parameterised version of the deploy scripts running in production for **FocusProject** on a Sony SO-41B (Android 11, Ubuntu 26.04 PRoot):
- `pm2` app `focus-project` (a 95 MB `vikunja` binary + 2.4 MB SQLite `vikunja.db`) online, health `/api/v2/info` OK.
- GitHub Actions builds the frontend + cross-compiles arm64 → release `deploy-latest`; deploy from the dev machine over SSH/Tailscale or `adb forward`.
- PRoot specifics handled by the scripts: port checks via `/dev/tcp` (no `ss`), SQLite backup as a file copy after stopping the app, nohup fallback without PM2.

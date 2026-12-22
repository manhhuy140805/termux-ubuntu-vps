# Quy Trình Deploy Artifact từ CI + Deploy Từ Máy Dev (Workflow FocusProject)

[**[🇬🇧 Read English Version](../en/deploy-artifact-workflow.md)** • **[🏠 Trang chủ](../../README.vi.md)**]

Đây là quy trình deploy mới đã chạy thật cho **FocusProject** (Vikunja: Go API + Vue 3 frontend, 1 binary arm64 nhúng sẵn frontend, SQLite, Cloudflare Tunnel), được tham số hoá để dùng cho app khác trên cùng Android VPS.

Khác với pipeline cũ trong [cicd-github-actions.md](cicd-github-actions.md) (CI SSH vào phone → `git pull` → `npm install` → migrate → pm2 restart), quy trình này **build hết trên runner cloud**. Điện thoại chỉ tải artifact ~20 MB từ GitHub Release, **backup DB**, thay binary và restart — nhanh, nhẹ RAM, không cần cài toolchain Go/Node trên máy điện thoại.

---

## 1. Kiến trúc

```text
   [ Dev: git push main ]
             │
             ▼
 ┌──────────────────────── GitHub Actions (cloud, free) ────────────────────────┐
 │  1. checkout                                                                │
 │  2. build frontend (pnpm build → frontend/dist, được go:embed vào binary)   │
 │  3. cross-compile arm64 (CGO_ENABLED=1 GOARCH=arm64 CC=aarch64-linux-gnu-gcc│
 │     — cần cho mattn/go-sqlite3)                                             │
 │  4. tar -czf vikunja-arm64.tar.gz                                           │
 │  5. publish rolling GitHub Release "deploy-latest" (artifact ~20 MB)        │
 │  6. (tuỳ chọn) job deploy qua Tailscale SSH — có retry                      │
 └─────────────────────────────────────────────────────────────────────────────┘
             │ (1) release deploy-latest
             ▼
 ┌──────────────── Android VPS (Ubuntu PRoot, Tailscale :2222) ────────────────┐
 │  Máy dev chạy: scripts/deploy/deploy-from-dev.sh                            │
 │         │ ssh                                                               │
 │         ▼                                                                   │
 │  Phone: ~/scripts/deploy.sh --pull deploy-latest                            │
 │    1. curl artifact từ GitHub Release                                       │
 │    2. backup binary cũ + vikunja.db (giữ 5 bản)                             │
 │    3. dừng app qua PM2 (chỉ app này)                                        │
 │    4. tar -xzf vào APP_DIR, chmod +x                                        │
 │    5. pm2 restart + health check /api/v2/info (~vài giây downtime)          │
 └─────────────────────────────────────────────────────────────────────────────┘
             │ localhost:3456
             ▼
      Cloudflare Tunnel → https://app.myserverdemo.net
```

---

## 2. Vì sao dùng quy trình này

| | Pipeline cũ (`git pull` trên phone) | Quy trình artifact (FocusProject) |
|---|---|---|
| Build | Trên điện thoại → tốn RAM/CPU, dễ OOM | Trên runner cloud, phone chỉ nhận ~20 MB |
| Toolchain trên phone | Cần Node + npm/pnpm + devDeps | Chỉ cần binary + `tar`, `curl`, `pm2` |
| Thời gian deploy | 1–3 phút (cài lại deps) | ~5–15 giây (tải artifact + restart) |
| Rollback | Khó (git revert + build lại) | Có sẵn backup binary + DB (5 bản) |
| Ổn định đường truyền | Phụ thuộc runner → phone qua Tailscale relay | Deploy TỪ MÁY DEV (SSH trực tiếp/Tailscale hoặc cáp USB) |

> [!TIP]
> Với app đang chạy trên điện thoại, ưu tiên **deploy từ máy dev** (`deploy-from-dev.sh`): runner cloud → phone qua Tailscale relay hay timeout khi phone dùng 4G (`dial tcp i/o timeout`). Job `deploy` trong workflow chỉ bật khi đặt repo variable `ENABLE_CI_DEPLOY=true` và chấp nhận retry.

---

## 3. File đi kèm

| File | Vai trò |
|---|---|
| [`scripts/deploy/deploy.sh`](../../scripts/deploy/deploy.sh) | Server-side (trong PRoot): tải/nhận artifact, backup, dừng, giải nén, start, health check |
| [`scripts/deploy/deploy-from-dev.sh`](../../scripts/deploy/deploy-from-dev.sh) | Máy dev: 1 lệnh SSH vào phone → chạy `deploy.sh --pull <tag>` → in status |
| [`scripts/deploy/app-services.sh`](../../scripts/deploy/app-services.sh) | Quản lý RIÊNG app (`start|stop|restart|status`, nohup fallback khi không có PM2) |
| [`.github/workflows/deploy-artifact.yml.example`](../../.github/workflows/deploy-artifact.yml.example) | Workflow mẫu: build arm64 → publish release `deploy-latest` (+ job deploy tuỳ chọn) |

---

## 4. Biến môi trường của `deploy.sh`

Mặc định đúng cấu hình FocusProject; đổi qua env cho app khác:

| Biến | Mặc định | Ý nghĩa |
|---|---|---|
| `APP_NAME` | `focus-project` | Tên PM2 process + tên hiển thị |
| `APP_DIR` | `~/projects/focus-project` | Thư mục chứa binary, config, DB |
| `BIN_NAME` | `vikunja` | Tên binary trong artifact |
| `APP_PORT` | `3456` | Port app lắng nghe |
| `HEALTH_PATH` | `/api/v2/info` | Endpoint health check (HTTP 200) |
| `DB_FILE` | `$APP_DIR/vikunja.db` | File DB cần backup (để trống nếu không có) |
| `GITHUB_REPO` | `manhhuy140805/FocusProject` | Repo chứa release artifact |
| `ARTIFACT_NAME` | `vikunja-arm64.tar.gz` | Tên file artifact trong release |
| `KEEP_BACKUPS` | `5` | Số bản backup binary giữ lại |
| `SERVICES_SCRIPT` | `~/scripts/app-services.sh` | Fallback khi không có PM2 |

`deploy-from-dev.sh`: `VPS_HOST` (mặc định `100.94.18.108` — IP Tailscale của phone), `VPS_PORT` (`2222`), `VPS_USER` (`deploy`), `VPS_KEY` (`~/.ssh/focusproject-deploy-ci`), `APP_NAME`; vẫn nhận tên cũ `FOCUS_VPS_*`.

---

## 5. Chuẩn bị trên phone (một lần)

```sh
# Trong Ubuntu PRoot (user deploy)
mkdir -p ~/scripts ~/logs ~/projects/focus-project ~/incoming ~/backups

# Copy 3 script deploy (từ repo này hoặc từ repo FocusProject)
cp scripts/deploy/{deploy.sh,deploy-from-dev.sh,app-services.sh} ~/scripts/   # deploy-from-dev.sh để ở máy dev
chmod +x ~/scripts/*.sh

# Config app (ví dụ Vikunja) — không commit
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

PM2 (đã có sẵn trong repo này) quản lý app: `pm2 start ~/projects/focus-project/vikunja --name focus-project --cwd ~/projects/focus-project --time`, hoặc để `deploy.sh` tự tạo ở lần deploy đầu.

---

## 6. CI build + publish release

Copy `.github/workflows/deploy-artifact.yml.example` → `.github/workflows/deploy.yml` trong repo app và sửa cho phù hợp:

1. **Checkout** → setup Go (nếu Go) + Node/pnpm (build frontend).
2. **Build frontend** (`pnpm build`) → dist được `go:embed` vào binary (đảm bảo build frontend **trước** `go build`, nếu không UI trắng).
3. **Cross-compile arm64**: `CGO_ENABLED=1 GOOS=linux GOARCH=arm64 CC=aarch64-linux-gnu-gcc go build -trimpath -ldflags "-s -w" -o vikunja .` (CGO bắt buộc cho `mattn/go-sqlite3`).
4. **Package**: `tar -czf vikunja-arm64.tar.gz vikunja`.
5. **Publish rolling release** `deploy-latest` (xoá release cũ rồi tạo mới, `--target $GITHUB_SHA`) — phone luôn tải từ đúng tag này.
6. **Job deploy (tuỳ chọn)**: chỉ chạy khi repo variable `ENABLE_CI_DEPLOY=true`; dùng Tailscale + SSH + `nick-fields/retry` (3 lần, cách 60s) gọi `bash ~/scripts/deploy.sh --pull deploy-latest`.

Repo public thì phone tải release không cần token; repo private → set `GITHUB_TOKEN` trên phone cho `deploy.sh`.

**Stack khác:** Node/NestJS → build trên CI, đóng gói `dist` (+ `node_modules` production hoặc `pnpm-lock.yaml` + cài trên phone nếu nhẹ) thành `app.tar.gz`; Python → đóng gói code + `vendor/` (pip `-t`) hoặc wheel; đặt `BIN_NAME` / `HEALTH_PATH` / `APP_PORT` tương ứng trong env của `deploy.sh`.

---

## 7. Deploy từ máy dev (khuyến nghị)

```sh
# Máy dev — sau khi CI đã publish release deploy-latest
cd your-app-repo
scripts/deploy/deploy-from-dev.sh                 # deploy-latest
scripts/deploy/deploy-from-dev.sh deploy-latest   # hoặc tag khác
```

Mặc định SSH vào `deploy@100.94.18.108:2222` bằng key `~/.ssh/focusproject-deploy-ci` (override bằng `VPS_HOST/PORT/USER/KEY`).

**Qua cáp USB (không cần Tailscale):**
```sh
adb forward tcp:2222 tcp:2222
VPS_HOST=127.0.0.1 VPS_KEY=~/.ssh/id_ed25519 scripts/deploy/deploy-from-dev.sh
```

**Deploy artifact có sẵn (không qua release):**
```sh
scp -P 2222 vikunja-arm64.tar.gz deploy@100.94.18.108:~/incoming/
ssh -p 2222 deploy@100.94.18.108 '~/scripts/deploy.sh ~/incoming/vikunja-arm64.tar.gz && ~/scripts/app-services.sh status'
```

---

## 8. `deploy.sh` làm gì (5 bước)

1. **Lấy artifact**: `--pull <tag>` → `curl` từ `https://github.com/<repo>/releases/download/<tag>/<artifact>`, hoặc đường dẫn file local.
2. **Backup**: copy binary cũ → `~/backups/<bin>-<stamp>.bak` và DB (SQLite) → `~/backups/<app>-db-<stamp>.bak`; giữ tối đa `KEEP_BACKUPS=5` bản.
3. **Dừng app** qua PM2 (`pm2 stop <APP_NAME>` — chỉ app này, không đụng SSH/tunnel/pm2 khác) hoặc `pkill` fallback. Kiểm tra port bằng bash `/dev/tcp` (PRoot chặn `ss`/netlink).
4. **Giải nén** artifact vào `APP_DIR`, `chmod +x` binary, **pm2 restart** (hoặc `pm2 start` lần đầu / nohup fallback).
5. **Health check** `http://127.0.0.1:<APP_PORT><HEALTH_PATH>` tối đa 15s → in `Deploy SUCCESS`; nếu fail → exit 1 kèm tail log.

Downtime app ~2–5 giây. Backup DB được copy ngay sau khi app dừng nên an toàn với SQLite.

---

## 9. Chạy chung với bot worker (FreePi)

- `deploy.sh` chỉ dừng/restart app **cùng tên PM2** (`APP_NAME`), không đụng các pm2 khác (`freepi-watchdog`, mongodb,…) hay tmux `freepi`.
- Trong vài giây downtime, nếu bot gọi API app sẽ lỗi mạng → nên dùng **flock chung** (`/tmp/deploy.lock`) cho adapter bot và deploy, hoặc để adapter retry tick sau.
- Nếu bot đang truy cập DB trực tiếp (không khuyến khích) thì phải dừng bot trước khi deploy để tránh `database is locked`.
- RAM lúc deploy rất nhẹ (curl ~20MB + tar), không cần tắt bot.

---

## 10. Xử lý sự cố

| Hiện tượng | Nguyên nhân & xử lý |
|---|---|
| `deploy.sh` báo binary không chạy | Sai kiến trúc — `file vikunja` phải là `ARM aarch64`. Thiếu `CC=aarch64-linux-gnu-gcc` hoặc `CGO_ENABLED=0` gây lỗi `undefined: sqlite3.Error` |
| App chết ngay khi start | Thiếu `config.yml` cạnh binary, hoặc `JWTSecret` rỗng — xem `~/logs/focus-project.log` / `pm2 logs` |
| `database is locked` | 2 tiến trình app cùng chạy — `~/scripts/app-services.sh restart` |
| UI trắng sau update | Artifact cũ — đảm bảo `pnpm build` chạy **trước** `go build` (embed lấy `frontend/dist`) |
| Health check FAIL | App chưa kịp lên / port đổi. Kiểm tra `pm2 logs <APP_NAME>`, `HEALTH_PATH`, `APP_PORT` |
| `deploy-from-dev.sh` timeout | Phone không online / Tailscale flap → kiểm tra `tailscale status`, hoặc dùng cáp USB + `adb forward` |
| Release tải 404 | Repo private hoặc tag `deploy-latest` bị xoá — kiểm tra mục Releases trên GitHub |

---

## 11. Kiểm chứng

Quy trình này là bản tham số hoá từ deploy script đang chạy thật của **FocusProject** trên Sony SO-41B (Android 11, Ubuntu 26.04 PRoot):
- `pm2` app `focus-project` (binary `vikunja` 95 MB + SQLite `vikunja.db` 2.4 MB) online, health `/api/v2/info` OK.
- CI GitHub Actions build frontend + cross-compile arm64 → release `deploy-latest`; deploy từ máy dev qua SSH/Tailscale hoặc `adb forward`.
- Các điểm PRoot đã xử lý trong script: kiểm tra port bằng `/dev/tcp` (không dùng `ss`), backup DB dạng file copy sau khi dừng app, fallback nohup khi không có PM2.

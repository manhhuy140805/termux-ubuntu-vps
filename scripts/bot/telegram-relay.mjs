#!/usr/bin/env node
/**
 * telegram-relay — hai chiều giữa Telegram và freepi-bridge (không cần npm deps).
 *
 *   Bridge → Telegram (báo cáo cần thiết):
 *     ✅ task completed (kèm status, thời gian, context %, tóm tắt text cuối)
 *     ⛔ task blocked/failed/aborted, và task có chữ "BLOCKED:" trong câu trả lời cuối
 *     ⚠️ task bị bridge từ chối (inbox lỗi)
 *     ⏸ agent đang chờ prompt terminal (event ui_prompt_start)
 *     ⏳ task chạy quá TELEGRAM_STUCK_MINUTES phút (có thể bị treo) / reset kẹt
 *
 *   Telegram → Bridge (lệnh):
 *     /status                  trạng thái bridge (phase, task, context %, inbox, heartbeat)
 *     /tasks                   inbox đang chờ + 5 task gần nhất
 *     /result <id>             kết quả + đường dẫn transcript của task
 *     /abort                   huỷ task đang chạy
 *     /reset                   reset session ngay
 *     /restart                 gọi bot-services.sh restart (khởi động lại FreePi)
 *     /log [n]                 n dòng cuối bridge.log (mặc định 10)
 *     <văn bản bất kỳ>         tạo task mới (id = tg-<timestamp>), chờ bot rảnh rồi chạy
 *
 * Env:
 *   TELEGRAM_BOT_TOKEN     token từ @BotFather (bắt buộc)
 *   TELEGRAM_CHAT_ID       chat id được phép (nhiều id cách nhau dấu phẩy; rỗng = chỉ
 *                          trả lời chat id để bạn cấu hình, không thực thi lệnh)
 *   FREEPI_BOT_DIR         spool dir (mặc định ~/.freepi-bot)
 *   FREEPI_BOT_SERVICES    path bot-services.sh (mặc định ~/scripts/bot-services.sh)
 *   TELEGRAM_POLL_TIMEOUT  giây long-poll (mặc định 25)
 *   TELEGRAM_WATCH_MS      chu kỳ quét spool (mặc định 2000)
 *   TELEGRAM_STUCK_MINUTES ngưỡng báo "có thể bị treo" (mặc định 30)
 *   TELEGRAM_API_BASE      override API base (cho test)
 *   TELEGRAM_QUIET_START   "1" = không gửi tin báo khởi động
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {execFile} from "node:child_process";
import {setDefaultResultOrder} from "node:dns";

// PRoot/Android DNS often returns IPv6 first while IPv6 is unreachable (ETIMEDOUT).
setDefaultResultOrder("ipv4first");

const ROOT = process.env.FREEPI_BOT_DIR || path.join(os.homedir(), ".freepi-bot");
const TOKEN = process.env.TELEGRAM_BOT_TOKEN || "";
const CHAT_IDS = (process.env.TELEGRAM_CHAT_ID || "")
	.split(",")
	.map((s) => s.trim())
	.filter(Boolean);
const API_BASE = (process.env.TELEGRAM_API_BASE || "https://api.telegram.org").replace(/\/+$/, "");
const POLL_TIMEOUT = Number(process.env.TELEGRAM_POLL_TIMEOUT || 25);
const WATCH_MS = Number(process.env.TELEGRAM_WATCH_MS || 2000);
const STUCK_MINUTES = Number(process.env.TELEGRAM_STUCK_MINUTES || 30);
const RESET_STUCK_MINUTES = Number(process.env.TELEGRAM_RESET_STUCK_MINUTES || 5);
const REPORT_TEXT_LIMIT = Number(process.env.TELEGRAM_REPORT_TEXT_LIMIT || 1200);
const SERVICES_SCRIPT =
	process.env.FREEPI_BOT_SERVICES || path.join(os.homedir(), "scripts", "bot-services.sh");
const BOT_ENV_FILE =
	process.env.BOT_ENV_FILE || path.join(os.homedir(), ".config", "freepi-bot", "bot.env");
const QUIET_START = process.env.TELEGRAM_QUIET_START === "1";

const FILES = {
	state: path.join(ROOT, "state.json"),
	ready: path.join(ROOT, "ready.json"),
	heartbeat: path.join(ROOT, "heartbeat.json"),
	events: path.join(ROOT, "events.jsonl"),
	bridgeLog: path.join(ROOT, "bridge.log"),
	inbox: path.join(ROOT, "inbox"),
	outbox: path.join(ROOT, "outbox"),
	error: path.join(ROOT, "error"),
	relayState: path.join(ROOT, "telegram-state.json"),
	relayLog: path.join(ROOT, "telegram.log"),
};

fs.mkdirSync(ROOT, {recursive: true});

let relayState = {
	offset: 0,
	outboxSent: {},
	errorSent: {},
	eventsOffset: 0,
	stuckAlerted: {},
	resetAlerted: {},
};
try {
	relayState = {...relayState, ...JSON.parse(fs.readFileSync(FILES.relayState, "utf8"))};
} catch {
	// First run.
}

function saveRelayState() {
	const tmp = `${FILES.relayState}.${process.pid}.tmp`;
	try {
		fs.writeFileSync(tmp, JSON.stringify(relayState, null, 2) + "\n");
		fs.renameSync(tmp, FILES.relayState);
	} catch {
		// Ignore: state persistence is best effort.
	}
}

function log(event, data = {}) {
	const line = JSON.stringify({at: new Date().toISOString(), event, ...data});
	try {
		fs.appendFileSync(FILES.relayLog, line + "\n");
	} catch {
		// Ignore.
	}
}

function readJson(file) {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		return undefined;
	}
}

function readText(file) {
	try {
		return fs.readFileSync(file, "utf8");
	} catch {
		return "";
	}
}

// bot.env (chmod 600) holds FREEPI_BOT_WORKDIR and watchdog settings; keep the file
// intact and only rewrite the one line we change.
function readBotEnv(key) {
	for (const line of readText(BOT_ENV_FILE).split("\n")) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		const eq = trimmed.indexOf("=");
		if (eq <= 0) continue;
		if (trimmed.slice(0, eq).trim() !== key) continue;
		return trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
	}
	return "";
}

function writeBotEnv(key, value) {
	const lines = readText(BOT_ENV_FILE).split("\n").filter((l) => l !== "");
	let replaced = false;
	for (let i = 0; i < lines.length; i++) {
		const eq = lines[i].indexOf("=");
		if (eq > 0 && lines[i].slice(0, eq).trim() === key) {
			lines[i] = `${key}=${value}`;
			replaced = true;
		}
	}
	if (!replaced) lines.push(`${key}=${value}`);
	fs.mkdirSync(path.dirname(BOT_ENV_FILE), {recursive: true});
	const tmp = `${BOT_ENV_FILE}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, lines.join("\n") + "\n", {mode: 0o600});
	fs.renameSync(tmp, BOT_ENV_FILE);
	try {
		fs.chmodSync(BOT_ENV_FILE, 0o600);
	} catch {
		// Best effort.
	}
}

// Root folder(s) the picker browses: WORKSPACES_ROOT (env or bot.env), default /home/dev.
// Falls back to ~/work + ~/projects when /home/dev does not exist (older installs).
function workspaceRoots() {
	const expand = (p) => (p.startsWith("~") ? path.join(os.homedir(), p.slice(1)) : p);
	const raw = process.env.WORKSPACES_ROOT || readBotEnv("WORKSPACES_ROOT") || "/home/dev";
	const roots = raw
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean)
		.map(expand);
	const existing = roots.filter((r) => fs.existsSync(r));
	if (existing.length > 0) return existing;
	return [path.join(os.homedir(), "work"), path.join(os.homedir(), "projects")];
}

function currentWorkspace() {
	return readBotEnv("FREEPI_BOT_WORKDIR") || workspaceRoots()[0] || "/home/dev";
}

function listWorkspaces() {
	const current = currentWorkspace();
	const roots = workspaceRoots();
	// Optional hidden names (WORKSPACES_EXCLUDE=a,b). Empty by default so any repo
	// cloned under WORKSPACES_ROOT is visible (production app dirs live outside the root).
	const exclude = new Set(
		(process.env.WORKSPACES_EXCLUDE ?? readBotEnv("WORKSPACES_EXCLUDE") ?? "")
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean),
	);
	const found = new Set();
	for (const root of roots) {
		let entries = [];
		try {
			entries = fs.readdirSync(root, {withFileTypes: true});
		} catch {
			continue;
		}
		if (!exclude.has(path.basename(root))) found.add(root);
		for (const entry of entries) {
			if (!entry.isDirectory() || entry.name.startsWith(".") || exclude.has(entry.name)) continue;
			found.add(path.join(root, entry.name));
		}
	}
	if (current && !found.has(current) && fs.existsSync(current)) found.add(current);
	const dirs = [...found].sort();
	return {current, dirs};
}

function ageSeconds(isoOrFile) {
	const at = typeof isoOrFile === "string" && isoOrFile.endsWith(".json")
		? readJson(isoOrFile)?.at
		: isoOrFile;
	if (!at) return -1;
	const ms = Date.parse(at);
	return Number.isFinite(ms) ? Math.round((Date.now() - ms) / 1000) : -1;
}

function humanDuration(ms) {
	if (!Number.isFinite(ms) || ms < 0) return "?";
	const s = Math.round(ms / 1000);
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	return `${m}m${s % 60}s`;
}

// ---------------------------------------------------------------------------
// Telegram API
// ---------------------------------------------------------------------------

let sendChain = Promise.resolve();

function enqueueSend(text, replyMarkup) {
	if (!TOKEN || CHAT_IDS.length === 0) {
		log("send_skipped", {reason: TOKEN ? "no_chat_id" : "no_token", text: text.slice(0, 200)});
		return;
	}
	for (const chatId of CHAT_IDS) {
		sendChain = sendChain.then(() => sendMessage(chatId, text, replyMarkup)).catch((err) => {
			log("send_failed", {chatId, error: String(err)});
		});
	}
}

async function tg(method, payload, timeoutSeconds = 30) {
	let lastErr = new Error(`${method}: failed`);
	for (let attempt = 1; attempt <= 3; attempt++) {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), (timeoutSeconds + 10) * 1000);
		try {
			const res = await fetch(`${API_BASE}/bot${TOKEN}/${method}`, {
				method: "POST",
				headers: {"content-type": "application/json"},
				body: JSON.stringify(payload),
				signal: controller.signal,
			});
			const data = await res.json().catch(() => ({ok: false, description: `HTTP ${res.status}`}));
			if (!data.ok) throw new Error(`${method}: ${data.description || "telegram error"}`);
			return data.result;
		} catch (err) {
			const cause = err?.cause?.code || err?.cause?.message;
			lastErr = new Error(`${method}: ${err?.message || err}${cause ? ` (${cause})` : ""}`);
			if (attempt < 3) await new Promise((r) => setTimeout(r, attempt * 1000));
		} finally {
			clearTimeout(timer);
		}
	}
	throw lastErr;
}

async function sendMessage(chatId, text, replyMarkup) {
	const chunks = [];
	const max = 3800;
	let rest = String(text ?? "");
	while (rest.length > max) {
		const cut = rest.lastIndexOf("\n", max);
		chunks.push(rest.slice(0, cut > max / 2 ? cut : max));
		rest = rest.slice(cut > max / 2 ? cut : max);
	}
	if (rest.length > 0) chunks.push(rest);
	for (let i = 0; i < chunks.length; i++) {
		const payload = {chat_id: chatId, text: chunks[i], disable_web_page_preview: true};
		if (replyMarkup && i === chunks.length - 1) payload.reply_markup = replyMarkup;
		await tg("sendMessage", payload, 20);
	}
}

// ---------------------------------------------------------------------------
// Reports (bridge → telegram)
// ---------------------------------------------------------------------------

function summarize(text, limit = REPORT_TEXT_LIMIT) {
	const trimmed = String(text ?? "").trim();
	if (trimmed === "") return "(agent không trả về text)";
	if (trimmed.length <= limit) return trimmed;
	return `${trimmed.slice(0, limit)}…[còn ${trimmed.length - limit} ký tự, dùng /result <id>]`;
}

function reportOutbox(id, result) {
	const duration = Date.parse(result.finishedAt) - Date.parse(result.startedAt);
	const isBlocked = /^BLOCKED:/im.test(result.text ?? "");
	const icon = result.status === "completed" && !isBlocked ? "✅" : "⛔";
	const head =
		result.status === "completed" && !isBlocked
			? `${icon} Task ${id} hoàn thành (${humanDuration(duration)})`
			: isBlocked
				? `${icon} Task ${id} bị BLOCKED (${humanDuration(duration)})`
				: `${icon} Task ${id} kết thúc với status=${result.status} (${humanDuration(duration)})`;
	const context = result.usage?.percent != null ? ` · context ${Math.round(result.usage.percent)}%` : "";
	const lines = [head + context];
	lines.push(summarize(result.text));
	if (result.transcript) lines.push(`transcript: ${path.basename(result.transcript)}`);
	enqueueSend(lines.join("\n"));
}

function reportError(id, err) {
	enqueueSend(`⚠️ Task ${id} bị từ chối: ${err.error ?? "unknown error"}`);
}

function reportNewEvents() {
	let buf;
	try {
		buf = fs.readFileSync(FILES.events);
	} catch {
		return;
	}
	const offset = Math.min(relayState.eventsOffset, buf.length);
	if (offset === buf.length) return;
	const slice = buf.subarray(offset).toString("utf8");
	const lastNewline = slice.lastIndexOf("\n");
	if (lastNewline === -1) return; // Incomplete line; pick it up next tick.
	relayState.eventsOffset = offset + Buffer.byteLength(slice.slice(0, lastNewline + 1), "utf8");
	for (const line of slice.slice(0, lastNewline).split("\n")) {
		if (!line.trim()) continue;
		let ev;
		try {
			ev = JSON.parse(line);
		} catch {
			continue;
		}
		if (ev.event === "ui_prompt_start") {
			enqueueSend(
				`⏸ Agent đang chờ trả lời trên terminal (${ev.kind ?? "prompt"}${ev.title ? `: ${ev.title}` : ""})` +
					(ev.id ? ` — task ${ev.id}` : "") +
					`. Dùng /abort để huỷ, hoặc /remote trong TUI để trả lời từ Telegram.`,
			);
		}
		if (ev.event === "watchdog_restart") {
			enqueueSend(`♻️ Watchdog đã restart FreePi (lý do: ${ev.reason ?? "unknown"}).`);
		}
	}
	saveRelayState();
}

function scanReports() {
	for (const dir of ["outbox", "error"]) {
		const abs = path.join(ROOT, dir);
		let names = [];
		try {
			names = fs.readdirSync(abs).filter((n) => n.endsWith(".json") && !n.startsWith("."));
		} catch {
			continue;
		}
		const sentMap = dir === "outbox" ? relayState.outboxSent : relayState.errorSent;
		for (const name of names) {
			if (sentMap[name]) continue;
			const item = readJson(path.join(abs, name));
			if (!item) continue; // Partially written; retry next tick.
			sentMap[name] = new Date().toISOString();
			if (dir === "outbox") reportOutbox(item.id ?? name.replace(/\.json$/, ""), item);
			else reportError(item.id ?? name.replace(/\.json$/, ""), item);
		}
	}
	saveRelayState();
}

function checkStuck() {
	const state = readJson(FILES.state);
	if (!state?.at) return;
	const ageMin = (Date.now() - Date.parse(state.at)) / 60000;
	if (!Number.isFinite(ageMin)) return;
	if (state.phase === "busy" && state.id) {
		const key = String(state.id);
		if (ageMin >= STUCK_MINUTES && !relayState.stuckAlerted[key]) {
			relayState.stuckAlerted[key] = new Date().toISOString();
			enqueueSend(
				`⏳ Task ${key} đã chạy ${Math.round(ageMin)} phút — có thể đang bị block. ` +
					`Dùng /result ${key} (nếu xong), /abort để huỷ, hoặc /log để xem log.`,
			);
			saveRelayState();
		}
	}
	if (state.phase === "resetting") {
		const key = `reset:${state.id ?? ""}:${state.at}`;
		if (ageMin >= RESET_STUCK_MINUTES && !relayState.resetAlerted[key]) {
			relayState.resetAlerted[key] = new Date().toISOString();
			enqueueSend(`⚠️ Bridge kẹt ở phase resetting ${Math.round(ageMin)} phút. Thử /restart.`);
			saveRelayState();
		}
	}
	// Prune old alert records.
	const keep = (map, max = 200) => {
		const keys = Object.keys(map);
		if (keys.length > max) for (const k of keys.slice(0, keys.length - max)) delete map[k];
	};
	keep(relayState.stuckAlerted);
	keep(relayState.resetAlerted);
	keep(relayState.outboxSent, 500);
	keep(relayState.errorSent, 500);
}

// ---------------------------------------------------------------------------
// Commands (telegram → bridge)
// ---------------------------------------------------------------------------

function writeInbox(name, payload) {
	fs.mkdirSync(FILES.inbox, {recursive: true});
	const tmp = path.join(FILES.inbox, `.${name}.tmp`);
	fs.writeFileSync(tmp, JSON.stringify(payload) + "\n");
	fs.renameSync(tmp, path.join(FILES.inbox, name));
}

function newTaskId() {
	const d = new Date();
	const pad = (n, w = 2) => String(n).padStart(w, "0");
	return `tg-${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
}

function execServices(args, timeoutMs = 90000) {
	return new Promise((resolve) => {
		execFile(SERVICES_SCRIPT, args, {timeout: timeoutMs}, (err, stdout, stderr) => {
			resolve({err, stdout: String(stdout ?? ""), stderr: String(stderr ?? "")});
		});
	});
}

const MAIN_MENU = {
	inline_keyboard: [
		[{text: "📊 Status", callback_data: "m:status"}, {text: "📋 Tasks", callback_data: "m:tasks"}],
		[{text: "📁 Workspace", callback_data: "m:ws"}, {text: "📜 Log", callback_data: "m:log"}],
		[{text: "🛑 Abort", callback_data: "m:abort"}, {text: "🔄 Reset", callback_data: "m:reset"}],
		[{text: "♻️ Restart FreePi", callback_data: "m:restart"}],
	],
};

// Persistent bottom keyboard (reply_markup.keyboard) — always visible in the chat,
// so the user never has to type a slash command. Labels are matched as message text.
const BOT_KEYBOARD = {
	keyboard: [[{text: "☰ Menu"}, {text: "📁 Workspace"}]],
	resize_keyboard: true,
	is_persistent: true,
	input_field_placeholder: "Gõ task cho bot hoặc chọn Menu / Workspace...",
};

const REPLY_BUTTONS = {
	"☰ Menu": (chatId) => sendMainMenu(chatId),
	"📊 Status": (chatId) => sendMessage(chatId, statusText()),
	"📁 Workspace": (chatId) => sendWorkspaceMenu(chatId),
	"📋 Tasks": (chatId) => sendMessage(chatId, tasksText()),
	"🛑 Abort": (chatId) => abortFlow(chatId),
	"📜 Log": (chatId) => sendMessage(chatId, logText(10)),
};

async function sendKeyboard(chatId) {
	await sendMessage(
		chatId,
		"⌨️ Đã ghim nút menu. Gõ nội dung bất kỳ để tạo task, hoặc bấm nút bên dưới (không cần gõ lệnh).",
		BOT_KEYBOARD,
	);
}

async function abortFlow(chatId) {
	writeInbox(`cmd-abort-${Date.now()}.json`, {cmd: "abort"});
	await sendMessage(chatId, "🛑 Đã gửi yêu cầu abort.");
}

function statusText() {
	const state = readJson(FILES.state) ?? {phase: "unknown"};
	const hb = readJson(FILES.heartbeat);
	const ready = readJson(FILES.ready);
	const pending = fs.existsSync(FILES.inbox)
		? fs.readdirSync(FILES.inbox).filter((n) => n.endsWith(".json") && !n.startsWith(".")).length
		: 0;
	const usage = ready?.sessionId ? `\nsession: ${ready.sessionId} (${ready.reason ?? "?"})` : "";
	return [
		`phase: ${state.phase}${state.id ? ` (${state.id})` : ""}`,
		`workspace: ${currentWorkspace()}`,
		`state age: ${ageSeconds(state.at)}s · heartbeat: ${hb ? `${ageSeconds(hb.at)}s` : "none"} · ready: ${ready ? `${ageSeconds(ready.at)}s` : "none"}`,
		`inbox pending: ${pending}`,
	].join("\n") + usage;
}

function tasksText() {
	const pending = fs.existsSync(FILES.inbox)
		? fs.readdirSync(FILES.inbox).filter((n) => n.endsWith(".json") && !n.startsWith(".")).sort()
		: [];
	const outbox = fs.existsSync(FILES.outbox)
		? fs.readdirSync(FILES.outbox).filter((n) => n.endsWith(".json")).sort().slice(-5)
		: [];
	const lines = [`📥 inbox (${pending.length}): ${pending.map((n) => n.replace(/\.json$/, "")).join(", ") || "-"}`];
	for (const name of outbox) {
		const r = readJson(path.join(FILES.outbox, name));
		lines.push(`• ${r?.id ?? name}: ${r?.status ?? "?"} @ ${r?.finishedAt ?? "?"}`);
	}
	return lines.join("\n");
}

function logText(n) {
	return readText(FILES.bridgeLog).trimEnd().split("\n").slice(-n).join("\n") || "(empty)";
}

async function sendMainMenu(chatId, prefix = "☰ Menu — chọn thao tác:") {
	await sendMessage(chatId, `${prefix}\n📁 Workspace hiện tại: ${currentWorkspace()}`, MAIN_MENU);
}

async function sendWorkspaceMenu(chatId) {
	const {current, dirs} = listWorkspaces();
	const rows = [];
	let row = [];
	dirs.slice(0, 20).forEach((dir, idx) => {
		const label = `${dir === current ? "✅" : "📁"} ${path.basename(dir)}`;
		row.push({text: label, callback_data: `ws:${idx}`});
		if (row.length === 2) {
			rows.push(row);
			row = [];
		}
	});
	if (row.length > 0) rows.push(row);
	rows.push([{text: "🔄 Tải lại", callback_data: "m:ws"}, {text: "⬅️ Menu", callback_data: "m:menu"}]);
	await sendMessage(
		chatId,
		`📁 Workspace hiện tại: ${current}\nChọn thư mục cho bot làm việc (đổi sẽ restart FreePi khoảng 40–60s):`,
		{inline_keyboard: rows},
	);
}

async function restartFlow(chatId) {
	await sendMessage(chatId, "♻️ Đang restart FreePi...");
	const res = await execServices(["restart"]);
	await sendMessage(
		chatId,
		res.err
			? `⚠️ restart lỗi: ${res.err.message}\n${(res.stderr || res.stdout).slice(-800)}`
			: `♻️ Đã restart FreePi.\n${(res.stdout || "").slice(-800)}`,
	);
}

async function switchWorkspace(chatId, dir) {
	const resolved = dir.startsWith("~") ? path.join(os.homedir(), dir.slice(1)) : dir;
	let stat;
	try {
		stat = fs.statSync(resolved);
	} catch {
		stat = undefined;
	}
	if (!stat?.isDirectory()) {
		await sendMessage(chatId, `❌ không tìm thấy thư mục: ${dir}`);
		return;
	}
	if (resolved === currentWorkspace()) {
		await sendMessage(chatId, `📁 Bot đang làm việc ở thư mục này rồi: ${resolved}`);
		return;
	}
	const state = readJson(FILES.state);
	if (state?.phase === "busy" && state.id) {
		await sendMessage(chatId, `⏳ Bot đang chạy task ${state.id} — hãy /abort trước khi đổi workspace.`);
		return;
	}
	writeBotEnv("FREEPI_BOT_WORKDIR", resolved);
	await sendMessage(chatId, `📁 Đổi workspace → ${resolved}\n♻️ Restart FreePi, chờ chút...`);
	const res = await execServices(["restart"]);
	if (res.err) {
		await sendMessage(chatId, `⚠️ restart lỗi: ${res.err.message}\n${(res.stderr || res.stdout).slice(-600)}`);
		return;
	}
	await sendMessage(chatId, `✅ Workspace mới: ${resolved}\n${(res.stdout || "").slice(-600)}`);
}

async function handleCallback(chatId, data) {
	if (!CHAT_IDS.includes(chatId)) {
		log("unauthorized_callback", {chatId, data});
		return;
	}
	log("callback", {chatId, data});
	if (data === "m:menu") return sendMainMenu(chatId);
	if (data === "m:status") return sendMessage(chatId, statusText());
	if (data === "m:tasks") return sendMessage(chatId, tasksText());
	if (data === "m:ws") return sendWorkspaceMenu(chatId);
	if (data === "m:log") return sendMessage(chatId, logText(10));
	if (data === "m:abort") return abortFlow(chatId);
	if (data === "m:reset") {
		writeInbox(`cmd-reset-${Date.now()}.json`, {cmd: "reset"});
		return sendMessage(chatId, "🔄 Đã gửi yêu cầu reset session.");
	}
	if (data === "m:restart") return restartFlow(chatId);
	if (data.startsWith("ws:")) {
		const {dirs} = listWorkspaces();
		const dir = dirs[Number(data.slice(3))];
		if (!dir) return sendMessage(chatId, "❌ danh sách đã thay đổi, mở lại /ws");
		return switchWorkspace(chatId, dir);
	}
	log("callback_unknown", {data});
}

async function handleCommand(chatId, text) {
	const trimmed = text.trim();
	if (!trimmed) return;

	if (!CHAT_IDS.includes(chatId)) {
		log("unauthorized_chat", {chatId});
		await sendMessage(
			chatId,
			`Bot này là riêng tư. Chat id của bạn: ${chatId}\nThêm vào TELEGRAM_CHAT_ID trong env của telegram-relay rồi restart.`,
		).catch(() => {});
		return;
	}

	const replyButton = REPLY_BUTTONS[trimmed];
	if (replyButton) {
		await replyButton(chatId);
		return;
	}

	if (!trimmed.startsWith("/")) {
		// Plain text = a new task. The agent prompt should end with a short report,
		// and use a line starting with "BLOCKED:" when it cannot proceed.
		const id = newTaskId();
		writeInbox(`${id}.json`, {id, prompt: trimmed});
		log("task_queued", {id, via: "telegram"});
		await sendMessage(chatId, `📥 Đã nhận task ${id}. Bot sẽ chạy khi rảnh; kết quả sẽ báo lại ở đây.`);
		return;
	}

	const [cmd, ...restParts] = trimmed.split(/\s+/);
	const arg = restParts.join(" ").trim();

	switch (cmd) {
		case "/start":
		case "/help": {
			await sendMessage(
				chatId,
				[
					"Gõ nội dung = tạo task mới.",
					"/menu — menu nút bấm (status, workspace, abort, reset, restart, log)",
					"/keyboard — ghim bàn phím nút menu dưới chat (tự gửi khi /start)",
					"/ws — chọn thư mục làm việc (workspace) cho bot",
					"/status — trạng thái bridge + workspace",
					"/tasks — inbox chờ + task gần đây",
					"/result <id> — kết quả task",
					"/abort — huỷ task đang chạy",
					"/reset — reset session",
					"/restart — khởi động lại FreePi",
					"/log [n] — log bridge",
				].join("\n"),
			);
			await sendKeyboard(chatId);
			await sendMainMenu(chatId);
			return;
		}
		case "/keyboard": {
			await sendKeyboard(chatId);
			return;
		}
		case "/menu": {
			await sendMainMenu(chatId);
			return;
		}
		case "/ws":
		case "/workspace": {
			if (arg) {
				await switchWorkspace(chatId, arg);
			} else {
				await sendWorkspaceMenu(chatId);
			}
			return;
		}
		case "/status": {
			await sendMessage(chatId, statusText());
			return;
		}
		case "/tasks": {
			await sendMessage(chatId, tasksText());
			return;
		}
		case "/result": {
			if (!arg) {
				await sendMessage(chatId, "Cách dùng: /result <id>");
				return;
			}
			const id = arg.split(/\s+/)[0];
			const r = readJson(path.join(FILES.outbox, `${id}.json`));
			if (!r) {
				await sendMessage(chatId, `Không tìm thấy outbox cho ${id}`);
				return;
			}
			const lines = [
				`${r.status === "completed" ? "✅" : "⛔"} ${id} — ${r.status}`,
				summarize(r.text, 3000),
			];
			if (r.transcript) lines.push(`transcript: ${r.transcript}`);
			if (r.nativeTranscript) lines.push(`session: ${r.nativeTranscript}`);
			await sendMessage(chatId, lines.join("\n"));
			return;
		}
		case "/abort": {
			await abortFlow(chatId);
			return;
		}
		case "/reset": {
			writeInbox(`cmd-reset-${Date.now()}.json`, {cmd: "reset"});
			await sendMessage(chatId, "🔄 Đã gửi yêu cầu reset session.");
			return;
		}
		case "/restart": {
			await restartFlow(chatId);
			return;
		}
		case "/log": {
			const n = Math.min(Math.max(Number(arg) || 10, 1), 50);
			await sendMessage(chatId, logText(n));
			return;
		}
		default: {
			await sendMessage(chatId, `Lệnh không hỗ trợ: ${cmd}. Dùng /help.`);
		}
	}
}

// ---------------------------------------------------------------------------
// Loops
// ---------------------------------------------------------------------------

let stopping = false;

async function pollLoop() {
	while (!stopping) {
		try {
			const updates = await tg(
				"getUpdates",
				{offset: relayState.offset || undefined, timeout: POLL_TIMEOUT, allowed_updates: ["message", "callback_query"]},
				POLL_TIMEOUT,
			);
			for (const update of updates ?? []) {
				relayState.offset = Math.max(relayState.offset ?? 0, (update.update_id ?? 0) + 1);
				if (update.callback_query) {
					const cq = update.callback_query;
					const chatId = String(cq.message?.chat?.id ?? cq.from?.id ?? "");
					await tg("answerCallbackQuery", {callback_query_id: cq.id}).catch(() => {});
					try {
						await handleCallback(chatId, String(cq.data ?? ""));
					} catch (err) {
						log("callback_failed", {data: String(cq.data ?? "").slice(0, 60), error: String(err)});
					}
					continue;
				}
				const msg = update.message;
				if (!msg || typeof msg.text !== "string") continue;
				try {
					await handleCommand(String(msg.chat?.id ?? ""), msg.text);
				} catch (err) {
					log("command_failed", {text: msg.text.slice(0, 100), error: String(err)});
				}
			}
			saveRelayState();
		} catch (err) {
			log("poll_failed", {error: String(err)});
			await new Promise((r) => setTimeout(r, 3000));
		}
	}
}

let lastStartReported = false;

function watchLoop() {
	if (stopping) return;
	try {
		scanReports();
		reportNewEvents();
		checkStuck();
		if (!lastStartReported) {
			lastStartReported = true;
			if (!QUIET_START) enqueueSend("🟢 telegram-relay đã khởi động.", BOT_KEYBOARD);
		}
	} catch (err) {
		log("watch_failed", {error: String(err)});
	}
}

if (!TOKEN) {
	console.error("telegram-relay: TELEGRAM_BOT_TOKEN is required");
	process.exit(2);
}

const BOT_COMMANDS = [
	{command: "menu", description: "Menu nút bấm"},
	{command: "ws", description: "Chọn thư mục làm việc (workspace)"},
	{command: "status", description: "Trạng thái bot + workspace"},
	{command: "tasks", description: "Inbox chờ + task gần đây"},
	{command: "result", description: "Kết quả task: /result <id>"},
	{command: "abort", description: "Huỷ task đang chạy"},
	{command: "reset", description: "Reset session"},
	{command: "restart", description: "Restart FreePi"},
	{command: "log", description: "Log bridge"},
	{command: "keyboard", description: "Ghim bàn phím nút menu"},
	{command: "help", description: "Trợ giúp"},
];

log("relay_start", {chats: CHAT_IDS.length, apiBase: API_BASE});
tg("setMyCommands", {commands: BOT_COMMANDS}).catch((err) =>
	log("set_commands_failed", {error: String(err)}),
);
const watcher = setInterval(watchLoop, WATCH_MS);
setTimeout(watchLoop, 100);

async function shutdown(signal) {
	if (stopping) return;
	stopping = true;
	clearInterval(watcher);
	saveRelayState();
	log("relay_stop", {signal});
	await sendChain.catch(() => {});
	process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

void pollLoop();

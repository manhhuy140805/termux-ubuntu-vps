/**
 * freepi-bridge — drive a long-lived FreePi session from scripts (gitless protocol,
 * no screen scraping).
 *
 * Protocol (all under FREEPI_BOT_DIR, default ~/.freepi-bot):
 *
 *   inbox/<name>.json     script → bridge   {"id":"task-42","prompt":"..."}
 *                       or                  {"cmd":"reset"} | {"cmd":"abort"}
 *   processing/           claimed inbox files (renamed atomically)
 *   outbox/<id>.json      bridge → script   result: status, text, usage, transcript paths
 *   error/<id>.json       task that could not be started (bad JSON, send error, ...)
 *   transcripts/<id>.json          bridge-collected transcript (text + tool calls, truncated)
 *   transcripts/<id>.session.jsonl full native FreePi session file copy
 *   ready.json            written on every session_start {sessionId, sessionFile, at, reason}
 *   state.json            {phase: "ready"|"busy"|"resetting", id?, at}
 *   heartbeat.json        rewritten every ~15s while the extension is loaded {at, phase, id}
 *   events.jsonl          append-only notifications for relays (e.g. ui_prompt_start when the
 *                         agent is blocked waiting for terminal input)
 *   bridge.log            one JSON line per event
 *
 * Behaviour:
 *   - One task at a time. A new prompt is injected with pi.sendUserMessage().
 *   - Assistant text and tool activity are collected from message_end events.
 *   - On agent_settled the result + transcripts are written, then (FREEPI_BOT_AUTO_RESET
 *     not "0") the bridge runs the /bot-reset extension command, which calls
 *     ctx.newSession(): every task runs in a fresh session, old sessions stay on disk.
 *   - The /bot-reset command is idempotent and can also be typed manually.
 *
 * Install: copy to ~/.free-pi/agent/extensions/freepi-bridge.ts (inside the Ubuntu PRoot),
 * then restart FreePi.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";

const ROOT = process.env.FREEPI_BOT_DIR || path.join(os.homedir(), ".freepi-bot");
const INBOX = path.join(ROOT, "inbox");
const PROCESSING = path.join(ROOT, "processing");
const OUTBOX = path.join(ROOT, "outbox");
const ERROR_DIR = path.join(ROOT, "error");
const TRANSCRIPTS = path.join(ROOT, "transcripts");
const READY_FILE = path.join(ROOT, "ready.json");
const STATE_FILE = path.join(ROOT, "state.json");
const HEARTBEAT_FILE = path.join(ROOT, "heartbeat.json");
const EVENTS_FILE = path.join(ROOT, "events.jsonl");
const LOG_FILE = path.join(ROOT, "bridge.log");
const HEARTBEAT_MS = Number(process.env.FREEPI_BOT_HEARTBEAT_MS || 15000);
const POLL_MS = Number(process.env.FREEPI_BOT_POLL_MS || 1000);
const AUTO_RESET = process.env.FREEPI_BOT_AUTO_RESET !== "0";
const MAX_FIELD = Number(process.env.FREEPI_BOT_MAX_FIELD || 4000);

type TranscriptEntry =
	| {type: "user"; text: string; at: string}
	| {type: "assistant"; text: string; toolCalls?: Array<{name: string; arguments: string}>; at: string}
	| {type: "toolResult"; toolName?: string; text: string; isError?: boolean; at: string};

interface ActiveTask {
	id: string;
	prompt: string;
	startedAt: string;
	entries: TranscriptEntry[];
	lastAssistantText: string;
}

function ensureDirs(): void {
	for (const dir of [ROOT, INBOX, PROCESSING, OUTBOX, ERROR_DIR, TRANSCRIPTS]) {
		fs.mkdirSync(dir, {recursive: true});
	}
}

function nowIso(): string {
	return new Date().toISOString();
}

function log(event: string, data: Record<string, unknown> = {}): void {
	try {
		fs.appendFileSync(LOG_FILE, `${JSON.stringify({at: nowIso(), event, ...data})}\n`);
	} catch {
		// Logging must never break the bridge.
	}
}

function writeJsonAtomic(file: string, value: unknown): void {
	const tmp = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n");
	fs.renameSync(tmp, file);
}

function writeState(phase: "ready" | "busy" | "resetting", id?: string): void {
	writeJsonAtomic(STATE_FILE, {phase, id: id ?? null, at: nowIso()});
}

function appendEvent(event: string, data: Record<string, unknown> = {}): void {
	try {
		fs.appendFileSync(EVENTS_FILE, `${JSON.stringify({at: nowIso(), event, ...data})}\n`);
	} catch {
		// Event durability must never break the bridge.
	}
}

// Shared across the extension factory so the heartbeat timer sees the live state.
let active: ActiveTask | undefined;
let awaitingReset = false;

function writeHeartbeat(): void {
	try {
		writeJsonAtomic(HEARTBEAT_FILE, {
			at: nowIso(),
			phase: active ? "busy" : awaitingReset ? "resetting" : "ready",
			id: active?.id ?? null,
		});
	} catch {
		// Best effort.
	}
}

function truncate(text: string, max = MAX_FIELD): string {
	if (text.length <= max) return text;
	return `${text.slice(0, max)}…[truncated ${text.length - max} chars]`;
}

function stringifyArgs(args: unknown): string {
	try {
		return truncate(JSON.stringify(args ?? {}));
	} catch {
		return truncate(String(args));
	}
}

function textOfContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (block && typeof block === "object" && (block as {type?: string}).type === "text") {
			const text = (block as {text?: unknown}).text;
			if (typeof text === "string") parts.push(text);
		}
	}
	return parts.join("\n");
}

function toolCallsOfContent(content: unknown): Array<{name: string; arguments: string}> {
	if (!Array.isArray(content)) return [];
	const calls: Array<{name: string; arguments: string}> = [];
	for (const block of content) {
		if (block && typeof block === "object" && (block as {type?: string}).type === "toolCall") {
			const name = String((block as {name?: unknown}).name ?? "tool");
			calls.push({name, arguments: stringifyArgs((block as {arguments?: unknown}).arguments)});
		}
	}
	return calls;
}

function listInbox(): string[] {
	try {
		return fs
			.readdirSync(INBOX)
			.filter((name) => name.endsWith(".json") && !name.startsWith("."))
			.sort();
	} catch {
		return [];
	}
}

export default function freepiBridgeExtension(pi: ExtensionAPI) {
	let pollTimer: ReturnType<typeof setInterval> | undefined;
	let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
	let latestCtx: ExtensionContext | undefined;
	active = undefined;
	awaitingReset = false;

	function recordMessage(message: {role?: string; content?: unknown; toolName?: string; isError?: boolean}): void {
		if (!active) return;
		if (message.role === "assistant") {
			const text = textOfContent(message.content);
			const toolCalls = toolCallsOfContent(message.content);
			const entry: TranscriptEntry = {type: "assistant", text, at: nowIso()};
			if (toolCalls.length > 0) entry.toolCalls = toolCalls;
			active.entries.push(entry);
			if (text.trim() !== "") active.lastAssistantText = text;
			return;
		}
		if (message.role === "toolResult") {
			active.entries.push({
				type: "toolResult",
				toolName: message.toolName,
				text: truncate(textOfContent(message.content)),
				isError: message.isError === true,
				at: nowIso(),
			});
		}
		// user + custom messages are not recorded again: the task prompt is already
		// recorded when the task starts, and reset commands never reach the model.
	}

	function requestReset(reason: string): void {
		if (awaitingReset) return;
		awaitingReset = true;
		writeState("resetting", active?.id);
		log("reset_requested", {reason});
		try {
			// Dispatches the extension command registered below (no LLM turn).
			pi.sendUserMessage("/bot-reset", {expandPromptTemplates: true});
		} catch (err) {
			awaitingReset = false;
			log("reset_failed", {reason, error: String(err)});
		}
	}

	function finishTask(aborted: boolean): void {
		const task = active;
		if (!task) return;
		active = undefined;
		const finishedAt = nowIso();
		const sessionId = latestCtx?.sessionManager?.getSessionId?.();
		const sessionFile = latestCtx?.sessionManager?.getSessionFile?.();
		const usage = latestCtx?.getContextUsage?.() ?? null;

		let nativeTranscript: string | undefined;
		if (sessionFile) {
			try {
				const target = path.join(TRANSCRIPTS, `${task.id}.session.jsonl`);
				fs.copyFileSync(sessionFile, target);
				nativeTranscript = target;
			} catch (err) {
				log("transcript_copy_failed", {id: task.id, error: String(err)});
			}
		}
		let collectedTranscript: string | undefined;
		try {
			collectedTranscript = path.join(TRANSCRIPTS, `${task.id}.json`);
			fs.writeFileSync(collectedTranscript, JSON.stringify({id: task.id, entries: task.entries}, null, 2) + "\n");
		} catch (err) {
			log("transcript_write_failed", {id: task.id, error: String(err)});
		}

		writeJsonAtomic(path.join(OUTBOX, `${task.id}.json`), {
			id: task.id,
			status: aborted ? "aborted" : "completed",
			text: task.lastAssistantText,
			usage,
			sessionId: sessionId ?? null,
			sessionFile: sessionFile ?? null,
			transcript: collectedTranscript ?? null,
			nativeTranscript: nativeTranscript ?? null,
			startedAt: task.startedAt,
			finishedAt,
		});
		log("task_finished", {id: task.id, status: aborted ? "aborted" : "completed", usage});

		if (AUTO_RESET) requestReset("task finished");
		else writeState("ready");
	}

	function startTask(id: string, prompt: string): void {
		active = {
			id,
			prompt,
			startedAt: nowIso(),
			entries: [{type: "user", text: prompt, at: nowIso()}],
			lastAssistantText: "",
		};
		writeState("busy", id);
		log("task_started", {id});
		try {
			pi.sendUserMessage(prompt);
		} catch (err) {
			active = undefined;
			writeJsonAtomic(path.join(ERROR_DIR, `${id}.json`), {id, error: String(err), at: nowIso()});
			log("task_send_failed", {id, error: String(err)});
			writeState("ready");
		}
	}

	function handleCommand(cmd: string, file: string): void {
		log("cmd_received", {cmd, file});
		if (cmd === "reset") {
			requestReset("inbox cmd");
			return;
		}
		if (cmd === "abort") {
			try {
				latestCtx?.abort?.();
				log("abort_requested", {});
			} catch (err) {
				log("abort_failed", {error: String(err)});
			}
			return;
		}
		log("cmd_unknown", {cmd});
	}

	function poll(): void {
		if (active || awaitingReset) return;
		const pending = listInbox();
		if (pending.length === 0) return;

		const name = pending[0];
		const from = path.join(INBOX, name);
		const claimed = path.join(PROCESSING, name);
		try {
			fs.renameSync(from, claimed);
		} catch {
			return; // Another poll or a manual reader raced us; retry next tick.
		}

		let payload: {id?: unknown; prompt?: unknown; cmd?: unknown};
		try {
			payload = JSON.parse(fs.readFileSync(claimed, "utf8"));
		} catch (err) {
			const id = path.basename(name, ".json");
			writeJsonAtomic(path.join(ERROR_DIR, `${id}.json`), {id, error: `invalid JSON: ${String(err)}`, at: nowIso()});
			log("inbox_invalid_json", {file: name});
			return;
		}

		if (typeof payload.cmd === "string") {
			handleCommand(payload.cmd, claimed);
			return;
		}
		const id = typeof payload.id === "string" && payload.id.trim() !== "" ? payload.id.trim() : "";
		const prompt = typeof payload.prompt === "string" ? payload.prompt : "";
		if (id === "" || prompt.trim() === "") {
			const errId = id || path.basename(name, ".json");
			writeJsonAtomic(path.join(ERROR_DIR, `${errId}.json`), {
				id: errId,
				error: "inbox task needs non-empty string fields: id and prompt",
				at: nowIso(),
			});
			log("inbox_invalid_task", {file: name});
			return;
		}
		startTask(id, prompt);
	}

	pi.on("session_start", async (event, ctx) => {
		ensureDirs();
		latestCtx = ctx;
		const wasResetting = awaitingReset;
		awaitingReset = false;
		const sessionId = ctx.sessionManager?.getSessionId?.() ?? null;
		const sessionFile = ctx.sessionManager?.getSessionFile?.() ?? null;
		writeJsonAtomic(READY_FILE, {sessionId, sessionFile, at: nowIso(), reason: event?.reason ?? "startup"});
		writeState("ready");
		log("session_start", {reason: event?.reason ?? "startup", sessionId, reset: wasResetting});
		if (pollTimer !== undefined) clearInterval(pollTimer);
		pollTimer = setInterval(poll, POLL_MS);
		if (heartbeatTimer !== undefined) clearInterval(heartbeatTimer);
		writeHeartbeat();
		heartbeatTimer = setInterval(writeHeartbeat, HEARTBEAT_MS);
	});

	pi.on("session_shutdown", async () => {
		if (pollTimer !== undefined) clearInterval(pollTimer);
		pollTimer = undefined;
		if (heartbeatTimer !== undefined) clearInterval(heartbeatTimer);
		heartbeatTimer = undefined;
	});

	pi.on("ui_prompt_start", async (event) => {
		// The agent is blocked on a terminal prompt nobody is watching; relays
		// (e.g. Telegram) turn this into a "blocked" report.
		appendEvent("ui_prompt_start", {
			id: active?.id ?? null,
			kind: (event as {kind?: string})?.kind ?? null,
			title: (event as {title?: string})?.title ?? null,
		});
		log("ui_prompt_start", {id: active?.id ?? null, kind: (event as {kind?: string})?.kind ?? null});
	});

	pi.on("message_end", async (event) => {
		recordMessage(event.message as {role?: string; content?: unknown; toolName?: string; isError?: boolean});
	});

	pi.on("agent_settled", async (event, ctx) => {
		latestCtx = ctx;
		finishTask(event?.aborted === true);
	});

	pi.on("session_compact", async () => {
		log("session_compact", {id: active?.id ?? null});
	});

	pi.registerCommand("bot-reset", {
		description: "Start a fresh session for the next freepi-bridge task",
		handler: async (_args, ctx: ExtensionCommandContext) => {
			try {
				const result = await ctx.newSession();
				log("new_session", {cancelled: result?.cancelled === true});
			} catch (err) {
				log("new_session_failed", {error: String(err)});
			}
		},
	});

	pi.registerCommand("bot-status", {
		description: "Show freepi-bridge state",
		handler: async (_args, ctx) => {
			const usage = ctx.getContextUsage?.();
			const text = [
				`phase: ${active ? `busy (${active.id})` : awaitingReset ? "resetting" : "ready"}`,
				`context: ${usage?.percent ?? "?"}%`,
				`root: ${ROOT}`,
				`inbox: ${listInbox().length} pending`,
			].join(" · ");
			ctx.ui?.notify?.(text, "info");
		},
	});
}

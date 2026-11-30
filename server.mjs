#!/usr/bin/env node
/**
 * pi Web UI — a local web front end for the Pi coding agent SDK.
 *
 * Run:  npm start [-- --cwd /path/to/project --port 3141]
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import express from "express";
import {
	createAgentSession,
	ModelRuntime,
	SessionManager,
	VERSION,
} from "@earendil-works/pi-coding-agent";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// CLI arguments
// ---------------------------------------------------------------------------

function parseArgs(argv) {
	const opts = { port: 3141, host: "127.0.0.1", cwd: process.cwd(), open: false };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		const next = () => {
			const value = argv[++i];
			if (value === undefined) die(`Missing value for ${arg}`);
			return value;
		};
		switch (arg) {
			case "--port":
			case "-p":
				opts.port = Number.parseInt(next(), 10);
				break;
			case "--host":
				opts.host = next();
				break;
			case "--cwd":
			case "-C":
				opts.cwd = next();
				break;
			case "--open":
				opts.open = true;
				break;
			case "--help":
			case "-h":
				console.log(`pi web — web UI for the Pi coding agent

Usage: piguin [options]          (or: npm start -- [options])

Options:
  -p, --port <port>   Port to listen on (default: 3141)
      --host <host>   Host/interface to bind (default: 127.0.0.1)
  -C, --cwd <dir>     Workspace directory (default: current directory)
      --open          Open the UI in your browser
  -h, --help          Show this help`);
				process.exit(0);
			default:
				die(`Unknown option: ${arg}`);
		}
	}
	if (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535) die("Invalid port");
	return opts;
}

function die(message) {
	console.error(`pi web: ${message}`);
	process.exit(1);
}

const opts = parseArgs(process.argv.slice(2));
let CWD = path.resolve(opts.cwd);
if (!fs.existsSync(CWD) || !fs.statSync(CWD).isDirectory()) die(`Workspace is not a directory: ${CWD}`);

// ---------------------------------------------------------------------------
// Pi model runtime + model catalog
// ---------------------------------------------------------------------------

const modelRuntime = await ModelRuntime.create();

let modelsCache = { at: 0, list: [], error: undefined };
const MODELS_TTL = 10_000;

async function getModels() {
	if (Date.now() - modelsCache.at < MODELS_TTL) return modelsCache;
	try {
		const available = await modelRuntime.getAvailable();
		const list = available
			.filter((m) => !m.type || m.type === "chat")
			.map((m) => ({
				provider: m.provider,
				id: m.id,
				name: m.name || m.id,
				reasoning: Boolean(m.reasoning),
				contextWindow: m.contextWindow,
				maxTokens: m.maxTokens,
			}))
			.sort((a, b) => a.provider.localeCompare(b.provider) || a.name.localeCompare(b.name));
		modelsCache = { at: Date.now(), list, error: undefined };
	} catch (error) {
		modelsCache = { at: Date.now(), list: [], error: errorMessage(error) };
	}
	return modelsCache;
}

function modelInfo(model) {
	if (!model) return null;
	return {
		provider: model.provider,
		id: model.id,
		name: model.name || model.id,
		reasoning: Boolean(model.reasoning),
		contextWindow: model.contextWindow,
		maxTokens: model.maxTokens,
	};
}

// ---------------------------------------------------------------------------
// Session registry
// ---------------------------------------------------------------------------

/** @type {Map<string, SessionRecord>} */
const sessions = new Map();

class HttpError extends Error {
	constructor(status, message) {
		super(message);
		this.status = status;
	}
}

function errorMessage(error) {
	return error instanceof Error ? error.message : String(error);
}

function expandHome(input) {
	if (input === "~") return os.homedir();
	if (input.startsWith("~/") || input.startsWith("~\\")) return path.join(os.homedir(), input.slice(2));
	return input;
}

/** Longest common prefix of a list of names, compared case-insensitively. */
function commonPrefixOf(names) {
	if (names.length === 0) return "";
	let prefix = names[0];
	for (let i = 1; i < names.length && prefix; i++) {
		const other = names[i];
		let j = 0;
		while (j < prefix.length && j < other.length && prefix[j].toLowerCase() === other[j].toLowerCase()) j++;
		prefix = prefix.slice(0, j);
	}
	return prefix;
}

/** Resolve a user-typed path (relative, absolute or ~-prefixed) to an absolute directory. */
function resolveWorkspacePath(input) {
	const expanded = expandHome(input === "" ? "." : input);
	return path.resolve(CWD, expanded);
}

async function listStoredSessions() {
	try {
		const infos = await SessionManager.list(CWD);
		return infos.map((info) => ({
			id: info.id,
			path: info.path,
			name: info.name ?? null,
			cwd: info.cwd,
			created: info.created?.toISOString?.() ?? null,
			modified: info.modified?.toISOString?.() ?? null,
			messageCount: info.messageCount,
			firstMessage: info.firstMessage?.slice(0, 300) ?? "",
		}));
	} catch (error) {
		console.error("[pi-web] Failed to list sessions:", errorMessage(error));
		return [];
	}
}

async function resolveSessionPath(sessionPathOrId) {
	const stored = await listStoredSessions();
	const match = stored.find((s) => s.path === sessionPathOrId || s.id === sessionPathOrId);
	if (!match) throw new HttpError(404, "Session not found");
	return match.path;
}

async function createSessionRecord({ sessionPath } = {}) {
	let manager;
	let path = null;
	if (sessionPath) {
		path = await resolveSessionPath(sessionPath);
		// Never open two AgentSessions on the same JSONL file: they would both append to it.
		for (const existing of sessions.values()) {
			if (existing.session.sessionFile === path) return existing;
		}
		manager = SessionManager.open(path);
	} else {
		manager = SessionManager.create(CWD);
	}

	const { session, modelFallbackMessage } = await createAgentSession({
		cwd: CWD,
		modelRuntime,
		sessionManager: manager,
	});

	const record = {
		key: crypto.randomUUID(),
		session,
		clients: new Set(),
		createdAt: Date.now(),
		lastActivity: Date.now(),
		unsubscribe: undefined,
	};
	sessions.set(record.key, record);

	record.unsubscribe = subscribeSession(record, session);
	await bindSessionExtensions(session);
	record.fallbackMessage = modelFallbackMessage;
	return record;
}

// `AgentSession` events carry the cumulative partial message (and the nested
// assistant event carries another cumulative `partial` snapshot). Sending those
// on every token makes the SSE stream O(n²). Keep only the delta fields that the
// browser needs to reconstruct the live message, mirroring pi's RPC wire format.
function wireMessageUpdate(event) {
	const update = event.assistantMessageEvent;
	if (!update) return null;
	const wire = { type: update.type };
	for (const key of ["contentIndex", "delta", "content", "reason"]) {
		if (update[key] !== undefined) wire[key] = update[key];
	}

	if (update.type === "toolcall_end" && update.toolCall) {
		wire.toolCall = update.toolCall;
		wire.id = update.toolCall.id;
		wire.toolName = update.toolCall.name;
	}
	if (update.type === "toolcall_start" || update.type === "toolcall_delta") {
		const content = update.partial?.content;
		const block = Array.isArray(content) ? content[update.contentIndex] : undefined;
		if (block?.type === "toolCall") {
			wire.id = block.id;
			wire.toolName = block.name;
			if (update.type === "toolcall_start" && block.arguments) wire.arguments = block.arguments;
		}
	}

	return {
		type: "message_update",
		usage: event.usage,
		messageTimestamp: event.message?.timestamp,
		assistantMessageEvent: wire,
	};
}

function subscribeSession(record, session) {
	return session.subscribe((event) => {
		record.lastActivity = Date.now();
		if ((event.type === "message_start" || event.type === "message_end") && event.message?.role === "system") {
			return;
		}
		if (event.type === "entry_appended" && event.entry?.message?.role === "system") {
			return;
		}
		if (event.type === "message_update") {
			const wire = wireMessageUpdate(event);
			if (wire) broadcast(record, { type: "event", event: wire });
			return;
		}
		// `agent_end` carries the whole transcript, including the system prompt and tool declarations.
		// The client refreshes authoritative state on settle, so skip the bulk.
		if (event.type === "agent_end") {
			broadcast(record, { type: "event", event: { ...event, messages: [] } });
			return;
		}
		broadcast(record, { type: "event", event });
	});
}

async function bindSessionExtensions(session) {
	try {
		await session.bindExtensions({
			mode: "rpc",
			onError: (error) => console.error(`[extension] ${error.extensionPath} ${error.event}: ${error.error}`),
		});
	} catch (error) {
		console.error("[pi-web] Failed to bind extensions:", errorMessage(error));
	}
}

/** Swap the AgentSession behind a record to another session file (clone / fork). */
async function replaceSession(record, sessionPath) {
	const manager = SessionManager.open(sessionPath);
	const { session, modelFallbackMessage } = await createAgentSession({
		cwd: CWD,
		modelRuntime,
		sessionManager: manager,
	});

	const previous = record.session;
	record.unsubscribe?.();
	record.session = session;
	record.fallbackMessage = modelFallbackMessage;
	record.unsubscribe = subscribeSession(record, session);
	await bindSessionExtensions(session);
	try {
		previous.dispose();
	} catch (error) {
		console.error("[pi-web] Session dispose failed:", errorMessage(error));
	}
	broadcast(record, { type: "snapshot", state: serializeState(record) });
	return record;
}

function entryPreview(entry) {
	if (entry.type === "message") {
		const content = entry.message?.content;
		const blocks = Array.isArray(content) ? content : [];
		const text = blocks
			.filter((block) => block?.type === "text")
			.map((block) => block.text)
			.join("\n")
			.trim();
		if (text) return text;
		const call = blocks.find((block) => block?.type === "toolCall");
		if (call) {
			const command = call.arguments?.command;
			const detail = typeof command === "string" ? command : JSON.stringify(call.arguments ?? {});
			return `${call.name} ${detail}`.trim();
		}
		if (blocks.some((block) => block?.type === "image")) return "(image)";
		return "";
	}
	switch (entry.type) {
		case "model_change":
			return `${entry.provider}/${entry.modelId}`;
		case "thinking_level_change":
			return `thinking: ${entry.thinkingLevel}`;
		case "compaction":
			return entry.summary ?? "compaction";
		case "branch_summary":
			return entry.summary ?? "branch summary";
		case "custom_message":
			return entry.customType ?? "custom message";
		case "custom":
			return entry.customType ?? "custom";
		case "session_info":
			return entry.name ?? "session name";
		case "label":
			return entry.label ?? "";
		case "context_edit":
			return "context edit";
		default:
			return entry.type ?? "";
	}
}

function serializeTreeNode(node, branchIds) {
	const entry = node.entry;
	return {
		id: entry.id,
		type: entry.type,
		role: entry.type === "message" ? (entry.message?.role ?? null) : null,
		timestamp: entry.timestamp ?? null,
		preview: String(entryPreview(entry) ?? "").slice(0, 300),
		label: node.label ?? null,
		active: branchIds.has(entry.id),
		children: (node.children ?? []).map((child) => serializeTreeNode(child, branchIds)),
	};
}

function getRecord(req) {
	const record = sessions.get(req.params.key);
	if (!record) throw new HttpError(404, "Session is not open");
	record.lastActivity = Date.now();
	return record;
}

function serializeState(record) {
	const session = record.session;
	let stats;
	try {
		stats = session.getSessionStats();
	} catch {
		stats = null;
	}
	let thinkingLevels = [];
	try {
		thinkingLevels = session.getAvailableThinkingLevels();
	} catch {
		thinkingLevels = [];
	}
	return {
		key: record.key,
		cwd: CWD,
		sessionId: session.sessionId,
		sessionFile: session.sessionFile ?? null,
		sessionName: session.sessionName ?? null,
		model: modelInfo(session.model),
		thinkingLevel: session.thinkingLevel,
		thinkingLevels,
		messages: session.messages.filter((message) => message.role !== "system"),
		tools: session.getActiveToolNames(),
		stats,
		isStreaming: session.isStreaming,
		isCompacting: session.isCompacting,
		isRetrying: session.isRetrying,
		pending: {
			steering: [...session.getSteeringMessages()],
			followUp: [...session.getFollowUpMessages()],
		},
		fallbackMessage: record.fallbackMessage ?? null,
	};
}

function broadcast(record, payload) {
	if (record.clients.size === 0) return;
	const frame = `data: ${JSON.stringify(payload)}\n\n`;
	for (const client of record.clients) {
		try {
			client.write(frame);
		} catch {
			// The close handler removes dead clients.
		}
	}
}

function closeRecord(record) {
	record.unsubscribe?.();
	for (const client of record.clients) {
		try {
			client.end();
		} catch {
			// ignore
		}
	}
	record.clients.clear();
	try {
		record.session.dispose();
	} catch (error) {
		console.error("[pi-web] Session dispose failed:", errorMessage(error));
	}
	sessions.delete(record.key);
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "100mb" }));
app.use((req, res, next) => {
	res.setHeader(
		"Content-Security-Policy",
		"default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; font-src 'self' data:; base-uri 'none'; form-action 'self'",
	);
	res.setHeader("X-Content-Type-Options", "nosniff");
	res.setHeader("Referrer-Policy", "no-referrer");
	next();
});

const wrap = (handler) => (req, res, next) => {
	Promise.resolve(handler(req, res, next)).catch((error) => {
		const status = error instanceof HttpError ? error.status : 500;
		if (status >= 500) console.error(`[pi-web] ${req.method} ${req.originalUrl}:`, error);
		if (!res.headersSent) res.status(status).json({ error: errorMessage(error) });
	});
};

app.get("/api/bootstrap", wrap(async (_req, res) => {
	const models = await getModels();
	res.json({
		version: VERSION,
		cwd: CWD,
		sessionDir: SessionManager.create(CWD).getSessionDir(),
		models: models.list,
		modelsError: models.error ?? null,
		sessions: await listStoredSessions(),
	});
}));

app.get("/api/sessions", wrap(async (_req, res) => {
	res.json({ sessions: await listStoredSessions() });
}));

app.post("/api/sessions", wrap(async (req, res) => {
	const sessionPath = typeof req.body?.sessionPath === "string" ? req.body.sessionPath : undefined;
	const record = await createSessionRecord({ sessionPath });
	res.json(serializeState(record));
}));

app.get("/api/sessions/:key", wrap(async (req, res) => {
	res.json(serializeState(getRecord(req)));
}));

app.delete("/api/sessions/:key", wrap(async (req, res) => {
	closeRecord(getRecord(req));
	res.status(204).end();
}));

// Server-sent events: one stream per open session.
app.get("/api/sessions/:key/events", (req, res) => {
	let record;
	try {
		record = getRecord(req);
	} catch (error) {
		res.status(error.status ?? 500).json({ error: errorMessage(error) });
		return;
	}

	res.writeHead(200, {
		"Content-Type": "text/event-stream; charset=utf-8",
		"Cache-Control": "no-cache, no-transform",
		Connection: "keep-alive",
		"X-Accel-Buffering": "no",
	});
	record.lastActivity = Date.now();
	res.write("retry: 2000\n\n");
	res.write(`data: ${JSON.stringify({ type: "snapshot", state: serializeState(record) })}\n\n`);
	record.clients.add(res);

	const heartbeat = setInterval(() => {
		try {
			res.write(": ping\n\n");
		} catch {
			// closed
		}
	}, 15_000);

	req.on("close", () => {
		clearInterval(heartbeat);
		record.clients.delete(res);
	});
});

app.post("/api/sessions/:key/prompt", wrap(async (req, res) => {
	const record = getRecord(req);
	const session = record.session;
	const message = req.body?.message;
	if (typeof message !== "string" || message.trim() === "") {
		throw new HttpError(400, "Message is required");
	}

	/** @type {import("@earendil-works/pi-coding-agent").PromptOptions} */
	const promptOptions = {};
	const images = req.body?.images;
	if (Array.isArray(images) && images.length > 0) {
		promptOptions.images = images.map((image) => {
			if (!image || typeof image !== "object") throw new HttpError(400, "Invalid image");
			const { data, mimeType } = image;
			if (typeof data !== "string" || typeof mimeType !== "string" || !/^image\/(png|jpeg|webp|gif|bmp)$/.test(mimeType)) {
				throw new HttpError(400, "Invalid image data");
			}
			return { type: "image", data, mimeType };
		});
	}
	if (session.isStreaming) {
		promptOptions.streamingBehavior = req.body?.streamingBehavior === "steer" ? "steer" : "followUp";
	}

	let replied = false;
	const reply = (payload) => {
		if (replied) return;
		replied = true;
		if (!res.headersSent) res.json(payload);
	};
	promptOptions.preflightResult = (disposition) => reply({ ok: true, disposition });

	session
		.prompt(message, promptOptions)
		.then(() => reply({ ok: true, disposition: "finished" }))
		.catch((error) => {
			console.error("[pi-web] Prompt failed:", errorMessage(error));
			reply({ ok: false, error: errorMessage(error) });
		});
}));

app.post("/api/sessions/:key/steer", wrap(async (req, res) => {
	const record = getRecord(req);
	const message = req.body?.message;
	if (typeof message !== "string" || message.trim() === "") throw new HttpError(400, "Message is required");
	const disposition = await record.session.steer(message);
	res.json({ ok: true, disposition });
}));

app.post("/api/sessions/:key/abort", wrap(async (req, res) => {
	const record = getRecord(req);
	record.session.abortRetry();
	record.session.abortCompaction();
	await record.session.abort();
	res.json({ ok: true });
}));

app.post("/api/sessions/:key/model", wrap(async (req, res) => {
	const record = getRecord(req);
	const { provider, id } = req.body ?? {};
	if (typeof provider !== "string" || typeof id !== "string") throw new HttpError(400, "provider and id are required");
	const models = await getModels();
	if (!models.list.some((m) => m.provider === provider && m.id === id)) {
		throw new HttpError(404, "Model is not available");
	}
	const model = modelRuntime.getModel(provider, id);
	if (!model) throw new HttpError(404, "Model not found");
	try {
		await record.session.setModel(model);
	} catch (error) {
		throw new HttpError(400, errorMessage(error));
	}
	res.json(serializeState(record));
}));

app.post("/api/sessions/:key/thinking", wrap(async (req, res) => {
	const record = getRecord(req);
	const level = req.body?.level;
	if (typeof level !== "string") throw new HttpError(400, "level is required");
	const allowed = record.session.getAvailableThinkingLevels();
	if (!allowed.includes(level)) throw new HttpError(400, `Unsupported thinking level: ${level}`);
	record.session.setThinkingLevel(level);
	res.json(serializeState(record));
}));

app.post("/api/sessions/:key/compact", wrap(async (req, res) => {
	const record = getRecord(req);
	const instructions = typeof req.body?.instructions === "string" ? req.body.instructions : undefined;
	try {
		await record.session.compact(instructions);
		res.json(serializeState(record));
	} catch (error) {
		throw new HttpError(400, errorMessage(error));
	}
}));

app.post("/api/sessions/:key/name", wrap(async (req, res) => {
	const record = getRecord(req);
	const name = req.body?.name;
	if (typeof name !== "string") throw new HttpError(400, "name is required");
	record.session.setSessionName(name.trim().slice(0, 120));
	res.json(serializeState(record));
}));

app.post("/api/sessions/:key/clone", wrap(async (req, res) => {
	const record = getRecord(req);
	const session = record.session;
	if (session.isStreaming || session.isCompacting || session.isRetrying) {
		throw new HttpError(409, "Wait for the current run to finish before cloning");
	}
	const manager = session.sessionManager;
	const leafId = manager.getLeafId();
	const sessionFile = manager.getSessionFile();
	if (!leafId || !sessionFile || !fs.existsSync(sessionFile)) {
		throw new HttpError(400, "Send a message before cloning this session");
	}
	let clonedPath;
	try {
		const source = SessionManager.open(sessionFile, manager.getSessionDir());
		clonedPath = source.createBranchedSession(leafId);
	} catch (error) {
		throw new HttpError(400, errorMessage(error));
	}
	if (!clonedPath) throw new HttpError(500, "Failed to create the cloned session");
	await replaceSession(record, clonedPath);
	res.json(serializeState(record));
}));

app.get("/api/sessions/:key/tree", wrap(async (req, res) => {
	const record = getRecord(req);
	const manager = record.session.sessionManager;
	const leafId = manager.getLeafId();
	const branchIds = new Set((manager.getBranch() ?? []).map((entry) => entry.id));
	const nodes = manager.getTree().map((node) => serializeTreeNode(node, branchIds));
	res.json({
		sessionId: manager.getSessionId(),
		leafId,
		nodes,
	});
}));

app.post("/api/sessions/:key/tree/navigate", wrap(async (req, res) => {
	const record = getRecord(req);
	const session = record.session;
	const entryId = req.body?.entryId;
	if (typeof entryId !== "string" || entryId === "") throw new HttpError(400, "entryId is required");
	const summarize = Boolean(req.body?.summarize);
	let result;
	try {
		result = await session.navigateTree(entryId, summarize ? { summarize: true } : undefined);
	} catch (error) {
		throw new HttpError(400, errorMessage(error));
	}
	if (result.cancelled) throw new HttpError(409, "Tree navigation was cancelled");
	broadcast(record, { type: "snapshot", state: serializeState(record) });
	res.json({ ...serializeState(record), editorText: result.editorText ?? null });
}));

app.post("/api/workspace", wrap(async (req, res) => {
	const requested = typeof req.body?.cwd === "string" ? req.body.cwd.trim() : "";
	if (!requested) throw new HttpError(400, "cwd is required");
	const resolved = resolveWorkspacePath(requested);
	let stat;
	try {
		stat = fs.statSync(resolved);
	} catch {
		throw new HttpError(400, `Directory not found: ${resolved}`);
	}
	if (!stat.isDirectory()) throw new HttpError(400, `Not a directory: ${resolved}`);
	try {
		fs.accessSync(resolved, fs.constants.R_OK | fs.constants.X_OK);
	} catch {
		throw new HttpError(400, `Directory is not readable: ${resolved}`);
	}

	const changed = resolved !== CWD;
	if (changed) {
		// Open sessions belong to the previous workspace; their files stay on disk.
		for (const record of [...sessions.values()]) closeRecord(record);
		CWD = resolved;
		console.log(`[pi-web] workspace changed to ${CWD}`);
	}

	const sessionDir = SessionManager.create(CWD).getSessionDir();
	res.json({
		cwd: CWD,
		sessionDir,
		changed,
		sessions: await listStoredSessions(),
	});
}));

// Directory completion for the workspace picker. The raw (unresolved) path style is echoed back
// so relative paths and ~ keep working when a suggestion is accepted.
app.get("/api/workspace/complete", wrap(async (req, res) => {
	const raw = typeof req.query.path === "string" ? req.query.path : "";
	const lastSep = Math.max(raw.lastIndexOf("/"), process.platform === "win32" ? raw.lastIndexOf("\\") : -1);
	let base = raw.slice(0, lastSep + 1);
	let needle = raw.slice(lastSep + 1);
	if (raw === "~") {
		base = "~/";
		needle = "";
	}

	const dir = resolveWorkspacePath(base);
	const payload = { dir, base, prefix: needle, total: 0, commonPrefix: "", entries: [] };
	let dirents;
	try {
		if (!fs.statSync(dir).isDirectory()) throw new Error("not a directory");
		fs.accessSync(dir, fs.constants.R_OK | fs.constants.X_OK);
		dirents = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		res.json(payload);
		return;
	}

	const showHidden = needle.startsWith(".");
	const names = [];
	for (const dirent of dirents) {
		const name = dirent.name;
		if (!showHidden && name.startsWith(".")) continue;
		let isDir = dirent.isDirectory();
		if (!isDir && dirent.isSymbolicLink()) {
			try {
				isDir = fs.statSync(path.join(dir, name)).isDirectory();
			} catch {
				isDir = false;
			}
		}
		if (isDir) names.push(name);
	}
	names.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));

	let matches = names.filter((name) => name.startsWith(needle));
	if (needle && matches.length === 0) {
		const lower = needle.toLowerCase();
		matches = names.filter((name) => name.toLowerCase().startsWith(lower));
	}

	res.json({
		dir,
		base,
		prefix: needle,
		total: matches.length,
		commonPrefix: commonPrefixOf(matches),
		entries: matches.slice(0, 200).map((name) => ({ name, path: base + name })),
	});
}));

app.post("/api/sessions/delete", wrap(async (req, res) => {
	const sessionPath = typeof req.body?.sessionPath === "string" ? req.body.sessionPath : "";
	if (!sessionPath) throw new HttpError(400, "sessionPath is required");
	const stored = await listStoredSessions();
	const match = stored.find((session) => session.path === sessionPath);
	if (!match) throw new HttpError(404, "Session not found in this workspace");

	const openRecords = [...sessions.values()].filter((record) => record.session.sessionFile === match.path);
	if (openRecords.some((record) => record.session.isStreaming)) {
		throw new HttpError(409, "Stop the current run before deleting this session");
	}
	for (const record of openRecords) closeRecord(record);
	try {
		fs.unlinkSync(match.path);
	} catch (error) {
		throw new HttpError(400, errorMessage(error));
	}
	res.json({ ok: true, sessions: await listStoredSessions() });
}));

app.get("/api/sessions/:key/export", wrap(async (req, res) => {
	const record = getRecord(req);
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-export-"));
	const file = path.join(dir, "session.html");
	try {
		await record.session.exportToHtml(file);
	} catch (error) {
		throw new HttpError(400, errorMessage(error));
	}
	const name = `${(record.session.sessionName || "pi-session").replace(/[^\w.-]+/g, "-")}.html`;
	res.download(file, name, () => {
		fs.rm(dir, { recursive: true, force: true }, () => {});
	});
}));

// ---------------------------------------------------------------------------
// Static assets
// ---------------------------------------------------------------------------

const publicDir = path.join(__dirname, "public");
app.use(express.static(publicDir, { extensions: ["html"] }));

const vendor = {
	"/vendor/marked.esm.js": "node_modules/marked/lib/marked.esm.js",
	"/vendor/purify.es.mjs": "node_modules/dompurify/dist/purify.es.mjs",
};
for (const [route, file] of Object.entries(vendor)) {
	app.get(route, (_req, res) => res.sendFile(file, { root: __dirname }));
}

app.use((req, res) => {
	if (req.path.startsWith("/api/")) {
		res.status(404).json({ error: "Not found" });
		return;
	}
	res.sendFile("index.html", { root: publicDir });
});

// Release idle sessions that no browser is watching. The conversation stays on disk and can be
// reopened from the sidebar.
const IDLE_TIMEOUT_MS = 10 * 60_000;
const sweeper = setInterval(() => {
	for (const record of [...sessions.values()]) {
		if (record.clients.size > 0) continue;
		if (!record.session.isIdle) continue;
		if (Date.now() - record.lastActivity < IDLE_TIMEOUT_MS) continue;
		closeRecord(record);
	}
}, 60_000);
sweeper.unref();

// ---------------------------------------------------------------------------
// Listen + shutdown
// ---------------------------------------------------------------------------

const server = app.listen(opts.port, opts.host, () => {
	const displayHost = opts.host === "0.0.0.0" || opts.host === "::" ? "localhost" : opts.host;
	const url = `http://${displayHost}:${opts.port}/`;
	console.log("");
	console.log("  π  pi web");
	console.log(`     ${url}`);
	console.log(`     workspace: ${CWD}`);
	if (opts.host !== "127.0.0.1" && opts.host !== "localhost" && opts.host !== "::1") {
		console.log("     warning: listening on a non-loopback interface; anyone who can reach this port can use the agent.");
	}
	console.log("");
	if (opts.open) {
		const command =
			process.platform === "darwin" ? "open" : process.platform === "win32" ? "start" : "xdg-open";
		import("node:child_process")
			.then(({ spawn }) => spawn(command, [url], { stdio: "ignore", detached: true }).unref())
			.catch(() => {});
	}
});

server.on("error", (error) => {
	if (error.code === "EADDRINUSE") die(`Port ${opts.port} is already in use. Try --port <port>.`);
	die(errorMessage(error));
});

let shuttingDown = false;
async function shutdown(signal) {
	if (shuttingDown) process.exit(1);
	shuttingDown = true;
	console.log(`\n${signal} received, shutting down...`);
	server.close();
	for (const record of [...sessions.values()]) closeRecord(record);
	try {
		await modelRuntime.settleCredentialWrites?.();
	} catch {
		// ignore
	}
	process.exit(0);
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

import { marked } from "/vendor/marked.esm.js";
import DOMPurify from "/vendor/purify.es.mjs";

// ---------------------------------------------------------------------------
// Elements & constants
// ---------------------------------------------------------------------------

const $ = (selector) => document.querySelector(selector);

const ui = {
	body: document.body,
	sidebar: $("#sidebar"),
	scrim: $("#scrim"),
	conn: $("#conn"),
	title: $("#session-title"),
	cwd: $("#cwd"),
	version: $("#version"),
	empty: $("#empty"),
	emptyCwd: $("#empty-cwd"),
	history: $("#history"),
	live: $("#live"),
	pending: $("#pending"),
	messages: $("#messages"),
	banner: $("#banner"),
	bannerText: $("#banner-text"),
	model: $("#model-select"),
	thinking: $("#thinking-select"),
	compact: $("#btn-compact"),
	exportBtn: $("#btn-export"),
	rename: $("#rename"),
	newChat: $("#new-chat"),
	refreshSessions: $("#refresh-sessions"),
	sessionList: $("#session-list"),
	input: $("#input"),
	send: $("#send"),
	stop: $("#stop"),
	attach: $("#attach"),
	fileInput: $("#file-input"),
	attachments: $("#attachments"),
	queueMode: $("#queue-mode"),
	hint: $("#hint"),
	stats: $("#stats"),
	toast: $("#toast"),
};

marked.setOptions({ gfm: true, breaks: true });
DOMPurify.addHook("afterSanitizeAttributes", (node) => {
	if (node.tagName === "A") {
		const href = node.getAttribute("href") ?? "";
		if (/^(https?:|mailto:)/i.test(href)) {
			node.setAttribute("target", "_blank");
			node.setAttribute("rel", "noopener noreferrer");
		}
	}
});

const THINKING_LABELS = {
	off: "no thinking",
	minimal: "minimal",
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
	max: "max",
};
const IMAGE_RE = /^image\/(png|jpeg|webp|gif|bmp)$/;

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const state = {
	key: null,
	cwd: "",
	models: [],
	sessions: [],
	snapshot: null,
	messages: [],
	streaming: null,
	liveTools: new Map(),
	busy: false,
	pending: { steering: [], followUp: [] },
	banner: null,
	attachments: [],
	es: null,
	recoverTimer: null,
	connected: false,
	autoScroll: true,
	renderTimer: null,
	wantFullRender: false,
	refreshTimer: null,
	sessionRefreshTimer: null,
	sending: false,
};

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function el(tag, className, text) {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined && text !== null) node.textContent = text;
	return node;
}

function escapeHtml(value) {
	return String(value ?? "")
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;");
}

function textOf(content) {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((block) => block?.type === "text")
		.map((block) => block.text)
		.join("\n");
}

function imagesOf(content) {
	if (!Array.isArray(content)) return [];
	return content.filter((block) => block?.type === "image");
}

function sameMessage(a, b) {
	if (!a || !b || a.role !== b.role || a.timestamp !== b.timestamp) return false;
	if (a.role === "toolResult" && a.toolCallId !== b.toolCallId) return false;
	return true;
}

function formatDuration(ms) {
	if (typeof ms !== "number") return "";
	if (ms < 1000) return `${Math.round(ms)}ms`;
	if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
	return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
}

function formatTime(timestamp) {
	if (!timestamp) return "";
	const date = new Date(timestamp);
	return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function formatCount(value) {
	const number = Number(value) || 0;
	if (number >= 1_000_000) return `${(number / 1_000_000).toFixed(1)}m`;
	if (number >= 1_000) return `${(number / 1_000).toFixed(1)}k`;
	return String(number);
}

function timeAgo(iso) {
	if (!iso) return "";
	const date = new Date(iso);
	const seconds = Math.round((Date.now() - date.getTime()) / 1000);
	if (seconds < 60) return "just now";
	if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
	if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h ago`;
	if (seconds < 604_800) return `${Math.floor(seconds / 86_400)}d ago`;
	return date.toLocaleDateString();
}

function toast(message, timeout = 5000) {
	ui.toast.textContent = message;
	ui.toast.classList.remove("hidden");
	clearTimeout(toast._timer);
	toast._timer = setTimeout(() => ui.toast.classList.add("hidden"), timeout);
}

async function api(path, options = {}) {
	const response = await fetch(path, {
		method: options.method ?? "GET",
		headers: options.body ? { "Content-Type": "application/json" } : undefined,
		body: options.body ? JSON.stringify(options.body) : undefined,
	});
	if (response.status === 204) return null;
	let payload;
	try {
		payload = await response.json();
	} catch {
		payload = null;
	}
	if (!response.ok) throw new Error(payload?.error ?? `Request failed (${response.status})`);
	return payload;
}

// ---------------------------------------------------------------------------
// Markdown
// ---------------------------------------------------------------------------

function markdownHtml(text) {
	const html = marked.parse(String(text ?? ""));
	return DOMPurify.sanitize(html, { USE_PROFILES: { html: true } });
}

function enhanceCode(root) {
	for (const pre of root.querySelectorAll("pre")) {
		if (pre.parentElement?.classList.contains("code-block")) continue;
		const wrapper = el("div", "code-block");
		pre.replaceWith(wrapper);
		wrapper.appendChild(pre);
		const button = el("button", "copy-btn", "Copy");
		button.type = "button";
		wrapper.appendChild(button);
	}
}

function markdownBlock(text) {
	const div = el("div", "md");
	div.innerHTML = markdownHtml(text);
	enhanceCode(div);
	return div;
}

function thinkingBlock(text, redacted) {
	const details = el("details", "thinking");
	const summary = el("summary");
	summary.append(el("span", "thinking-label", redacted ? "Thinking (redacted)" : "Thinking"));
	details.appendChild(summary);
	if (text) details.appendChild(el("div", "thinking-body", text));
	return details;
}

// ---------------------------------------------------------------------------
// Tool rendering
// ---------------------------------------------------------------------------

function resultText(message) {
	if (!message) return "";
	const parts = (message.content ?? []).filter((block) => block?.type === "text").map((block) => block.text);
	return parts.join("\n");
}

function resultImages(message) {
	return (message?.content ?? []).filter((block) => block?.type === "image");
}

function partialResultText(result) {
	if (!result) return "";
	if (typeof result === "string") return result;
	if (Array.isArray(result?.content)) return textOf(result.content);
	if (typeof result.text === "string") return result.text;
	return "";
}

function toolLabel(name, args = {}) {
	const first = (...keys) => keys.map((key) => args?.[key]).find((value) => typeof value === "string" && value);
	switch (name) {
		case "bash":
		case "powershell":
			return first("command") ?? "";
		case "read": {
			const path = first("path", "file_path") ?? "";
			const offset = Number(args.offset) || 0;
			const limit = Number(args.limit) || 0;
			if (!offset && !limit) return path;
			const start = offset || 1;
			return `${path}  ·  ${start}${limit ? `–${start + limit - 1}` : ""}`;
		}
		case "write":
		case "edit":
			return first("path", "file_path") ?? "";
		case "grep":
			return [args.pattern, args.path].filter(Boolean).join("  in  ");
		case "find":
			return [args.pattern, args.path].filter(Boolean).join("  in  ");
		case "ls":
			return first("path") ?? "";
		default: {
			if (args && Object.keys(args).length > 0) return compactJson(args, 110);
			return "";
		}
	}
}

function compactJson(value, max = 200) {
	let json;
	try {
		json = JSON.stringify(value);
	} catch {
		json = String(value);
	}
	return json.length > max ? `${json.slice(0, max)}…` : json;
}

function countDiff(diff) {
	let added = 0;
	let removed = 0;
	for (const line of String(diff).split("\n")) {
		if (line.startsWith("+") && !line.startsWith("+++")) added++;
		else if (line.startsWith("-") && !line.startsWith("---")) removed++;
	}
	return { added, removed };
}

function diffBlock(diff) {
	const lines = String(diff).split("\n");
	const limit = 600;
	const shown = lines.slice(0, limit);
	const pre = el("pre", "tool-output diff");
	pre.innerHTML = shown
		.map((line) => {
			let cls = "diff-ctx";
			if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("@@")) cls = "diff-meta";
			else if (line.startsWith("+")) cls = "diff-add";
			else if (line.startsWith("-")) cls = "diff-del";
			return `<span class="${cls}">${escapeHtml(line)}</span>`;
		})
		.join("\n");
	if (lines.length > limit) pre.appendChild(el("div", "more-note", `… ${lines.length - limit} more diff lines`));
	return pre;
}

function outputBlock(text, { muted = false } = {}) {
	const limit = 40_000;
	const value = String(text ?? "");
	const pre = el("pre", `tool-output${muted ? " muted" : ""}`, value.length > limit ? `${value.slice(0, limit)}\n… [truncated]` : value);
	return pre;
}

function toolArgsBlock(name, args) {
	if (!args || Object.keys(args).length === 0) return null;
	if (name === "bash" || name === "powershell" || name === "read" || name === "ls") return null;
	if (name === "edit" && Array.isArray(args.edits)) {
		const wrap = el("div", "tool-args");
		args.edits.forEach((edit, index) => {
			if (args.edits.length > 1) wrap.appendChild(el("div", "tool-args-label", `Edit ${index + 1}`));
			if (typeof edit?.oldText === "string") {
				const old = el("pre", "tool-output diff");
				old.innerHTML = edit.oldText
					.split("\n")
					.map((line) => `<span class="diff-del">${escapeHtml(line)}</span>`)
					.join("\n");
				wrap.appendChild(old);
			}
			if (typeof edit?.newText === "string") {
				const next = el("pre", "tool-output diff");
				next.innerHTML = edit.newText
					.split("\n")
					.map((line) => `<span class="diff-add">${escapeHtml(line)}</span>`)
					.join("\n");
				wrap.appendChild(next);
			}
		});
		return wrap;
	}
	if (name === "write" && typeof args.content === "string") {
		const wrap = el("div", "tool-args");
		wrap.appendChild(el("div", "tool-args-label", "Content"));
		wrap.appendChild(outputBlock(args.content, { muted: true }));
		return wrap;
	}
	const wrap = el("div", "tool-args");
	wrap.appendChild(el("div", "tool-args-label", "Arguments"));
	wrap.appendChild(outputBlock(JSON.stringify(args, null, 2), { muted: true }));
	return wrap;
}

function toolCard(call, result, live) {
	const name = call?.name ?? live?.toolName ?? "tool";
	const args = call?.arguments ?? live?.args ?? {};
	const status = live?.status ?? (result ? (result.isError ? "error" : "ok") : "pending");
	const duration = live?.durationMs ?? result?.durationMs;
	const liveOutput = live?.output ?? "";
	const diff = result?.details?.diff;
	const text = resultText(result);
	const label = toolLabel(name, args);

	const details = el("details", "tool");
	details.dataset.status = status;
	if (status === "error" || status === "running") details.open = true;

	const summary = el("summary", "tool-head");
	summary.appendChild(el("span", "tool-dot"));
	summary.appendChild(el("span", "tool-name", name));
	if (label) summary.appendChild(el("span", "tool-label", label));

	const meta = el("span", "tool-meta");
	if (diff) {
		const { added, removed } = countDiff(diff);
		meta.appendChild(el("span", "diff-stat add", `+${added}`));
		meta.appendChild(el("span", "diff-stat del", `−${removed}`));
	}
	if (status === "running") meta.appendChild(el("span", "tool-running", "running…"));
	else if (duration !== undefined) meta.appendChild(el("span", "", formatDuration(duration)));
	else if (status === "error") meta.appendChild(el("span", "tool-error-label", "error"));
	summary.appendChild(meta);
	details.appendChild(summary);

	const body = el("div", "tool-body");
	const argsBlock = toolArgsBlock(name, args);
	if (argsBlock) body.appendChild(argsBlock);

	if (diff) body.appendChild(diffBlock(diff));
	if (text && !diff) body.appendChild(outputBlock(text));
	else if (text && diff) body.appendChild(outputBlock(text, { muted: true }));
	if (!result && liveOutput) body.appendChild(outputBlock(liveOutput));

	for (const image of resultImages(result)) {
		const img = el("img", "tool-image");
		img.src = `data:${image.mimeType};base64,${image.data}`;
		body.appendChild(img);
	}

	if (body.childElementCount === 0) {
		body.appendChild(el("div", "more-note", status === "pending" ? "Waiting for result…" : "No output"));
	}
	details.appendChild(body);
	return details;
}

function bashExecutionCard(message) {
	const details = el("details", "tool bash");
	const status = message.cancelled ? "error" : message.exitCode === 0 || message.exitCode === undefined ? "ok" : "error";
	details.dataset.status = status;
	details.open = status === "error";

	const summary = el("summary", "tool-head");
	summary.appendChild(el("span", "tool-dot"));
	summary.appendChild(el("span", "tool-name", "bash"));
	summary.appendChild(el("span", "tool-label", message.command ?? ""));
	const meta = el("span", "tool-meta");
	meta.appendChild(el("span", "", message.cancelled ? "cancelled" : `exit ${message.exitCode ?? "?"}`));
	summary.appendChild(meta);
	details.appendChild(summary);

	const body = el("div", "tool-body");
	body.appendChild(outputBlock(message.output || "(no output)"));
	if (message.truncated) body.appendChild(el("div", "more-note", `Output truncated${message.fullOutputPath ? ` — full output: ${message.fullOutputPath}` : ""}`));
	details.appendChild(body);
	return details;
}

// ---------------------------------------------------------------------------
// Message rendering
// ---------------------------------------------------------------------------

function userMessage(message) {
	const wrap = el("div", `msg user${message.optimistic ? " optimistic" : ""}`);
	const head = el("div", "msg-head");
	head.appendChild(el("span", "msg-role", "You"));
	if (message.timestamp) head.appendChild(el("span", "msg-time", formatTime(message.timestamp)));
	wrap.appendChild(head);

	const bubble = el("div", "bubble");
	const text = textOf(message.content);
	if (text) bubble.appendChild(markdownBlock(text));
	for (const image of imagesOf(message.content)) {
		const img = el("img", "msg-image");
		img.src = `data:${image.mimeType};base64,${image.data}`;
		bubble.appendChild(img);
	}
	if (!text && imagesOf(message.content).length === 0) bubble.appendChild(el("div", "more-note", "(empty message)"));
	wrap.appendChild(bubble);
	return wrap;
}

function assistantMessage(message, toolResults, { streaming = false } = {}) {
	const wrap = el("div", `msg assistant${streaming ? " streaming" : ""}`);
	const head = el("div", "msg-head");
	const avatar = el("span", "avatar", "π");
	head.appendChild(avatar);
	const modelName = message.responseModel || message.model;
	if (modelName) head.appendChild(el("span", "msg-role", modelName));
	if (message.timestamp) head.appendChild(el("span", "msg-time", formatTime(message.timestamp)));
	wrap.appendChild(head);

	const content = el("div", "content");
	let hasVisible = false;
	for (const block of message.content ?? []) {
		if (!block) continue;
		if (block.type === "thinking") {
			if (block.thinking || block.redacted) {
				content.appendChild(thinkingBlock(block.thinking ?? "", block.redacted));
				hasVisible = true;
			}
		} else if (block.type === "text") {
			if (block.text?.trim()) {
				content.appendChild(markdownBlock(block.text));
				hasVisible = true;
			}
		} else if (block.type === "toolCall") {
			content.appendChild(toolCard(block, toolResults.get(block.id), state.liveTools.get(block.id)));
			hasVisible = true;
		}
	}

	if (!hasVisible && streaming) {
		content.appendChild(el("div", "typing", "…"));
	}
	if (message.errorMessage) {
		if (message.stopReason === "aborted") {
			content.appendChild(el("div", "more-note", "Aborted"));
		} else {
			const box = el("div", "error-box");
			box.appendChild(el("strong", "", "Error"));
			box.appendChild(el("div", "", message.errorMessage));
			content.appendChild(box);
		}
	}
	wrap.appendChild(content);
	return wrap;
}

function toolResultMessage(message) {
	const call = { name: message.toolName, arguments: {}, id: message.toolCallId };
	return toolCard(call, message, state.liveTools.get(message.toolCallId));
}

function customMessage(message) {
	const wrap = el("div", "msg note");
	const head = el("div", "msg-head");
	head.appendChild(el("span", "msg-role", message.customType || "custom"));
	if (message.timestamp) head.appendChild(el("span", "msg-time", formatTime(message.timestamp)));
	wrap.appendChild(head);
	const text = textOf(message.content);
	wrap.appendChild(text ? markdownBlock(text) : el("div", "more-note", "(no content)"));
	return wrap;
}

function summaryMessage(message, label) {
	const wrap = el("div", "msg summary");
	const details = el("details");
	details.appendChild(el("summary", "", label));
	const text = textOf(message.content) || message.summary || "";
	if (text) details.appendChild(markdownBlock(text));
	wrap.appendChild(details);
	return wrap;
}

function renderMessage(message, toolResults) {
	switch (message.role) {
		case "user":
			return userMessage(message);
		case "assistant":
			return assistantMessage(message, toolResults);
		case "toolResult":
			return toolResultMessage(message);
		case "bashExecution":
			return bashExecutionCard(message);
		case "custom":
			return customMessage(message);
		case "branchSummary":
			return summaryMessage(message, "Branch summary");
		case "compactionSummary":
			return summaryMessage(message, "Compaction summary");
		default: {
			const wrap = el("div", "msg note");
			const head = el("div", "msg-head");
			head.appendChild(el("span", "msg-role", message.role || "message"));
			if (message.timestamp) head.appendChild(el("span", "msg-time", formatTime(message.timestamp)));
			wrap.appendChild(head);
			const text = textOf(message.content);
			if (text) wrap.appendChild(markdownBlock(text));
			return wrap;
		}
	}
}

function collectToolResults(messages) {
	const results = new Map();
	for (const message of messages) {
		if (message.role === "toolResult" && message.toolCallId) results.set(message.toolCallId, message);
	}
	return results;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function visibleMessages() {
	return state.messages.filter((message) => {
		if (message.role === "assistant" && message.stopReason === "pending") return false;
		return true;
	});
}

function renderHistory() {
	const messages = visibleMessages();
	const toolResults = collectToolResults(messages);
	// Tool results are shown inside the matching tool card of their assistant message.
	const renderedCalls = new Set();
	for (const message of messages) {
		if (message.role !== "assistant") continue;
		for (const block of message.content ?? []) {
			if (block?.type === "toolCall" && block.id) renderedCalls.add(block.id);
		}
	}
	const renderable = messages.filter(
		(message) => !(message.role === "toolResult" && renderedCalls.has(message.toolCallId)),
	);
	const hadFocus = ui.history.contains(document.activeElement);
	ui.history.replaceChildren(...renderable.map((message) => renderMessage(message, toolResults)));
	ui.empty.classList.toggle("hidden", messages.length > 0 || Boolean(state.streaming));
	if (hadFocus) ui.messages.focus({ preventScroll: true });
}

function renderLive() {
	if (state.streaming && state.messages.some((message) => sameMessage(message, state.streaming) && message.stopReason !== "pending")) {
		state.streaming = null;
	}
	if (!state.streaming) {
		ui.live.replaceChildren();
		return;
	}
	const toolResults = collectToolResults(state.messages);
	ui.live.replaceChildren(assistantMessage(state.streaming, toolResults, { streaming: true }));
	ui.empty.classList.add("hidden");
}

function renderPending() {
	const items = [];
	for (const text of state.pending.steering) items.push({ mode: "steer", text });
	for (const text of state.pending.followUp) items.push({ mode: "follow up", text });
	if (items.length === 0) {
		ui.pending.replaceChildren();
		return;
	}
	const nodes = items.map((item) => {
		const node = el("div", "queued");
		node.appendChild(el("span", "queued-mode", item.mode));
		node.appendChild(el("span", "queued-text", item.text));
		return node;
	});
	ui.pending.replaceChildren(...nodes);
}

function renderBanner() {
	if (!state.banner) {
		ui.banner.classList.add("hidden");
		return;
	}
	ui.banner.classList.remove("hidden");
	ui.banner.dataset.kind = state.banner.kind ?? "info";
	ui.bannerText.textContent = state.banner.text;
}

function updateTitle() {
	const snapshot = state.snapshot;
	let title = snapshot?.sessionName;
	if (!title) {
		const firstUser = state.messages.find((message) => message.role === "user");
		title = firstUser ? textOf(firstUser.content).slice(0, 80) : "";
	}
	if (!title) title = "New session";
	ui.title.textContent = title;
	ui.title.title = title;
	ui.rename.disabled = !state.key;
	ui.exportBtn.disabled = !state.key;
	ui.compact.disabled = !state.key || state.busy;
}

function ensureModelOption(model) {
	const value = `${model.provider}/${model.id}`;
	if (!ui.model.querySelector(`option[value="${CSS.escape(value)}"]`)) {
		const option = el("option", "", model.name || model.id);
		option.value = value;
		ui.model.appendChild(option);
	}
	return value;
}

function updateModelControls() {
	const snapshot = state.snapshot;
	ui.model.disabled = !state.key || state.models.length === 0;
	if (!snapshot?.model) {
		ui.model.value = "";
	} else {
		ui.model.value = ensureModelOption(snapshot.model);
	}

	const levels = snapshot?.thinkingLevels?.length ? snapshot.thinkingLevels : ["off"];
	ui.thinking.disabled = !state.key || levels.length <= 1;
	const current = snapshot?.thinkingLevel ?? "off";
	ui.thinking.replaceChildren(
		...levels.map((level) => {
			const option = el("option", "", THINKING_LABELS[level] ?? level);
			option.value = level;
			return option;
		}),
	);
	ui.thinking.value = current;
}

function updateBusyControls() {
	const busy = state.busy;
	ui.stop.classList.toggle("hidden", !busy || !state.key);
	ui.queueMode.classList.toggle("hidden", !busy || !state.key);
	ui.send.textContent = busy ? "Queue" : "Send";
	ui.send.disabled = !state.key || state.sending || (!ui.input.value.trim() && state.attachments.length === 0);
	ui.hint.textContent = busy
		? `pi is working — messages are queued as “${ui.queueMode.value === "steer" ? "steer" : "follow up"}”`
		: "Enter to send · Shift+Enter for a newline · paste or drop images to attach";
	ui.compact.disabled = !state.key || busy;
	ui.attach.disabled = !state.key;
}

function renderStats() {
	const stats = state.snapshot?.stats;
	if (!stats || (!stats.userMessages && !stats.assistantMessages)) {
		ui.stats.replaceChildren();
		return;
	}
	const parts = [];
	const { tokens, cost, contextUsage } = stats;
	if (tokens) {
		parts.push(el("span", "stat", `↑ ${formatCount(tokens.input)}  ↓ ${formatCount(tokens.output)}`));
		if (tokens.cacheRead) parts.push(el("span", "stat", `cache ${formatCount(tokens.cacheRead)}`));
	}
	if (typeof cost === "number" && cost > 0) parts.push(el("span", "stat", `$${cost.toFixed(4)}`));
	if (contextUsage && contextUsage.percent !== null && contextUsage.percent !== undefined) {
		const wrap = el("span", "stat context-stat");
		const percent = contextUsage.percent < 1 ? contextUsage.percent.toFixed(1) : String(Math.round(contextUsage.percent));
		const label = el("span", "", `context ${percent}%`);
		const bar = el("span", "context-bar");
		const fill = el("span", "context-fill");
		fill.style.width = `${Math.min(100, Math.max(0, contextUsage.percent))}%`;
		if (contextUsage.percent > 85) fill.dataset.high = "true";
		bar.appendChild(fill);
		wrap.append(label, bar);
		parts.push(wrap);
	}
	if (stats.toolCalls) parts.push(el("span", "stat", `${stats.toolCalls} tool call${stats.toolCalls === 1 ? "" : "s"}`));
	ui.stats.replaceChildren(...parts);
}

function updateConnection() {
	ui.conn.dataset.state = state.connected ? "on" : "off";
	ui.conn.title = state.connected ? "Connected" : "Reconnecting…";
}

function scheduleRender(full = false) {
	if (full) state.wantFullRender = true;
	if (state.renderTimer) return;
	state.renderTimer = setTimeout(() => {
		state.renderTimer = null;
		const fullNow = state.wantFullRender;
		state.wantFullRender = false;
		if (fullNow) {
			renderHistory();
			renderPending();
			renderStats();
			updateTitle();
			updateModelControls();
		}
		renderLive();
		renderBanner();
		updateBusyControls();
		updateConnection();
		maybeScroll();
	}, 40);
}

function maybeScroll() {
	if (state.autoScroll) {
		ui.messages.scrollTop = ui.messages.scrollHeight;
	}
}

// ---------------------------------------------------------------------------
// Snapshot & events
// ---------------------------------------------------------------------------

function applySnapshot(snapshot) {
	const optimistic = state.messages.filter((message) => message.optimistic);
	state.snapshot = snapshot;
	state.key = snapshot.key;
	state.cwd = snapshot.cwd;
	state.messages = Array.isArray(snapshot.messages) ? snapshot.messages.slice() : [];
	for (const message of optimistic) {
		if (!state.messages.some((existing) => existing.role === "user" && textOf(existing.content) === textOf(message.content))) {
			state.messages.push(message);
		}
	}
	state.pending = snapshot.pending ?? { steering: [], followUp: [] };
	state.busy = Boolean(snapshot.isStreaming || snapshot.isCompacting || snapshot.isRetrying);
	if (!snapshot.isStreaming) {
		state.streaming = null;
		state.liveTools.clear();
	}
	if (snapshot.sessionName) state.snapshot.sessionName = snapshot.sessionName;
	ui.emptyCwd.textContent = snapshot.cwd;
	ui.cwd.textContent = snapshot.cwd;
	ui.cwd.title = snapshot.cwd;
	updateTitle();
	updateModelControls();
	renderStats();
	renderHistory();
	renderLive();
	renderPending();
	renderBanner();
	updateBusyControls();
	updateConnection();
	scrollToBottom();
}

function scrollToBottom() {
	requestAnimationFrame(() => {
		ui.messages.scrollTop = ui.messages.scrollHeight;
		state.autoScroll = true;
	});
}

function upsertMessage(message) {
	if (!message || message.role === "system") return;
	if (message.role === "user") {
		const index = state.messages.findIndex(
			(existing) => existing.optimistic && textOf(existing.content) === textOf(message.content),
		);
		if (index >= 0) state.messages.splice(index, 1);
	}
	const existing = state.messages.findIndex((current) => sameMessage(current, message));
	if (existing >= 0) state.messages[existing] = message;
	else state.messages.push(message);
}

function handleEvent(event) {
	switch (event.type) {
		case "agent_start": {
			state.busy = true;
			state.streaming = null;
			scheduleRender();
			break;
		}
		case "message_start": {
			if (event.message?.role === "assistant") {
				state.streaming = event.message;
				state.busy = true;
			} else {
				upsertMessage(event.message);
				scheduleRender(true);
			}
			scheduleRender();
			break;
		}
		case "message_update": {
			if (event.message?.role === "assistant") {
				state.streaming = event.message;
				state.busy = true;
			}
			scheduleRender();
			break;
		}
		case "message_end": {
			if (event.message?.role === "assistant" && state.streaming && sameMessage(state.streaming, event.message)) {
				state.streaming = null;
			}
			upsertMessage(event.message);
			scheduleRender(true);
			scheduleStateRefresh();
			break;
		}
		case "turn_end": {
			upsertMessage(event.message);
			for (const result of event.toolResults ?? []) upsertMessage(result);
			scheduleRender(true);
			break;
		}
		case "tool_execution_start": {
			state.liveTools.set(event.toolCallId, {
				toolName: event.toolName,
				args: event.args,
				status: "running",
				output: "",
			});
			scheduleRender(true);
			break;
		}
		case "tool_execution_update": {
			const live = state.liveTools.get(event.toolCallId) ?? {
				toolName: event.toolName,
				args: event.args,
				status: "running",
				output: "",
			};
			const text = partialResultText(event.partialResult);
			if (text) live.output = text;
			live.status = "running";
			state.liveTools.set(event.toolCallId, live);
			scheduleRender(true);
			break;
		}
		case "tool_execution_end": {
			const live = state.liveTools.get(event.toolCallId) ?? { toolName: event.toolName, args: event.args };
			live.status = event.isError ? "error" : "ok";
			live.durationMs = event.durationMs;
			state.liveTools.set(event.toolCallId, live);
			scheduleRender(true);
			break;
		}
		case "agent_end": {
			// Retries and queued work may still follow; agent_settled is authoritative.
			break;
		}
		case "agent_settled": {
			state.busy = false;
			state.streaming = null;
			state.liveTools.clear();
			scheduleRender(true);
			refreshState();
			scheduleSessionRefresh();
			break;
		}
		case "queue_update": {
			state.pending = { steering: [...(event.steering ?? [])], followUp: [...(event.followUp ?? [])] };
			scheduleRender(true);
			break;
		}
		case "compaction_start": {
			state.banner = { text: "Compacting conversation…", kind: "info" };
			state.busy = true;
			renderBanner();
			updateBusyControls();
			break;
		}
		case "compaction_end": {
			state.banner = event.errorMessage ? { text: `Compaction failed: ${event.errorMessage}`, kind: "error" } : null;
			state.busy = false;
			renderBanner();
			refreshState();
			break;
		}
		case "auto_retry_start": {
			state.banner = {
				text: `Retrying (${event.attempt}/${event.maxAttempts}) in ${Math.round((event.delayMs ?? 0) / 1000)}s — ${event.errorMessage ?? ""}`,
				kind: "warn",
			};
			state.busy = true;
			renderBanner();
			updateBusyControls();
			break;
		}
		case "auto_retry_end": {
			state.banner = event.success ? null : { text: `Retry failed: ${event.finalError ?? "unknown error"}`, kind: "error" };
			renderBanner();
			break;
		}
		case "session_info_changed": {
			state.snapshot = { ...(state.snapshot ?? {}), sessionName: event.name ?? null };
			updateTitle();
			scheduleSessionRefresh();
			break;
		}
		case "thinking_level_changed": {
			if (state.snapshot) state.snapshot.thinkingLevel = event.level;
			updateModelControls();
			break;
		}
		case "entry_appended": {
			const entry = event.entry;
			if (entry?.type === "message" && entry.message) {
				upsertMessage(entry.message);
				if (entry.message.role === "user") scheduleSessionRefresh();
				scheduleRender(true);
			}
			break;
		}
		default:
			break;
	}
}

function scheduleStateRefresh() {
	clearTimeout(state.refreshTimer);
	state.refreshTimer = setTimeout(refreshState, 350);
}

function scheduleSessionRefresh() {
	clearTimeout(state.sessionRefreshTimer);
	state.sessionRefreshTimer = setTimeout(() => refreshSessions(), 800);
}

async function refreshState() {
	if (!state.key) return;
	try {
		const snapshot = await api(`/api/sessions/${state.key}`);
		if (snapshot.key !== state.key) return;
		applySnapshot(snapshot);
	} catch (error) {
		// The connection handler will recover if the server went away.
		void error;
	}
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

function renderSessions() {
	if (state.sessions.length === 0) {
		ui.sessionList.replaceChildren(el("div", "session-empty", "No saved sessions yet"));
		return;
	}
	const activePath = state.snapshot?.sessionFile;
	const nodes = state.sessions.map((session) => {
		const button = el("button", "session-item");
		button.type = "button";
		button.dataset.path = session.path;
		if (activePath && session.path === activePath) button.classList.add("active");
		const title = session.name || session.firstMessage || "Untitled session";
		button.appendChild(el("span", "session-title", title));
		const meta = el("span", "session-meta");
		meta.appendChild(el("span", "", timeAgo(session.modified)));
		meta.appendChild(el("span", "", `${session.messageCount} msg`));
		button.appendChild(meta);
		return button;
	});
	ui.sessionList.replaceChildren(...nodes);
}

async function refreshSessions(sessions) {
	try {
		const list = sessions ?? (await api("/api/sessions")).sessions;
		state.sessions = list;
		renderSessions();
	} catch (error) {
		void error;
	}
}

async function openSession({ sessionPath } = {}) {
	state.sending = false;
	state.busy = false;
	state.streaming = null;
	state.liveTools.clear();
	state.pending = { steering: [], followUp: [] };
	state.banner = null;
	closeEvents();
	try {
		const snapshot = await api("/api/sessions", { method: "POST", body: sessionPath ? { sessionPath } : {} });
		localStorage.setItem("piweb.key", snapshot.key);
		applySnapshot(snapshot);
		connectEvents();
		ui.input.focus();
		if (window.innerWidth <= 860) closeSidebar();
		await refreshSessions();
	} catch (error) {
		toast(error.message);
	}
}

function closeEvents() {
	if (state.es) {
		state.es.close();
		state.es = null;
	}
	state.connected = false;
}

function connectEvents() {
	closeEvents();
	if (!state.key) return;
	const key = state.key;
	const source = new EventSource(`/api/sessions/${key}/events`);
	state.es = source;

	source.onopen = () => {
		state.connected = true;
		updateConnection();
	};
	source.onerror = () => {
		state.connected = false;
		updateConnection();
		if (state.es !== source) return;
		source.close();
		state.es = null;
		scheduleReconnect();
	};
	source.onmessage = (message) => {
		let payload;
		try {
			payload = JSON.parse(message.data);
		} catch {
			return;
		}
		if (payload.type === "snapshot") applySnapshot(payload.state);
		else if (payload.type === "event") handleEvent(payload.event);
	};
}

function scheduleReconnect() {
	if (state.recoverTimer) return;
	state.recoverTimer = setTimeout(async () => {
		state.recoverTimer = null;
		if (!state.key) return;
		try {
			await api(`/api/sessions/${state.key}`);
			connectEvents();
		} catch {
			const sessionPath = state.snapshot?.sessionFile;
			try {
				await openSession(sessionPath ? { sessionPath } : {});
			} catch (error) {
				toast(error.message);
			}
		}
	}, 1200);
}

// ---------------------------------------------------------------------------
// Composer
// ---------------------------------------------------------------------------

function autosize() {
	ui.input.style.height = "auto";
	ui.input.style.height = `${Math.min(ui.input.scrollHeight, 240)}px`;
}

function renderAttachments() {
	if (state.attachments.length === 0) {
		ui.attachments.replaceChildren();
		ui.attachments.classList.add("hidden");
		return;
	}
	ui.attachments.classList.remove("hidden");
	const nodes = state.attachments.map((attachment, index) => {
		const wrap = el("div", "attachment");
		const img = el("img");
		img.src = attachment.preview;
		img.alt = attachment.name ?? "attachment";
		wrap.appendChild(img);
		const remove = el("button", "attachment-remove", "×");
		remove.type = "button";
		remove.title = "Remove image";
		remove.dataset.index = String(index);
		wrap.appendChild(remove);
		return wrap;
	});
	ui.attachments.replaceChildren(...nodes);
}

function addFiles(files) {
	for (const file of files) {
		if (!IMAGE_RE.test(file.type)) {
			toast(`Unsupported image type: ${file.type || file.name}`);
			continue;
		}
		if (file.size > 8 * 1024 * 1024) {
			toast(`Image is too large (max 8 MB): ${file.name}`);
			continue;
		}
		if (state.attachments.length >= 6) {
			toast("At most 6 images per message");
			break;
		}
		const reader = new FileReader();
		reader.onload = () => {
			const dataUrl = String(reader.result ?? "");
			const comma = dataUrl.indexOf(",");
			state.attachments.push({
				data: dataUrl.slice(comma + 1),
				mimeType: file.type,
				name: file.name,
				preview: dataUrl,
			});
			renderAttachments();
			updateBusyControls();
		};
		reader.onerror = () => toast(`Could not read ${file.name}`);
		reader.readAsDataURL(file);
	}
}

function buildUserContent(text, attachments) {
	if (attachments.length === 0) return text;
	const content = [];
	if (text) content.push({ type: "text", text });
	for (const attachment of attachments) {
		content.push({ type: "image", data: attachment.data, mimeType: attachment.mimeType });
	}
	return content;
}

async function send() {
	const text = ui.input.value.trim();
	const attachments = [...state.attachments];
	if (!state.key || state.sending || (!text && attachments.length === 0)) return;
	const message = text || "Please analyze the attached image.";

	// Optimistic user bubble; reconciled when the server emits the real message.
	state.messages.push({
		role: "user",
		content: buildUserContent(message, attachments),
		timestamp: Date.now(),
		optimistic: true,
	});
	ui.input.value = "";
	autosize();
	state.attachments = [];
	renderAttachments();
	state.busy = true;
	state.sending = true;
	state.autoScroll = true;
	scheduleRender(true);
	updateBusyControls();
	scrollToBottom();

	try {
		const response = await api(`/api/sessions/${state.key}/prompt`, {
			method: "POST",
			body: {
				message,
				images: attachments.map(({ data, mimeType }) => ({ data, mimeType })),
				streamingBehavior: ui.queueMode.value,
			},
		});
		if (!response?.ok) throw new Error(response?.error ?? "Prompt failed");
		if (response.disposition === "handled" || response.disposition === "finished") {
			state.busy = false;
			scheduleStateRefresh();
		}
	} catch (error) {
		toast(error.message);
		const index = state.messages.findIndex((entry) => entry.optimistic && textOf(entry.content) === message);
		if (index >= 0) state.messages.splice(index, 1);
		state.busy = false;
		scheduleRender(true);
	} finally {
		state.sending = false;
		updateBusyControls();
	}
}

async function stop() {
	if (!state.key || !state.busy) return;
	state.banner = { text: "Stopping…", kind: "warn" };
	renderBanner();
	try {
		await api(`/api/sessions/${state.key}/abort`, { method: "POST" });
	} catch (error) {
		toast(error.message);
	} finally {
		state.banner = null;
		renderBanner();
		refreshState();
	}
}

// ---------------------------------------------------------------------------
// Controls
// ---------------------------------------------------------------------------

function fillModelOptions() {
	const groups = new Map();
	for (const model of state.models) {
		if (!groups.has(model.provider)) groups.set(model.provider, []);
		groups.get(model.provider).push(model);
	}
	ui.model.replaceChildren();
	if (state.models.length === 0) {
		ui.model.appendChild(el("option", "", "No models available"));
		return;
	}
	for (const [provider, models] of groups) {
		const group = document.createElement("optgroup");
		group.label = provider;
		for (const model of models) {
			const option = el("option", "", model.name);
			option.value = `${model.provider}/${model.id}`;
			option.title = `${model.provider}/${model.id}`;
			group.appendChild(option);
		}
		ui.model.appendChild(group);
	}
	const current = state.snapshot?.model;
	if (current) ui.model.value = ensureModelOption(current);
}

async function onModelChange() {
	if (!state.key) return;
	const value = ui.model.value;
	const slash = value.indexOf("/");
	if (slash < 0) return;
	const provider = value.slice(0, slash);
	const id = value.slice(slash + 1);
	try {
		const snapshot = await api(`/api/sessions/${state.key}/model`, { method: "POST", body: { provider, id } });
		applySnapshot(snapshot);
		toast(`Model: ${snapshot.model?.name ?? id}`);
	} catch (error) {
		toast(error.message);
		updateModelControls();
	}
}

async function onThinkingChange() {
	if (!state.key) return;
	const level = ui.thinking.value;
	try {
		const snapshot = await api(`/api/sessions/${state.key}/thinking`, { method: "POST", body: { level } });
		applySnapshot(snapshot);
	} catch (error) {
		toast(error.message);
		updateModelControls();
	}
}

async function onCompact() {
	if (!state.key) return;
	if (!window.confirm("Compact the conversation context? The current run will be stopped.")) return;
	state.banner = { text: "Compacting conversation…", kind: "info" };
	state.busy = true;
	renderBanner();
	updateBusyControls();
	try {
		const snapshot = await api(`/api/sessions/${state.key}/compact`, { method: "POST" });
		state.banner = null;
		applySnapshot(snapshot);
		toast("Conversation compacted");
	} catch (error) {
		state.banner = { text: `Compaction failed: ${error.message}`, kind: "error" };
		toast(error.message);
	} finally {
		state.busy = state.snapshot?.isStreaming ?? false;
		renderBanner();
		updateBusyControls();
	}
}

async function onRename() {
	if (!state.key) return;
	const current = ui.title.textContent;
	const name = window.prompt("Session name", current === "New session" ? "" : current);
	if (name === null) return;
	try {
		const snapshot = await api(`/api/sessions/${state.key}/name`, { method: "POST", body: { name } });
		applySnapshot(snapshot);
		scheduleSessionRefresh();
	} catch (error) {
		toast(error.message);
	}
}

function onExport() {
	if (!state.key) return;
	window.location.href = `/api/sessions/${state.key}/export`;
}

function openSidebar() {
	ui.sidebar.classList.add("open");
	ui.scrim.classList.add("visible");
}

function closeSidebar() {
	ui.sidebar.classList.remove("open");
	ui.scrim.classList.remove("visible");
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

function wire() {
	ui.send.addEventListener("click", () => send());
	ui.stop.addEventListener("click", () => stop());
	ui.newChat.addEventListener("click", () => openSession({}));
	ui.refreshSessions.addEventListener("click", () => refreshSessions());
	ui.rename.addEventListener("click", () => onRename());
	ui.exportBtn.addEventListener("click", onExport);
	ui.compact.addEventListener("click", onCompact);
	ui.model.addEventListener("change", onModelChange);
	ui.thinking.addEventListener("change", onThinkingChange);
	ui.queueMode.addEventListener("change", updateBusyControls);

	ui.attach.addEventListener("click", () => ui.fileInput.click());
	ui.fileInput.addEventListener("change", () => {
		addFiles(ui.fileInput.files ?? []);
		ui.fileInput.value = "";
	});

	ui.attachments.addEventListener("click", (event) => {
		const button = event.target.closest(".attachment-remove");
		if (!button) return;
		state.attachments.splice(Number(button.dataset.index), 1);
		renderAttachments();
		updateBusyControls();
	});

	ui.input.addEventListener("input", () => {
		autosize();
		updateBusyControls();
	});
	ui.input.addEventListener("keydown", (event) => {
		if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
			event.preventDefault();
			send();
		}
	});
	ui.input.addEventListener("paste", (event) => {
		const files = [...(event.clipboardData?.files ?? [])].filter((file) => file.type.startsWith("image/"));
		if (files.length > 0) {
			event.preventDefault();
			addFiles(files);
		}
	});

	const composer = $("#composer");
	composer.addEventListener("dragover", (event) => {
		event.preventDefault();
		composer.classList.add("dragging");
	});
	composer.addEventListener("dragleave", () => composer.classList.remove("dragging"));
	composer.addEventListener("drop", (event) => {
		event.preventDefault();
		composer.classList.remove("dragging");
		const files = [...(event.dataTransfer?.files ?? [])].filter((file) => file.type.startsWith("image/"));
		if (files.length > 0) addFiles(files);
	});

	ui.sessionList.addEventListener("click", (event) => {
		const button = event.target.closest(".session-item");
		if (!button) return;
		if (button.classList.contains("active")) {
			if (window.innerWidth <= 860) closeSidebar();
			return;
		}
		openSession({ sessionPath: button.dataset.path });
	});

	ui.empty.addEventListener("click", (event) => {
		const button = event.target.closest("button[data-prompt]");
		if (!button) return;
		ui.input.value = button.dataset.prompt ?? "";
		autosize();
		updateBusyControls();
		send();
	});

	ui.messages.addEventListener("scroll", () => {
		const distance = ui.messages.scrollHeight - ui.messages.scrollTop - ui.messages.clientHeight;
		state.autoScroll = distance < 120;
	});

	$("#toggle-sidebar").addEventListener("click", openSidebar);
	ui.scrim.addEventListener("click", closeSidebar);

	document.addEventListener("click", async (event) => {
		const button = event.target.closest(".copy-btn");
		if (!button) return;
		const code = button.parentElement?.querySelector("pre")?.innerText ?? "";
		try {
			await navigator.clipboard.writeText(code);
			button.textContent = "Copied";
			setTimeout(() => {
				button.textContent = "Copy";
			}, 1200);
		} catch {
			toast("Could not copy to clipboard");
		}
	});

	document.addEventListener("keydown", (event) => {
		if (event.key === "Escape" && state.busy && !event.defaultPrevented) {
			const active = document.activeElement;
			if (active === ui.input) return;
			stop();
		}
		if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
			event.preventDefault();
			ui.input.focus();
		}
	});

	window.addEventListener("beforeunload", closeEvents);
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

async function boot() {
	wire();
	ui.emptyCwd.textContent = "…";
	autosize();
	try {
		const bootInfo = await api("/api/bootstrap");
		state.models = bootInfo.models ?? [];
		state.cwd = bootInfo.cwd;
		ui.cwd.textContent = bootInfo.cwd;
		ui.cwd.title = bootInfo.cwd;
		ui.emptyCwd.textContent = bootInfo.cwd;
		ui.version.textContent = `pi ${bootInfo.version}`;
		if (bootInfo.modelsError) toast(`Could not list models: ${bootInfo.modelsError}`, 8000);
		fillModelOptions();
		state.sessions = bootInfo.sessions ?? [];
		renderSessions();

		const savedKey = localStorage.getItem("piweb.key");
		if (savedKey) {
			try {
				const snapshot = await api(`/api/sessions/${savedKey}`);
				localStorage.setItem("piweb.key", snapshot.key);
				applySnapshot(snapshot);
				connectEvents();
				return;
			} catch {
				localStorage.removeItem("piweb.key");
			}
		}
		// Start fresh by default; stored sessions are one click away in the sidebar.
		await openSession({});
	} catch (error) {
		ui.emptyCwd.textContent = "unavailable";
		toast(`Could not connect to the pi web server: ${error.message}`, 15000);
	}
}

boot();

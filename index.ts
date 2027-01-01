import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, closeSync, mkdirSync, openSync, statSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { calculateCost, getCurrentSystemMessage, getSupportedThinkingLevels, type Message, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { convertToLlm, DynamicBorder, ExtensionSelectorComponent, getAgentDir, getSelectListTheme, getSettingsListTheme, keyHint, rawKeyHint, serializeConversation, type ExtensionAPI, type ExtensionContext, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { Container, fuzzyFilter, Input, ProcessTerminal, ScrollView, SelectList, SettingsList, Spacer, Text, TuiMainScreen, type Component, type SettingItem } from "@earendil-works/pi-tui";

export const MIN_AGENT_TURNS = 10;
export const DEADLINE_MS = 20_000;
/** Pinote stops waiting 25 s after Done, including the time a question was open. */
const DONE_DEADLINE_MS = 24_000;
const QUESTION_MS = 10_000;
/** Not Pi's cache lifetime: it assumes 5 minutes, but Claude subscription caches last an hour. */
const CACHE_LIFETIME_MS = 3_600_000;
const TARGET_WORDS = 25;
export const MAX_WORDS = 30;
export const RETRY_WORDS = [20, 15]; // Each shortening retry asks for fewer words.
export const INSTRUCTION = `Afterword request: leave one durable, non-obvious lesson you learned in this conversation for future agents. Prefer a verified cause-and-fix, surprising constraint, or failed approach and why it failed. Include specific context needed to apply it. If no such lesson exists, preserve the most consequential decision and its rationale. Avoid PR status, test counts, completion summaries, and routine next steps. Aim for at most ${TARGET_WORDS} words; never exceed ${MAX_WORDS} whitespace-separated words. Reply with only the message, without a heading; do not call tools or continue other work. Do not include secrets or credentials. Answer directly without deliberating.`;
const IMAGES_BLOCKED = "Image reading is disabled.";
export const shorten = (words: number, target: number) => `That lesson has ${words} words; the limit is ${MAX_WORDS}. Rewrite it in at most ${target} words, keeping the specific context needed to apply it. Reply with only the message, without a heading; do not call tools.`;

type ShutdownTrigger = "quit" | "new";
type Reason = ShutdownTrigger | "done";

// /new replaces the chat pane and extension instance, but reuses the loaded module.
const newSessionNotices = new Map<string | undefined, string[]>();

function isShutdownTrigger(reason: unknown): reason is ShutdownTrigger {
	return reason === "quit" || reason === "new";
}
type Attempt = { started: number; ms?: number; stopReason?: string; words?: number; usage?: { input?: number; cacheRead?: number; cacheWrite?: number; cost?: { total?: number } } };

/** Pi's estimate for every request behind a note; unknown if any request lacks one. */
function totalCost(attempts: Attempt[]): number | null {
	let total = 0;
	for (const attempt of attempts) {
		const cost = attempt.usage?.cost?.total;
		if (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0) return null;
		total += cost;
	}
	return total;
}
const formatCost = (cost: unknown) => typeof cost === "number" ? `$${cost.toFixed(4)}` : "unknown";

/** Categories are safe to show; detail goes only to the session file. */
class Failure extends Error {
	constructor(readonly category: string, readonly detail?: string) { super(category); }
}
/** No lesson on purpose; the reason is shown and logged. */
class Skipped extends Error {}
const OFF = "off for this session";
const detail = (error: unknown) => String(error instanceof Error ? error.message : error).slice(0, 200);

const modelKey = (model: { provider: string; id: string }) => `${model.provider}/${model.id}`;
const CURRENT = "Current";
const AUTO = "Auto";
const ASK = "Ask", SKIP = "Skip", USE_CHEAPER = "Use cheaper model";
/** `cheaper` is a JSON list of model keys; empty until the user changes it. */
const DEFAULTS = { model: AUTO, thinking: AUTO, expired: ASK, cheaper: "", cheaperDefault: AUTO };
type Settings = typeof DEFAULTS;
type LessonSettings = Pick<Settings, "model" | "thinking">;
const SETTING_KEYS: Record<keyof Settings, string> = {
	model: "lesson_model", thinking: "lesson_thinking", expired: "expired_cache", cheaper: "cheaper_models", cheaperDefault: "default_cheaper_model",
};

/** Auto follows the chat, except on Codex: its chats often miss their own cache, and Sol costs less uncached. */
function resolveAuto({ model, thinking }: LessonSettings, chat: ExtensionContext["model"]): LessonSettings {
	if (model !== AUTO) return { model, thinking };
	return chat?.provider === "openai-codex" ? { model: "openai-codex/gpt-6.2-sol", thinking: "medium" } : { model: CURRENT, thinking: CURRENT };
}
type Cache = { read: number; tokens: number; miss: boolean };
/** What was decided about a chat whose cache had expired; `answer` is a model key, "skip" or "none". */
type Expired = { idleMinutes: number; setting: string; answer?: string };
type Generation = { settings?: LessonSettings; attempts: Attempt[]; cache?: Cache; expired?: Expired };

/** One line per lesson that should reuse its chat's cache. Monthly files; a failed write never stops a lesson. */
function logCache(data: Record<string, unknown>) {
	try {
		const state = process.env.XDG_STATE_HOME;
		const folder = join(state && isAbsolute(state) ? state : join(homedir(), ".local", "state"), "pi-afterword");
		mkdirSync(folder, { recursive: true, mode: 0o700 });
		const time = new Date().toISOString();
		appendFileSync(join(folder, `cache-${time.slice(0, 7)}.jsonl`), `${JSON.stringify({ time, ...data })}\n`, { mode: 0o600 });
	} catch { /* See above. */ }
}

function levels(model: NonNullable<ExtensionContext["model"]>, followChat = false) {
	// OpenRouter exposes its routing aliases as ordinary completion models, not Pi virtuals.
	if (model.api === "pi-virtual" || (model.provider === "openrouter" &&
		(model.id === "auto" || model.id.startsWith("openrouter/") || model.id === "typesafe/jev-router"))) return [];
	// Current follows Pi's own effort mapping, including aliases selected in the chat.
	if (followChat) return getSupportedThinkingLevels(model);
	// Codex maps some levels to a different effort (e.g. Sol minimal → low).
	return getSupportedThinkingLevels(model).filter((level) => model.api !== "openai-codex-responses" ||
		level === "off" || (model.thinkingLevelMap?.[level] ?? level) === level);
}

function lessonModel(ctx: ExtensionContext, key: string, chat: ExtensionContext["model"]) {
	let model = chat;
	if (key !== CURRENT) {
		const slash = key.indexOf("/"); // Model IDs themselves can contain slashes.
		if (slash <= 0) return;
		model = ctx.modelRegistry.find(key.slice(0, slash), key.slice(slash + 1));
	}
	if (model && ctx.modelRegistry.hasConfiguredAuth(model)) return { writer: model, levels: levels(model, key === CURRENT) };
}

const isClaude = (provider?: string) => provider === "claude-bridge" || provider === "anthropic";

function cheaperKeys(ctx: ExtensionContext, settings: Settings): string[] {
	if (settings.cheaper) return JSON.parse(settings.cheaper);
	const sonnet = ["claude-bridge/claude-sonnet-5-6", "anthropic/claude-sonnet-5-6"];
	return [sonnet.find((key) => lessonModel(ctx, key, undefined)) ?? sonnet[0], "openai-codex/gpt-6.2-sol"];
}

/** The usable cheaper models, and the one to prefer for this chat. */
function cheaperModels(ctx: ExtensionContext, settings: Settings, chat: ExtensionContext["model"]) {
	const offered = cheaperKeys(ctx, settings).flatMap((key) => {
		const found = lessonModel(ctx, key, undefined);
		const thinking = found?.levels.find((level) => level === "medium") ?? found?.levels[0];
		return found && thinking ? [{ key, ...found, thinking }] : [];
	});
	const preferred = offered.find(({ key, writer }) => settings.cheaperDefault === AUTO
		? writer.provider === chat?.provider || isClaude(writer.provider) && isClaude(chat?.provider) : key === settings.cheaperDefault);
	return { offered: preferred ? [preferred, ...offered.filter((model) => model !== preferred)] : offered, preferred };
}

/** Pi's price for reading the context once without a cache. Claude bills it as a cache write, for an hour through Claude Bridge. */
function estimate(model: NonNullable<ExtensionContext["model"]>, tokens: number | null | undefined) {
	if (!tokens || !model.cost) return "";
	const claude = isClaude(model.provider);
	const { total } = calculateCost(model, {
		input: claude ? 0 : tokens, output: 0, cacheRead: 0, cacheWrite: claude ? tokens : 0, cacheWrite1h: model.provider === "claude-bridge" ? tokens : 0,
		totalTokens: tokens, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	});
	return total ? ` · about $${total.toFixed(2)}` : "";
}

function formatIdle(ms: number) {
	const minutes = Math.floor(ms / 60_000);
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** Pi closes its screen before it announces a quit, so the same dialog runs in the plain terminal. */
function askInTerminal(title: string, options: string[], signal: AbortSignal): Promise<string | undefined> {
	return new Promise((resolve) => {
		const ui = new TuiMainScreen(new ProcessTerminal());
		let finished = false;
		const finish = (answer?: string) => {
			if (finished) return;
			finished = true;
			signal.removeEventListener("abort", cancel);
			process.stdin.off("end", cancel);
			dialog.dispose();
			ui.removeChild(dialog);
			ui.requestRender();
			setTimeout(() => { ui.stop(); resolve(answer); }, 50); // Lets the render above erase the dialog.
		};
		const cancel = () => finish();
		const dialog = new ExtensionSelectorComponent(title, options, finish, cancel, { tui: ui, timeout: QUESTION_MS });
		signal.addEventListener("abort", cancel, { once: true });
		process.stdin.once("end", cancel);
		ui.addChild(dialog);
		ui.setFocus(dialog);
		ui.start();
		if (signal.aborted) cancel();
	});
}

type Completion = { taskId: number; signal: AbortSignal; waitUntil: (work: Promise<unknown>) => void };

async function database() {
	const directory = join(getAgentDir(), "afterword");
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	chmodSync(directory, 0o700);
	const path = join(directory, "afterword.db");
	closeSync(openSync(path, "a", 0o600));
	chmodSync(path, 0o600);
	const { DatabaseSync } = await import("node:sqlite");
	const db = new DatabaseSync(path);
	try {
		db.exec(`PRAGMA busy_timeout = 0;
			CREATE TABLE IF NOT EXISTS afterwords (
				id INTEGER PRIMARY KEY,
				session_id TEXT NOT NULL,
				context_hash TEXT NOT NULL,
				task_id INTEGER,
				reason TEXT NOT NULL,
				cwd TEXT NOT NULL,
				model TEXT NOT NULL,
				thinking_level TEXT,
				cost REAL,
				created_at TEXT NOT NULL,
				note TEXT NOT NULL,
				UNIQUE (session_id, context_hash)
			);
			CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
			CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
		const columns = new Set(db.prepare("PRAGMA table_info(afterwords)").all().map((column) => column.name));
		for (const [name, type] of [["thinking_level", "TEXT"], ["cost", "REAL"], ["fallback_for", "TEXT"]]) {
			if (!columns.has(name)) db.exec(`ALTER TABLE afterwords ADD COLUMN ${name} ${type}`);
		}
		return db;
	} catch (error) { db.close(); throw error; }
}

type Database = Awaited<ReturnType<typeof database>>;

function readSettings(db: Database): Settings {
	const values = new Map(db.prepare("SELECT key, value FROM settings").all().map((row) => [row.key, String(row.value)]));
	const settings = { ...DEFAULTS };
	// A lesson model and its thinking level belong together: never complete half a pair.
	if (values.has(SETTING_KEYS.model) || values.has(SETTING_KEYS.thinking)) settings.model = settings.thinking = "";
	for (const key of Object.keys(SETTING_KEYS) as (keyof Settings)[]) settings[key] = values.get(SETTING_KEYS[key]) ?? settings[key];
	return settings;
}

// Another Pi session may have changed the provider while this menu was open.
function saveSettings(db: Database, previous: Settings, next: Settings) {
	db.exec("BEGIN IMMEDIATE");
	try {
		const current = readSettings(db);
		const changed = (from: Settings, to: Settings) => (Object.keys(SETTING_KEYS) as (keyof Settings)[]).filter((key) => from[key] !== to[key]);
		const stale = changed(previous, current).length > 0;
		if (!stale) {
			const save = db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value");
			for (const key of changed(current, next)) save.run(SETTING_KEYS[key], next[key]);
		}
		db.exec("COMMIT");
		return { stale, settings: stale ? current : next };
	} catch (error) {
		db.exec("ROLLBACK");
		throw error;
	}
}

/** Pi's own request conversion when images are blocked: each run of images becomes one placeholder. */
export function withoutImages(messages: Message[]): Message[] {
	return messages.map((message) => {
		if (message.role !== "user" && message.role !== "toolResult" || !Array.isArray(message.content) || !message.content.some((block) => block.type === "image")) return message;
		const content = message.content.map((block) => block.type === "image" ? { type: "text" as const, text: IMAGES_BLOCKED } : block);
		return { ...message, content: content.filter((block, i) => !(i > 0 && [block, content[i - 1]].every((part) => part.type === "text" && part.text === IMAGES_BLOCKED))) } as Message;
	});
}

type RunOptions = { forceSystemPrompt?: string; hiddenTools?: string[] };
/** The last chat request after other extensions' context hooks, and how many session messages it covered. */
type SentRequest = { messages: Parameters<typeof convertToLlm>[0]; recorded: number };

type Diagnostics = { outcome?: string; reason?: string; expired?: Expired };
const diagnostics = (entry: SessionEntry) => entry.type === "custom" && entry.customType === "pi-afterword" ? entry.data as Diagnostics | undefined : undefined;

/** When the chat's prompt cache was last used, and the last lesson skipped since. Mirrors predictMiss in pi-cache-guard. */
function lastUse(branch: SessionEntry[]): { used?: number; skipped?: Diagnostics } {
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		// A failed request may never have reached the cache.
		if (entry.type !== "message" || entry.message.role !== "assistant" || entry.message.stopReason === "error" || entry.message.stopReason === "aborted") continue;
		const { message } = entry;
		// Pi can record a refresh before the response that was still streaming.
		const used = branch.reduce((latest, other) => other.type === "usage" && other.kind === "cache_warm" && other.provider === message.provider &&
			(other.model === message.model || other.model === message.responseModel) ? Math.max(latest, Date.parse(other.timestamp) || 0) : latest, message.timestamp);
		return { used, skipped: branch.slice(index + 1).map(diagnostics).findLast((data) => data?.outcome === "skipped") };
	}
	return {};
}

/** `/pi-afterword skip` is part of the session, so it survives reloading and resuming. */
const isOff = (ctx: ExtensionContext) => ctx.sessionManager.getEntries().map(diagnostics).findLast((data) => data?.outcome === "off" || data?.outcome === "on")?.outcome === "off";

/** No full transcript is persisted; state-only Pinote entries do not affect the key. */
function snapshot(pi: ExtensionAPI, ctx: ExtensionContext, { forceSystemPrompt: forcedPrompt, hiddenTools = [] }: RunOptions = {}, request?: SentRequest) {
	// Raw active-branch history survives compaction and extension reloads.
	// Turns from before this Pi process do not count: resuming a chat is not new work.
	// Each saved note restarts the count: a few more turns rarely hold another lesson.
	let turns = 0;
	const branch = ctx.sessionManager.getBranch();
	for (const entry of branch) {
		if (entry.type === "message" && entry.message.role === "assistant" && Date.parse(entry.timestamp) >= performance.timeOrigin) turns++;
		else if (diagnostics(entry)?.outcome === "saved") turns = 0;
	}
	if (turns < MIN_AGENT_TURNS) return;
	const messages = ctx.sessionManager.buildSessionProjection().messages;
	if (!messages.some((message) => message.role === "compactionSummary" || message.role === "branchSummary" ||
		message.role === "assistant" && message.content.some((block) => block.type === "text" || block.type === "toolCall"))) return;
	let history = convertToLlm(messages);
	const conversation = serializeConversation(history);
	if (!conversation.trim()) return;
	const hash = createHash("sha256").update(conversation).digest("hex");
	// Repeat what extensions made of the last request, so the provider's prompt cache still matches.
	if (request && request.recorded <= messages.length) history = convertToLlm([...request.messages, ...messages.slice(request.recorded)]);
	// Pi leaves hidden declarations out after every extension hook.
	if (hiddenTools.length) history = history.map((message) => {
		if (message.role !== "system") return message;
		const { toolsAdded, toolsRemoved, ...rest } = message;
		const added = toolsAdded?.filter((tool) => !hiddenTools.includes(tool.name)), removed = toolsRemoved?.filter((tool) => !hiddenTools.includes(tool.name));
		return { ...rest, ...(added?.length ? { toolsAdded: added } : {}), ...(removed?.length ? { toolsRemoved: removed } : {}) };
	});
	// Like Pi, send a prompt an extension replaced for the last run instead of the recorded ones.
	if (forcedPrompt !== undefined) {
		const current = getCurrentSystemMessage(history);
		history = [{ role: "system", content: forcedPrompt, ...(current?.toolsAdded ? { toolsAdded: current.toolsAdded } : {}), timestamp: current?.timestamp ?? Date.now() },
			...history.filter((message) => message.role !== "system")];
	}
	const settings = pi.getSettings();
	return {
		history: settings.images?.blockImages ? withoutImages(history) : history, hash, sessionId: ctx.sessionManager.getSessionId(), cwd: ctx.cwd,
		showProgress: settings.terminal?.showTerminalProgress ?? !!process.env.KITTY_WINDOW_ID,
		model: ctx.model, thinking: pi.getThinkingLevel(), thinkingBudgets: settings.thinkingBudgets, busy: !ctx.isIdle(),
		...lastUse(branch),
	};
}

async function record(ctx: ExtensionContext, state: NonNullable<ReturnType<typeof snapshot>>, reason: Reason, taskId: number | undefined, signal: AbortSignal, deadline: () => number, generation: Generation, ask: (title: string, options: string[]) => Promise<string | undefined>, onGenerating: (settings: LessonSettings) => void): Promise<string | undefined> {
	const check = () => {
		signal.throwIfAborted();
		if (performance.now() >= deadline()) throw new Failure("timed out");
	};
	const storage = async <T>(work: () => T | Promise<T>): Promise<T> => {
		try { return await work(); }
		catch (error) { throw error instanceof Failure || signal.aborted ? error : new Failure("database error", detail(error)); }
	};
	check();
	const { history, hash, sessionId, cwd, busy } = state;
	const { attempts } = generation;
	if (isOff(ctx)) {
		if (state.skipped?.reason === OFF) return; // Said once per response.
		throw new Skipped(OFF);
	}
	const saved = await storage(async () => {
		const db = await database();
		try { return db.prepare("SELECT id FROM afterwords WHERE session_id = ? AND context_hash = ?").get(sessionId, hash) ? undefined : readSettings(db); }
		finally { db.close(); }
	});
	if (!saved) return;
	const settings = resolveAuto(saved, state.model);
	// Resolve Current from the trigger snapshot, not a later chat or a shortening retry.
	let followChat = settings.model === CURRENT;
	let selected = lessonModel(ctx, settings.model, state.model);
	const requested = followChat ? state.thinking : settings.thinking;
	generation.settings = { model: selected ? modelKey(selected.writer) : settings.model, thinking: requested };
	let thinking = selected?.levels.find((level) => level === requested);
	if (!selected || !thinking) throw new Failure("lesson model or thinking unavailable");
	const { offered, preferred } = cheaperModels(ctx, saved, state.model);
	// A skip holds until the next response, even if the cache is warmed or the chat model switched, unless the setting changed or a cheaper model is usable now.
	if (state.skipped?.expired?.setting === saved.expired && !(saved.expired === USE_CHEAPER && preferred)) return;
	if (state.model && modelKey(selected.writer) === modelKey(state.model)) {
		const idle = Date.now() - (state.used ?? Date.now());
		const own = { key: modelKey(state.model), ...selected, thinking };
		let choice: typeof own | undefined = own;
		if (idle > CACHE_LIFETIME_MS) {
			if (busy || !ctx.isIdle()) throw new Failure("agent busy");
			const expired: Expired = generation.expired = { idleMinutes: Math.floor(idle / 60_000), setting: saved.expired };
			if (saved.expired === SKIP) throw new Skipped("cache expired");
			if (saved.expired === USE_CHEAPER) {
				choice = preferred;
				if (!choice) throw new Skipped("cheaper model unavailable");
			} else {
				// The chat's own model is listed once, with the lesson's configured thinking.
				const writers = offered.map((model) => model.key === own.key ? own : model);
				if (!writers.includes(own)) writers.push(own);
				const tokens = ctx.getContextUsage()?.tokens;
				const facts = [own.key, ...(tokens ? [`${Math.round(tokens / 1000)}k tokens of context`] : []), `idle for ${formatIdle(idle)}`];
				const options = ["Skip lesson", ...writers.map((option) => `Send chat to ${option.key} (${option.thinking})${estimate(option.writer, tokens)}`)];
				const answer = await ask(`Afterword: the prompt cache has expired. Write a lesson anyway?\n${facts.join(" · ")}\nEsc or no answer skips the lesson`, options);
				check();
				choice = answer === undefined ? undefined : writers[options.indexOf(answer) - 1];
				expired.answer = choice?.key ?? (answer === undefined ? "none" : "skip");
				if (!choice) throw new Skipped("cache expired");
			}
		}
		if (choice !== own) {
			followChat = false;
			selected = choice;
			thinking = choice.thinking;
			generation.settings = { model: choice.key, thinking };
		}
	}
	// Anthropic can opt into server-side model substitution. Never change the chat's registry entry.
	let { writer } = selected;
	if (writer.compat && "allowedFallbackModels" in writer.compat) {
		writer = { ...writer, compat: { ...writer.compat, allowedFallbackModels: [] } };
	}
	// The request never enters the session. Continuation state and Codex's per-session WebSocket
	// (SSE still sends the session's cache key) stay with the real conversation.
	// Codex can use the first historical effort as the request baseline, overriding reasoning.
	// Following the chat keeps it: dropping it would change the request and miss the chat's cache.
	const messagesForLesson = followChat ? history : history.map((message) => message.role === "assistant" && message.providerThinkingLevel !== undefined
		? { ...message, providerThinkingLevel: undefined } : message);
	let messages: Message[] = [...messagesForLesson, { role: "user", content: INSTRUCTION, timestamp: Date.now() }];
	const options: SimpleStreamOptions = { reasoning: thinking === "off" ? undefined : thinking, sessionId, disableContinuation: true, transport: "sse" };
	if (followChat) options.thinkingBudgets = state.thinkingBudgets;
	let result, author, note: string;
	while (true) {
		check(); // Never start a request whose result could not be saved.
		// A running turn takes precedence over the lesson request.
		// Checked before each request: nothing awaits between this and sending it.
		if (busy || !ctx.isIdle()) throw new Failure("agent busy");
		if (!attempts.length) onGenerating(generation.settings);
		const attempt: Attempt = { started: performance.now() };
		attempts.push(attempt);
		// A shortening request carries the note, which a provider error may echo: keep its detail out of the log.
		const safe = (text?: string) => attempts.length === 1 ? text?.slice(0, 200) : undefined;
		try {
			result = await ctx.modelRegistry.streamSimple(writer, { messages }, { ...options, signal }).result();
		} catch (error) {
			throw signal.aborted ? error : new Failure("model error", safe(detail(error)));
		} finally { attempt.ms = Math.round(performance.now() - attempt.started); }
		author ??= result;
		attempt.stopReason = result.stopReason;
		attempt.usage = result.usage;
		// Only the chat's own model and thinking can reuse its cache. Providers may report no usage for failed requests.
		if (attempts.length === 1 && state.model && modelKey(writer) === modelKey(state.model) && thinking === state.thinking) {
			const { input = 0, cacheRead = 0, cacheWrite = 0 } = attempt.usage ?? {};
			const tokens = input + cacheRead + cacheWrite;
			if (tokens) {
				generation.cache = { read: cacheRead, tokens, miss: cacheRead < tokens / 2 };
				logCache({ session: sessionId, trigger: reason, ...generation.settings, ...generation.cache, cost: attempt.usage?.cost?.total });
			}
		}
		note = result.content.filter((block) => block.type === "text").map((block) => block.text).join(" ").replace(/\s+/gu, " ").trim();
		attempt.words = note ? note.split(" ").length : 0;
		check();
		if (result.stopReason !== "stop") throw new Failure(result.stopReason === "error" ? "model error" : "incomplete response", safe(result.errorMessage));
		if (!note || /[\u0000-\u001f\u007f-\u009f]/u.test(note)) throw new Failure("invalid note");
		if (attempt.words <= MAX_WORDS) {
			if (note.length > 2000) throw new Failure("invalid note");
			break;
		}
		// Overlong text is never cut: the model shortens its own note in the same conversation.
		if (attempts.length > RETRY_WORDS.length) throw new Failure("note too long");
		messages = [...messages, result, { role: "user", content: shorten(attempt.words, RETRY_WORDS[attempts.length - 1]), timestamp: Date.now() }];
	}
	return storage(async () => {
		const db = await database();
		try {
			db.exec("BEGIN IMMEDIATE"); // Never wait for locks during shutdown.
			check();
			const inserted = db.prepare("INSERT OR IGNORE INTO afterwords (session_id, context_hash, task_id, reason, cwd, model, thinking_level, cost, created_at, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
				.run(sessionId, hash, taskId ?? null, reason, cwd, `${author.provider ?? writer.provider}/${author.responseModel ?? author.model ?? writer.id}`, thinking, totalCost(attempts), new Date().toISOString(), note);
			check();
			db.exec("COMMIT");
			return inserted.changes ? note : undefined;
		} catch (error) {
			try { db.exec("ROLLBACK"); } catch { /* BEGIN may have failed. */ }
			throw error;
		} finally { db.close(); }
	});
}

/** Pi's settings submenu: a titled, type-to-filter select list. */
function settingPicker(theme: Theme, keybindings: Keybindings, title: string, description: string, options: string[], current: string, onSelect: (value: string) => void, onCancel: () => void): Component {
	const search = new Input();
	let list: SelectList;
	const filter = (preselect?: string) => {
		const values = search.getValue() ? fuzzyFilter(options, search.getValue(), (option) => option) : options;
		list = new SelectList(values.map((value) => ({ value, label: value })), Math.min(values.length, 10), getSelectListTheme());
		if (preselect !== undefined && values.includes(preselect)) list.setSelectedIndex(values.indexOf(preselect));
		list.onSelect = (item) => onSelect(item.value);
		list.onCancel = onCancel;
	};
	filter(current);
	search.onSubmit = () => list.handleInput("\r");
	const container = new Container();
	container.addChild(new Text(theme.bold(theme.fg("accent", title)), 0, 0));
	container.addChild(new Spacer(1));
	container.addChild(new Text(theme.fg("muted", description), 0, 0));
	container.addChild(new Spacer(1));
	container.addChild(search);
	container.addChild(new Spacer(1));
	container.addChild({ render: (width: number) => list.render(width), invalidate: () => list.invalidate(), handleMouse: (event) => list.handleMouse?.(event) } as Component);
	container.addChild(new Spacer(1));
	container.addChild(new Text(theme.fg("dim", "  Type to filter · Enter to select · Esc to go back"), 0, 0));
	// The container itself, so Pi's mouse routing reaches the list.
	return Object.assign(container, {
		handleInput(data: string) {
			if (["up", "down", "pageUp", "pageDown", "confirm", "cancel"].some((name) => keybindings.matches(data, `tui.select.${name}` as Parameters<Keybindings["matches"]>[1]))) list.handleInput(data);
			else {
				search.handleInput(data);
				filter();
			}
		},
	});
}
type Custom = Parameters<Parameters<ExtensionContext["ui"]["custom"]>[0]>;
type Theme = Custom[1];
type Keybindings = Custom[2];

async function showSettings(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
	let db: Database | undefined;
	try {
		db = await database();
		const storage = db;
		let settings = readSettings(storage);
		const models = ctx.modelRegistry.getAvailable().filter((model) => levels(model).length).map(modelKey).sort();
		const choices = (key: string) => lessonModel(ctx, key, ctx.model)?.levels ?? [];
		const isMode = (key: string) => key === AUTO || key === CURRENT;
		await ctx.ui.custom<void>((tui, theme, keybindings, done) => {
			const header = new Text("", 1, 0);
			const thinkingItem: SettingItem = { id: "thinking", label: "Thinking", currentValue: settings.thinking };
			const pickThinking: SettingItem["submenu"] = (current, close) => {
				const supported = choices(settings.model);
				return settingPicker(theme, keybindings, "Lesson thinking", supported.length ? settings.model : "Choose an available model first.",
					supported, current, close, () => close());
			};
			const apply = (next: Settings) => {
				try {
					const result = saveSettings(storage, settings, next);
					settings = result.settings;
					if (result.stale) ctx.ui.notify("Afterword settings changed in another session. Check the new values and try again.", "warning");
				} catch {
					ctx.ui.notify("Afterword settings could not be saved.", "error");
				}
				update();
			};
			const cheaperHelp = "Ask offers all of these. The chosen model's provider receives the full context.";
			const pickCheaper: SettingItem["submenu"] = (_, close) => {
				// Rows keep their item objects, so a toggle can update its label. Long model IDs push the value off the row.
				const state = (key: string) => {
					const on = cheaperKeys(ctx, settings).includes(key);
					return { label: `${on ? "[x]" : "[ ]"} ${key}`, currentValue: on ? "offered" : "off" };
				};
				const keys = [...new Set([...models, ...cheaperKeys(ctx, settings)])].sort();
				const items: SettingItem[] = keys.map((key) => ({ id: key, ...state(key), values: ["offered", "off"] }));
				const picker = new SettingsList(items, 10, getSettingsListTheme(), (id, value) => {
					// The order they were picked in is the order Ask lists them in.
					const cheaper = [...cheaperKeys(ctx, settings).filter((key) => key !== id), ...(value === "offered" ? [id] : [])];
					apply({ ...settings, cheaper: JSON.stringify(cheaper), cheaperDefault: cheaper.includes(settings.cheaperDefault) ? settings.cheaperDefault : AUTO });
					for (const item of items) Object.assign(item, state(item.id));
				}, () => close(), { enableSearch: true });
				const first = keys.find((key) => cheaperKeys(ctx, settings).includes(key));
				if (first) picker.selectItem(first);
				const container = new Container();
				container.addChild(new Text(theme.bold(theme.fg("accent", "Cheaper models")), 0, 0));
				container.addChild(new Spacer(1));
				container.addChild(new Text(theme.fg("muted", cheaperHelp), 0, 0));
				container.addChild(new Spacer(1));
				container.addChild(picker);
				return Object.assign(container, { handleInput: (data: string) => picker.handleInput(data) });
			};
			const list = new SettingsList([
				{
					id: "model", label: "Model", currentValue: settings.model,
					description: "Auto uses Sol medium for Codex chats and each other chat's own model. The lesson's provider receives the full context.",
					submenu: (_, close) => {
						// Keep Auto and Current beside the saved choice even in catalogs with hundreds of models.
						const options = models.filter((key) => key !== settings.model);
						if (models.includes(settings.model)) options.unshift(settings.model);
						options.unshift(AUTO, CURRENT);
						return settingPicker(theme, keybindings, "Lesson model",
							"Auto uses Sol medium for Codex chats and the chat's own model and thinking otherwise. Current always follows the chat. A fixed model receives every session's full context.",
							options, settings.model, close, () => close());
					},
				},
				thinkingItem,
				{
					id: "expired", label: "Expired cache", currentValue: settings.expired, values: [ASK, SKIP, USE_CHEAPER],
					description: `What to do when the chat's own model would write the lesson after 1 hour idle, at full input price. Ask skips after ${QUESTION_MS / 1000} seconds without an answer, or if the terminal closes.`,
				},
				{ id: "cheaper", label: "Cheaper models", currentValue: "", description: cheaperHelp, submenu: pickCheaper },
				{
					id: "cheaperDefault", label: "Default cheaper model", currentValue: settings.cheaperDefault,
					description: "Used by Use cheaper model and listed first by Ask. Auto picks the one from the chat's provider: Sonnet for Claude chats, Sol for Codex chats.",
					submenu: (_, close) => settingPicker(theme, keybindings, "Default cheaper model",
						"Used by Use cheaper model and listed first by Ask. Auto picks the one from the chat's provider.",
						[AUTO, ...cheaperKeys(ctx, settings)], settings.cheaperDefault, close, () => close()),
				},
				{
					id: "reset", label: "Reset to defaults", currentValue: "", values: [""],
					description: "Auto: Sol medium for Codex chats, otherwise the chat's model and thinking. Expired cache: Ask, with Sonnet and Sol.",
				},
			], 6, getSettingsListTheme(), (id, value) => {
				let next: Settings;
				if (id === "model" && isMode(value)) next = { ...settings, model: value, thinking: value };
				else if (id === "model") {
					const supported = choices(value);
					const thinking = supported.find((level) => level === settings.thinking) ??
						supported.find((level) => level === "medium") ?? supported[0];
					if (!thinking) {
						update();
						ctx.ui.notify("Lesson model unavailable.", "error");
						return;
					}
					next = { ...settings, model: value, thinking };
				} else if (id === "reset") next = DEFAULTS;
				else next = { ...settings, [id]: value };
				apply(next);
			}, () => done());
			const update = () => {
				const mode = isMode(settings.model);
				const resolved = resolveAuto(settings, ctx.model);
				const followChat = resolved.model === CURRENT;
				const thinking = followChat ? pi.getThinkingLevel() : resolved.thinking;
				const model = followChat ? ctx.model && modelKey(ctx.model) : resolved.model;
				const available = choices(resolved.model).some((level) => level === thinking);
				const status = available ? theme.fg("muted", " · Changes save immediately") : theme.fg("warning", " · Unavailable — lessons will be skipped");
				header.setText(theme.bold(theme.fg("accent", "Afterword settings")) + status);
				thinkingItem.description = mode ? "Set by the model choice. Choose a fixed model to set thinking separately." :
					"Applies to lessons and shortening retries, independently of chat settings.";
				thinkingItem.submenu = mode ? undefined : pickThinking;
				list.updateValue("model", mode && model ? `${settings.model} (${model})` : settings.model);
				list.updateValue("thinking", mode ? `${settings.model} (${thinking})` : thinking);
				list.updateValue("expired", settings.expired);
				list.updateValue("cheaper", cheaperKeys(ctx, settings).join(", ") || "none");
				list.updateValue("cheaperDefault", settings.cheaperDefault === AUTO ? `${AUTO} (${cheaperModels(ctx, settings, ctx.model).preferred?.key ?? "none"})` : settings.cheaperDefault);
				tui.requestRender();
			};
			const container = new Container();
			container.addChild(new DynamicBorder());
			container.addChild(new Spacer(1));
			container.addChild(header);
			container.addChild(new Spacer(1));
			container.addChild(list);
			container.addChild(new DynamicBorder());
			update();
			return Object.assign(container, {
				capturesViewportInput: list.capturesViewportInput,
				handleInput(data: string) {
					list.handleInput(data);
					tui.requestRender();
				},
			});
		});
	} catch {
		ctx.ui.notify("Afterword settings could not be opened.", "error");
	} finally { db?.close(); }
}

/** Closing a terminal ends stdin just before SIGHUP arrives. Without other work, Node would exit in between. */
const awaitSignal = () => { setTimeout(() => {}, 1000); };

export default function (pi: ExtensionAPI): void {
	if (process.env.PI_DELEGATE_CHILD === "1" || process.env.PI_REVIEW_WRAPPER_ACTIVE === "1") return;
	pi.registerCommand("pi-afterword", {
		description: "Browse saved afterwords; `settings` sets the lesson model and expired-cache behavior; `skip` turns the lesson off or on for this session",
		handler: async (args, ctx) => {
			if (ctx.mode !== "tui") {
				ctx.ui.notify("/pi-afterword requires interactive mode.", "error");
				return;
			}
			if (args.trim() === "settings") return showSettings(pi, ctx);
			if (args.trim() === "skip") {
				const off = !isOff(ctx);
				pi.appendEntry("pi-afterword", { outcome: off ? "off" : "on" });
				if (off) for (const controller of generating) controller.abort();
				ctx.ui.notify(off ? "Afterword off for this session. Run /pi-afterword skip again to turn it back on." : "Afterword on for this session.", "info");
				return;
			}
			let notes;
			let reviewed = 0; // Notes up to this ID have been reviewed; 0 means none.
			try {
				const db = await database();
				try {
					notes = db.prepare("SELECT id, note, created_at, cwd, reason, task_id, model, fallback_for, thinking_level, cost FROM afterwords ORDER BY created_at DESC, id DESC").all();
					// A hand-edited marker may be text or exceed Number's range, which node:sqlite refuses to read.
					const marker = db.prepare("SELECT MIN(value, ?) AS value FROM state WHERE key = 'reviewed_through' AND typeof(value) = 'integer'").get(Number.MAX_SAFE_INTEGER)?.value;
					if (typeof marker === "number" && Number.isSafeInteger(marker) && marker > 0) reviewed = marker;
				} finally { db.close(); }
			} catch {
				ctx.ui.notify("Saved afterwords could not be read.", "error");
				return;
			}
			if (!notes.length) {
				ctx.ui.notify("No saved afterwords yet. Settings: /pi-afterword settings", "info");
				return;
			}
			let selected = 0;
			let listTop = 0;
			let markerChanged = false; // Labels may rewrap, so the saved scroll offset no longer fits.
			while (true) {
				const index = await ctx.ui.custom<number | "reviewed" | "settings" | undefined>((tui, theme, keybindings, done) => {
					const scroll = new ScrollView(new Text(), { scrollbar: "hidden" });
					let starts: number[] = [];
					let previousWidth: number | undefined;
					let previousHeight: number | undefined;
					let wrapped: string[][] = []; // Unselected notes at the last width. Wrapping them all again takes longer than a frame.
					let revealSelection = markerChanged;
					markerChanged = false;
					const border = () => new DynamicBorder((text) => theme.fg("border", text));
					return {
						capturesViewportInput: true,
						render(width: number) {
							const header = new Container();
							header.addChild(border());
							header.addChild(new Spacer(1));
							header.addChild(new Text(theme.fg("accent", theme.bold(`Afterwords · ${notes.length} saved · newest first`)), 1, 0));
							header.addChild(new Spacer(1));
							// Short, narrow terminals drop the footer's blank lines so the list keeps its row budget.
							const footer = (spaced: boolean) => {
								const footer = new Container();
								footer.addChild(new Text(theme.fg("dim", `${selected + 1}/${notes.length} · ${reviewed ? `reviewed #${reviewed}` : "none reviewed"} · ${notes.filter((row) => Number(row.id) > reviewed).length} new`), 1, 0));
								if (spaced) footer.addChild(new Spacer(1));
								footer.addChild(new Text(rawKeyHint("↑↓", "navigate") + "  " +
									keyHint("tui.select.pageUp", "up") + "  " + keyHint("tui.select.pageDown", "down") + "  " +
									keyHint("tui.select.confirm", "details") + "  " + rawKeyHint("r", "reviewed") + "  " + rawKeyHint("s", "settings") + "  " + keyHint("tui.select.cancel", "close"), 1, 0));
								if (spaced) footer.addChild(new Spacer(1));
								footer.addChild(border());
								return footer.render(width);
							};
							const above = header.render(width);
							const budget = tui.terminal.rows - above.length - 5;
							let below = footer(true);
							if (budget - below.length < 1) below = footer(false);
							const height = Math.max(1, budget - below.length);
							const indent = Math.min(3, Math.max(0, width - 1));
							const lines: string[] = [];
							starts = [];
							if (width !== previousWidth) wrapped = [];
							// SelectList truncates rows; Text supplies full, terminal-column-aware wrapping instead.
							const wrap = (i: number, active: boolean) => {
								const row = notes[i];
								const label = theme.fg(active ? "accent" : "muted", `#${row.id} · ${String(row.created_at).slice(0, 16).replace("T", " ")} · ${row.model}${row.fallback_for ? ` (fallback for ${row.fallback_for})` : ""} · thinking: ${row.thinking_level ?? "unknown"} · cost: ${formatCost(row.cost)}${Number(row.id) > reviewed ? "" : " · reviewed"}`);
								const text = new Text(`${label}\n${theme.fg(active ? "accent" : "text", String(row.note))}`, 0, 0);
								return [...text.render(width - indent).map((line, j) => (active && j === 0 && indent === 3 ? theme.fg("accent", " → ") : " ".repeat(indent)) + line), ""];
							};
							for (let i = 0; i < notes.length; i++) {
								starts.push(lines.length);
								lines.push(...(i === selected ? wrap(i, true) : wrapped[i] ??= wrap(i, false)));
							}
							starts.push(lines.length);
							scroll.updateLayout(lines.length, height, () => tui.requestRender());
							if (previousWidth === undefined) scroll.scrollTo(listTop);
							else if (previousWidth !== width || previousHeight !== height) revealSelection = true;
							if (revealSelection) {
								const start = starts[selected];
								const end = starts[selected + 1] - 1;
								scroll.scrollTo(start < scroll.scrollTop || end - start > height ? start : Math.max(scroll.scrollTop, end - height));
								revealSelection = false;
							}
							previousWidth = width;
							previousHeight = height;
							listTop = scroll.scrollTop;
							return [...above, ...lines.slice(listTop, listTop + height), ...below];
						},
						invalidate() { wrapped = []; }, // The theme may have changed.
						handleInput(data: string) {
							if (keybindings.matches(data, "tui.select.cancel")) { done(undefined); return; }
							if (keybindings.matches(data, "tui.select.confirm")) { done(selected); return; }
							if (data === "r") { done("reviewed"); return; }
							if (keybindings.matches(data, "tui.select.up") || data === "k") {
								selected = Math.max(0, selected - 1);
								revealSelection = true;
							} else if (keybindings.matches(data, "tui.select.down") || data === "j") {
								selected = Math.min(notes.length - 1, selected + 1);
								revealSelection = true;
							} else if (keybindings.matches(data, "tui.select.pageUp") || keybindings.matches(data, "tui.select.pageDown")) {
								scroll.scrollBy((keybindings.matches(data, "tui.select.pageUp") ? -1 : 1) * scroll.viewportHeight);
								selected = Math.max(0, starts.findLastIndex((start, i) => i < notes.length && start <= scroll.scrollTop));
							} else if (data === "s") { done("settings"); return; } // After navigation: `s` may be bound to it.
							listTop = scroll.scrollTop;
							tui.requestRender();
						},
					};
				});
				if (index === undefined) return;
				if (index === "settings") {
					await showSettings(pi, ctx);
					continue;
				}
				if (index === "reviewed") {
					const answer = (await ctx.ui.input(`Reviewed through note ID (now ${reviewed}, selected ${notes[selected].id}; 0 starts fresh)`))?.trim();
					if (!answer) continue;
					const value = Number(answer);
					if (!/^\d+$/.test(answer) || !Number.isSafeInteger(value)) {
						ctx.ui.notify("Reviewed marker unchanged: enter a whole note ID, or 0.", "error");
						continue;
					}
					try {
						const db = await database();
						try {
							db.prepare("INSERT INTO state (key, value) VALUES ('reviewed_through', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(value);
						} finally { db.close(); }
						reviewed = value;
						markerChanged = true;
					} catch {
						ctx.ui.notify("Reviewed marker could not be saved.", "error");
					}
					continue;
				}
				const row = notes[index];
				await ctx.ui.custom<void>((tui, _theme, keybindings, done) => {
					const text = new Text(`${row.note}\n\n${row.created_at} · ${row.model}${row.fallback_for ? ` (fallback for ${row.fallback_for})` : ""} · thinking: ${row.thinking_level ?? "unknown"} · cost: ${formatCost(row.cost)}\n${row.reason}${row.task_id === null ? "" : ` · task ${row.task_id}`}\n${row.cwd}`, 0, 0);
					const scroll = new ScrollView(text, { scrollbar: "hidden" });
					return {
						capturesViewportInput: true,
						render(width: number) {
							const lines = text.render(Math.max(1, width - 2));
							const height = Math.max(1, tui.terminal.rows - 16); // Reserve native dialog chrome and Pi's footer.
							scroll.updateLayout(lines.length, height, () => tui.requestRender());
							const description = lines.slice(scroll.scrollTop, scroll.scrollTop + height).join("\n");
							return new ExtensionSelectorComponent(`Afterword #${row.id} · ${scroll.scrollTop + 1}/${lines.length}`,
								["Back"], () => done(), () => done(), { description }).render(width);
						},
						invalidate() { text.invalidate(); },
						handleInput(data: string) {
							if (keybindings.matches(data, "tui.select.confirm") || keybindings.matches(data, "tui.select.cancel")) done();
							else if (keybindings.matches(data, "tui.select.up")) scroll.scrollBy(-1);
							else if (keybindings.matches(data, "tui.select.down")) scroll.scrollBy(1);
							else if (keybindings.matches(data, "tui.select.pageUp")) scroll.scrollBy(-scroll.viewportHeight);
							else if (keybindings.matches(data, "tui.select.pageDown")) scroll.scrollBy(scroll.viewportHeight);
						},
					};
				});
			}
		},
	});
	let shuttingDown: ShutdownTrigger | undefined;
	let unsubscribe: (() => void) | undefined;
	let lifetime = new AbortController();
	const active = new Map<string, Promise<void>>();
	// Pi forgets a per-run replacement prompt once the run settles. It sets forceSystemPrompt on
	// these shared options after all before_agent_start handlers; a run may still fail to start.
	let pendingOptions: RunOptions | undefined;
	let runOptions: RunOptions | undefined;
	let request: SentRequest | undefined;
	pi.on("before_agent_start", (event) => { pendingOptions = event.systemPromptOptions; });
	pi.on("context_with_system", (event, ctx) => {
		request = { messages: event.messages, recorded: ctx.sessionManager.buildSessionProjection().messages.length };
	});
	pi.on("session_compact", () => { request = undefined; }); // Its messages were summarized.
	// A real turn that starts during generation takes precedence over the afterword request.
	const generating = new Set<AbortController>();
	let question: AbortController | undefined;
	pi.on("session_tree", () => { // The run and any unfinished lesson belonged to the branch just left.
		runOptions = request = undefined;
		for (const controller of generating) controller.abort();
	});
	// Direct model requests bypass Pi's turn progress. Refresh OSC 9;4 at Kitty's tab animation rate.
	let progress: ReturnType<typeof setInterval> | "agent" | undefined;
	const stopProgress = (handoff = false) => {
		if (!progress) return;
		if (progress !== "agent") clearInterval(progress);
		progress = handoff ? "agent" : undefined;
		if (!handoff) process.stdout.write("\x1b]9;4;0\x1b\\");
	};
	pi.on("agent_start", () => {
		runOptions = pendingOptions;
		stopProgress(true); // Don't clear the new turn's indicator.
		for (const controller of generating) controller.abort();
	});
	pi.on("agent_settled", () => {
		// Kitty can show our progress even when Pi's own terminal progress is off.
		if (progress === "agent") stopProgress();
	});

	// Async converts snapshot/setup exceptions into registered work, not bus errors.
	const leaveAfterword = async (ctx: ExtensionContext, reason: Reason, taskId?: number, source?: AbortSignal): Promise<void> => {
		const started = performance.now();
		let deadline = started + DEADLINE_MS;
		const state = snapshot(pi, ctx, runOptions, request);
		if (!state) return Promise.resolve();
		// Done followed by quit or /new shares in-flight work, even if Done added messages meanwhile.
		const key = state.sessionId;
		if (active.has(key)) return active.get(key)!;
		const controller = new AbortController();
		const signal = AbortSignal.any([controller.signal, lifetime.signal]);
		// Pinote can tear down first on quit or /new; our own awaited shutdown hook finishes this work.
		const onSourceAbort = () => { if (!isShutdownTrigger(source?.reason)) controller.abort(); };
		generating.add(controller);
		source?.addEventListener("abort", onSourceAbort, { once: true });
		if (source?.aborted) onSourceAbort();
		let timer: ReturnType<typeof setTimeout>;
		let timedOut = false;
		const startTimer = () => { timer = setTimeout(() => { timedOut = true; controller.abort(); }, Math.max(0, deadline - performance.now())); };
		let onAbort: () => void;
		const interrupted = new Promise<never>((_resolve, reject) => {
			onAbort = () => reject(new Error("Afterword interrupted"));
			signal.addEventListener("abort", onAbort, { once: true });
			if (signal.aborted) onAbort();
			startTimer();
		});
		const quitting = () => shuttingDown === "quit" || source?.reason === "quit";
		const notify = (message: string) => {
			if (quitting() && !process.stdin.isRaw) console.log(message);
			else ctx.ui.notify(message, "info");
		};
		const show = (message: string) => {
			if (shuttingDown === "new" || source?.reason === "new") {
				const file = ctx.sessionManager.getSessionFile();
				const notices = newSessionNotices.get(file) ?? [];
				notices.push(message);
				newSessionNotices.set(file, notices);
			} else if (quitting() && process.stdin.isRaw) {
				// Signal shutdown runs before Pi restores the fullscreen terminal.
				process.once("exit", () => {
					try { writeSync(1, `${message}\n`); } catch { /* Terminal disconnected. */ }
				});
			} else notify(message);
		};
		const ask = async (title: string, options: string[]) => {
			if (quitting() && process.stdin.isRaw) return; // After a signal the terminal may be gone.
			clearTimeout(timer); // Time to answer is not time to write, except that Pinote keeps counting.
			question = new AbortController();
			const closed = AbortSignal.any([signal, question.signal]);
			try {
				return await (quitting() ? askInTerminal(title, options, closed) : ctx.ui.select(title, options, { signal: closed, timeout: QUESTION_MS }));
			} finally {
				question = undefined;
				deadline = Math.min(performance.now() + DEADLINE_MS, reason === "done" ? started + DONE_DEADLINE_MS : Infinity);
				if (!signal.aborted) startTimer();
			}
		};
		const generation: Generation = { attempts: [] };
		const { attempts } = generation;
		// Session-file diagnostics only: custom entries never reach the model or the conversation hash.
		let logged = false;
		const log = (outcome: string, failure?: Failure, skipped?: string) => {
			if (logged) return; // A failed notice must not relabel a saved note.
			logged = true;
			try {
				pi.appendEntry("pi-afterword", {
					outcome, trigger: reason, taskId, model: state.model && modelKey(state.model), writer: generation.settings?.model, thinkingLevel: generation.settings?.thinking,
					ms: Math.round(performance.now() - started), reason: skipped, expired: generation.expired, failure: failure?.category, detail: failure?.detail,
					// An interrupted request is still pending: report its elapsed time so far.
					attempts: attempts.map(({ started, ms, ...rest }) => ({ ms: ms ?? Math.round(performance.now() - started), ...rest })),
				});
			} catch { /* The session may already be closed or replaced. */ }
		};
		const work = Promise.race([record(ctx, state, reason, taskId, signal, () => deadline, generation, ask, (settings) => {
			if (state.showProgress && process.stdout.isTTY && (!progress || progress === "agent")) {
				const busy = () => process.stdout.write("\x1b]9;4;3\x1b\\");
				busy();
				progress = setInterval(busy, process.env.KITTY_WINDOW_ID ? 125 : 1000);
				progress.unref();
			}
			notify(`Generating afterword with ${settings.model} (${settings.thinking})…`);
		}), interrupted])
			.then((note) => {
				if (attempts.length) log(note ? "saved" : "duplicate");
				if (!note) return;
				const { cache } = generation;
				// Once the cache had expired, the miss was expected and accepted.
				const missed = cache?.miss && !generation.expired ? `\nCache miss: only ${cache.read.toLocaleString("en")} of ${cache.tokens.toLocaleString("en")} tokens were cached.` : "";
				show(`Afterword saved (cost ${formatCost(totalCost(attempts))}):\n${note}${missed}`);
			})
			.catch((error) => {
				if (error instanceof Skipped && !signal.aborted) {
					log("skipped", undefined, error.message);
					if (!(quitting() && process.stdin.isRaw)) show(`Afterword skipped: ${error.message}`);
					return;
				}
				const failure = timedOut ? new Failure("timed out") : signal.aborted ? new Failure("interrupted")
					: error instanceof Failure ? error : new Failure("unexpected error", detail(error));
				log("failed", failure);
				// Never show provider errors or generated text: only the category.
				if (!lifetime.signal.aborted && !source?.aborted) {
					if (reason === "done") ctx.ui.notify(`Afterword was not saved (${failure.category}). Task completion will continue.`, "warning");
					else console.error(`pi-afterword: note was not saved (${failure.category}).`);
				}
			})
			.finally(() => {
				clearTimeout(timer);
				signal.removeEventListener("abort", onAbort);
				// Rejected responses (e.g. a tool call) can leave a provider request open: end it.
				controller.abort();
				source?.removeEventListener("abort", onSourceAbort);
				generating.delete(controller);
				active.delete(key);
				if (!generating.size && progress !== "agent") stopProgress();
			});
		active.set(key, work);
		return work;
	};

	pi.on("session_start", async (event, ctx) => {
		unsubscribe?.();
		lifetime = new AbortController();
		shuttingDown = undefined;
		pendingOptions = runOptions = request = undefined;
		if (ctx.mode !== "tui") return;
		process.stdin.once("end", awaitSignal);
		if (event.reason === "new") {
			const notices = newSessionNotices.get(event.previousSessionFile);
			if (notices) {
				newSessionNotices.delete(event.previousSessionFile);
				ctx.ui.notify(notices.join("\n\n"), "info");
			}
		}
		unsubscribe = pi.events.on("pinote:task-completed", (data: unknown) => {
			if (!data || typeof data !== "object") return;
			const event = data as Completion;
			if (!Number.isSafeInteger(event.taskId) || event.taskId < 1 || !(event.signal instanceof AbortSignal) || typeof event.waitUntil !== "function") return;
			// Registration must happen synchronously: the shared bus does not await handlers.
			event.waitUntil(leaveAfterword(ctx, "done", event.taskId, event.signal));
		});
		if (event.reason !== "startup") return;
		try {
			let count = 0;
			const path = join(getAgentDir(), "afterword", "afterword.db");
			try {
				statSync(path);
				const { DatabaseSync } = await import("node:sqlite");
				const db = new DatabaseSync(path, { readOnly: true });
				try { count = db.prepare("SELECT COUNT(*) AS count FROM afterwords").get()!.count as number; }
				finally { db.close(); }
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
			// Native notifications are UI-only: no session entry or model context.
			ctx.ui.notify(`Afterwords: ${count}`, "info");
		} catch {
			ctx.ui.notify("Afterwords: unavailable.", "warning");
		}
	});
	pi.on("session_shutdown", async (event, ctx) => {
		try {
			if (isShutdownTrigger(event.reason) && ctx.mode === "tui") {
				shuttingDown = event.reason;
				// After a signal the terminal may be gone, and Pi exits 5 s after the first failed write: hold all output back.
				const { write } = process.stdout;
				const shown = progress;
				const signaled = event.reason === "quit" && process.stdin.isRaw;
				if (signaled) process.stdout.write = (...args: unknown[]) => {
					const written = args.at(-1);
					if (typeof written === "function") process.nextTick(written);
					return true;
				};
				question?.abort(); // Done's question has lost its screen; quitting skips like no answer.
				try { await leaveAfterword(ctx, event.reason); }
				finally {
					if (signaled) {
						process.stdout.write = write;
						progress ??= shown; // Its clearing was held back too.
					}
				}
			}
		} catch {
			console.error("pi-afterword: note was not saved (session context unavailable).");
		} finally {
			lifetime.abort();
			process.stdin.off("end", awaitSignal);
			stopProgress();
			unsubscribe?.();
			unsubscribe = undefined;
		}
	});
}

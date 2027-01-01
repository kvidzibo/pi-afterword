import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setImmediate as nextTick } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";

const piBin = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
const require = createRequire(piBin);
const tuiPath = fileURLToPath(import.meta.resolve("@earendil-works/pi-tui"));
const { createJiti } = require("jiti");
const afterword = await createJiti(import.meta.url, {
	alias: {
		"@earendil-works/pi-coding-agent": join(dirname(piBin), "index.js"),
		"@earendil-works/pi-tui": tuiPath,
	}, tryNative: false,
}).import(fileURLToPath(new URL("../index.ts", import.meta.url)), { default: true });
const { SessionManager } = await import(pathToFileURL(join(dirname(piBin), "core/session-manager.js")).href);
const { convertToLlm } = await import(pathToFileURL(join(dirname(piBin), "index.js")).href);
const { getCurrentSystemPrompt } = await import("@earendil-works/pi-ai");
const startRun = (handlers: Map<string, Function>, ctx: unknown, forceSystemPrompt?: string, started = true, hiddenTools: string[] = []) => {
	const systemPromptOptions: any = { sections: {}, hiddenTools };
	handlers.get("before_agent_start")!({ type: "before_agent_start", prompt: "", systemPromptOptions }, ctx);
	if (forceSystemPrompt !== undefined) systemPromptOptions.forceSystemPrompt = forceSystemPrompt; // Pi sets it after all handlers.
	if (started) handlers.get("agent_start")!({ type: "agent_start" }, ctx);
};
const themeModule = await import(pathToFileURL(join(dirname(piBin), "modes/interactive/theme/theme.js")).href);
themeModule.initTheme("dark");
const { getKeybindings, visibleWidth } = await import(pathToFileURL(tuiPath).href);

test("command browses saved messages across projects without generating or modifying notes", async () => {
	const temp = mkdtempSync("/tmp/pi-afterword-browser-test-");
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = temp;
	let command: any;
	const notices: string[] = [];
	const details: string[] = [];
	const plain = (lines: string[]) => lines.map(stripVTControlCharacters);
	const compact = (text: string) => text.replace(/\s/gu, "");
	const note = (i: number) => `Message ${i}: Keep useful verified lessons accessible across sessions and projects without automatically injecting them into future model conversations.`;
	let browse: (component: any, terminal: { rows: number }) => void;
	let customCalls = 0;
	const ctx = {
		mode: "tui",
		ui: {
			notify: (message: string) => notices.push(message),
			select: async () => { assert.fail("Browsing uses one scrolling custom list, not select pagination"); },
			custom: async (factory: Function) => {
				customCalls++;
				assert.ok(customCalls <= 12, "Deterministic browsing must terminate");
				let closed = false;
				let result: unknown;
				const terminal = { rows: 70 };
				const component = factory({ terminal, requestRender: () => {} }, themeModule.theme, getKeybindings(), (value: unknown) => {
					assert.equal(closed, false, "Each custom view closes once");
					closed = true;
					result = value;
				});
				browse(component, terminal);
				assert.ok(closed, "Interactions close every custom view before returning");
				return result;
			},
		},
	};
	try {
		afterword({ registerCommand: (name: string, definition: any) => {
			assert.equal(name, "pi-afterword"); command = definition;
		}, on: () => {} });
		await command.handler("", { ...ctx, mode: "rpc" });
		assert.match(notices.pop()!, /requires interactive/);
		await command.handler("", ctx);
		assert.match(notices.pop()!, /No saved afterwords/);
		const db = new DatabaseSync(join(temp, "afterword", "afterword.db"));
		try {
			const insert = db.prepare("INSERT INTO afterwords (session_id, context_hash, task_id, reason, cwd, model, created_at, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
			for (let i = 1; i <= 7; i++) insert.run(`session-${i}`, `hash-${i}`, i === 7 ? 381 : null,
				i === 7 ? "done" : "quit", `/project-${i}`, "test/model", "2026-06-01T12:00:00.000Z", note(i));
			db.prepare("UPDATE afterwords SET model = 'test/other-model', thinking_level = 'minimal', cost = 0.02886 WHERE id = 7").run();
			const before = db.prepare("SELECT * FROM afterwords ORDER BY id").all();
			let lists = 0;
			let savedList: string[];
			browse = (component, terminal) => {
				const initial = plain(component.render(100)).join("\n");
				if (/Afterwords ·/.test(initial)) {
					lists++;
					if (lists === 1) {
						assert.match(initial, /7 saved · newest first/);
						assert.match(initial, /#7 · 2026-06-01 12:00 · test\/other-model · thinking: minimal · cost: \$0\.0289/);
						assert.match(initial, /#6 · 2026-06-01 12:00 · test\/model · thinking: unknown · cost: unknown/);
						assert.deepEqual([...initial.matchAll(/#(\d+) ·/g)].map((match) => Number(match[1])), [7, 6, 5, 4, 3, 2, 1]);
						for (let i = 1; i <= 7; i++) assert.ok(compact(initial).includes(compact(note(i))), `Full text of note ${i}, including beyond 60 characters`);
						assert.doesNotMatch(initial, /…|\.\.\./, "No preview ellipsis");
						const unselected = () => component.render(100).find((line: string) => line.includes("Message 6:"));
						const dark = unselected();
						themeModule.initTheme("light");
						component.invalidate();
						const light = unselected();
						themeModule.initTheme("dark");
						component.invalidate();
						assert.notEqual(light, dark, "Unselected notes follow a theme change");
						assert.equal(unselected(), dark);
					}
					terminal.rows = 24;
					const returned = component.render(60);
					assert.ok(returned.length <= terminal.rows - 5, "List leaves room for the native footer");
					if (lists > 1) assert.deepEqual(returned, savedList, "Details preserve list selection and exact scroll position");
					if (lists === 2) {
						for (const key of ["\u001b[B", "j", "\u001b[B", "j", "\u001b[B", "j"]) {
							component.handleInput(key); component.render(60);
						}
						assert.match(plain(component.render(60)).join("\n"), /7\/7/, "Arrows and j select beyond the old five-note page");
						for (const key of ["\u001b[A", "k", "j"]) { component.handleInput(key); component.render(60); }
						assert.match(plain(component.render(60)).join("\n"), /6\/7/);
					}
					savedList = component.render(60);
					component.handleInput(lists === 3 ? "\u001b" : "\r");
				} else {
					terminal.rows = 24;
					details.push(plain(component.render(60)).join("\n"));
					assert.match(details.at(-1)!, /Afterword #/);
					component.handleInput(details.length === 1 ? "\r" : "\u001b");
				}
			};
			await command.handler("", ctx);
			assert.equal(lists, 3);
			assert.equal(details.length, 2);
			assert.match(details[0], /Afterword #7/);
			assert.match(details[0], /future model conversations\./);
			assert.match(compact(details[0]), /test\/other-model·thinking:minimal·cost:\$0\.0289/);
			assert.match(details[0], /task 381/);
			assert.match(details[0], /\/project-7/);
			assert.match(details[1], /Afterword #2/);
			assert.match(compact(details[1]), /test\/model·thinking:unknown·cost:unknown/);
			assert.doesNotMatch(details[1], /task /);
			assert.deepEqual(db.prepare("SELECT * FROM afterwords ORDER BY id").all(), before);
			const longNote = `BEGIN ${Array(18).fill("界e\u0301".repeat(34)).join(" ")} END`;
			db.prepare("UPDATE afterwords SET note = ? WHERE id = 7").run(longNote);
			const longBefore = db.prepare("SELECT * FROM afterwords ORDER BY id").all();
			let longLists = 0;
			let longDetails = 0;
			browse = (component, terminal) => {
				terminal.rows = 24;
				const render = (width: number) => {
					const lines: string[] = component.render(width);
					assert.ok(lines.every((line) => visibleWidth(line) <= width), "Wrapping respects terminal columns, including wide and combining characters");
					return lines;
				};
				const start = render(40);
				if (/Afterwords ·/.test(plain(start).join("\n"))) {
					longLists++;
					assert.ok(start.length <= 19, "List height is bounded by rows minus five");
					if (longLists === 2) {
						assert.deepEqual(start, savedList, "Returning from a long detail restores a nonzero list scroll position");
						component.handleInput("\u001b");
						return;
					}
					assert.match(plain(start).join("\n"), /BEGIN/);
					const seen = [plain(start).join("\n")];
					let end = start;
					for (let i = 0; i < 100 && !/END/.test(plain(end).join("\n")); i++) {
						component.handleInput("\u001b[6~"); end = render(40); seen.push(plain(end).join("\n"));
					}
					assert.match(plain(end).join("\n"), /END/, "PgDn reaches the end of a note taller than the viewport");
					assert.doesNotMatch(seen.join("\n"), /…|\.\.\./);
					assert.match(plain(end).join("\n"), /1\/7/, "Line paging remains within the oversized first note");
					for (let i = 0; i < 100; i++) { component.handleInput("\u001b[5~"); render(40); }
					assert.deepEqual(render(40), start, "PgUp restores the beginning of full list content");
					terminal.rows = 18;
					const narrow = render(30);
					assert.ok(narrow.length <= 13, "Narrow resized list stays below rows minus five");
					component.handleInput("\u001b[6~");
					let narrowText = render(30);
					for (let i = 0; i < 10 && !/BEGIN/.test(plain(narrowText).join("\n")); i++) {
						component.handleInput("\u001b[6~"); narrowText = render(30);
						assert.ok(narrowText.length <= 13, "Paging keeps the narrow list bounded");
					}
					assert.match(plain(narrowText).join("\n"), /BEGIN/, "Narrow list can scroll from the wrapped metadata into its text");
					terminal.rows = 24;
					render(40);
					component.handleInput("\u001b[6~");
					savedList = render(40);
					assert.notDeepEqual(savedList, start, "Detail is opened with a nonzero list scroll offset");
					component.handleInput("\r");
				} else {
					longDetails++;
					assert.match(plain(start).join("\n"), /Afterword #7/);
					assert.ok(start.length <= 21, "Detail leaves room for the native footer");
					assert.match(plain(start).join("\n"), /BEGIN/);
					for (let i = 0; i < 30; i++) { component.handleInput("\u001b[6~"); render(40); }
					assert.match(plain(render(40)).join("\n"), /END/);
					terminal.rows = 18;
					assert.ok(render(30).length <= 15, "Resize keeps the detail bounded");
					for (let i = 0; i < 100; i++) { component.handleInput("\u001b[5~"); render(30); }
					assert.match(plain(render(30)).join("\n"), /BEGIN/);
					component.handleInput("\u001b");
				}
			};
			await command.handler("", ctx);
			assert.equal(longLists, 2);
			assert.equal(longDetails, 1);
			assert.deepEqual(db.prepare("SELECT * FROM afterwords ORDER BY id").all(), longBefore, "Browsing is read-only; no model APIs are provided");
			const answers = ["5", "x", undefined, "0"];
			const headers: string[] = [];
			const marker = () => db.prepare("SELECT value FROM state WHERE key = 'reviewed_through'").get()?.value;
			const stored: unknown[] = [];
			browse = (component) => {
				const view = plain(component.render(100)).join("\n");
				headers.push(view.match(/(?:none reviewed|reviewed #\d+) · \d+ new/)![0]);
				stored.push(marker());
				assert.equal([...view.matchAll(/ · reviewed *$/gm)].length, /reviewed #5/.test(headers.at(-1)!) ? 5 : 0);
				component.handleInput(answers.length ? "r" : "\u001b");
			};
			customCalls = 0;
			await command.handler("", { ...ctx, ui: { ...ctx.ui, input: async () => answers.shift() } });
			assert.deepEqual(headers, ["none reviewed · 7 new", "reviewed #5 · 2 new", "reviewed #5 · 2 new", "reviewed #5 · 2 new", "none reviewed · 7 new"]);
			assert.deepEqual(stored, [undefined, 5, 5, 5, 0], "Only a whole number changes the stored marker");
			assert.match(notices.pop()!, /marker unchanged/);
			db.exec("UPDATE state SET value = 9223372036854775807");
			headers.length = 0;
			browse = (component) => {
				headers.push(plain(component.render(100)).join("\n").match(/(?:none reviewed|reviewed #\d+) · \d+ new/)![0]);
				component.handleInput("\u001b");
			};
			await command.handler("", ctx);
			db.exec("UPDATE state SET value = 'oops'");
			await command.handler("", ctx);
			assert.deepEqual(headers, [`reviewed #${Number.MAX_SAFE_INTEGER} · 0 new`, "none reviewed · 7 new"], "Hand-edited markers beyond Number's range or of another type still open the list");
			assert.deepEqual(db.prepare("SELECT * FROM afterwords ORDER BY id").all(), longBefore);
			db.exec("DROP TABLE afterwords; CREATE TABLE afterwords (id INTEGER)");
			await command.handler("", ctx);
			assert.match(notices.pop()!, /could not be read/);
		} finally { db.close(); }
	} finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		rmSync(temp, { recursive: true, force: true });
	}
});

test("legacy databases retain saved models and unknown thinking levels across repeated opens", async () => {
	const temp = mkdtempSync("/tmp/pi-afterword-upgrade-");
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = temp;
	mkdirSync(join(temp, "afterword"));
	const db = new DatabaseSync(join(temp, "afterword", "afterword.db"));
	try {
		db.exec(`CREATE TABLE afterwords (
			id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, context_hash TEXT NOT NULL,
			task_id INTEGER, reason TEXT NOT NULL, cwd TEXT NOT NULL, model TEXT NOT NULL,
			created_at TEXT NOT NULL, note TEXT NOT NULL, UNIQUE (session_id, context_hash)
		);
		INSERT INTO afterwords VALUES (1, 'session', 'hash', NULL, 'quit', '/project',
			'legacy/original-model', '2026-06-01T12:00:00.000Z', 'Keep the verified lesson.');`);
		const original = db.prepare("SELECT * FROM afterwords").get();
		let command: any;
		afterword({ registerCommand: (_name: string, definition: any) => { command = definition; }, on: () => {} });
		const ctx = { mode: "tui", ui: {
			notify: () => assert.fail("Legacy notes should remain browsable"),
			custom: async (factory: Function) => {
				const component = factory({ terminal: { rows: 30 }, requestRender: () => {} }, themeModule.theme, getKeybindings(), () => {});
				const text = component.render(120).map(stripVTControlCharacters).join("\n");
				assert.match(text, /#1 · 2026-06-01 12:00 · legacy\/original-model · thinking: unknown · cost: unknown/);
				assert.match(text, /Keep the verified lesson\./);
			},
		} };
		await command.handler("", ctx);
		await command.handler("", ctx);
		assert.partialDeepStrictEqual(db.prepare("SELECT thinking_level, cost FROM afterwords").get(), { thinking_level: null, cost: null });
		const { thinking_level, cost, fallback_for, ...saved } = db.prepare("SELECT * FROM afterwords").get()!;
		assert.deepEqual(saved, { ...original });
	} finally {
		db.close();
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		rmSync(temp, { recursive: true, force: true });
	}
});

test("startup count is UI-only, read-only, and limited to interactive launches", async () => {
	const temp = mkdtempSync("/tmp/pi-afterword-count-");
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = temp;
	const path = join(temp, "afterword", "afterword.db");
	const handlers = new Map<string, Function>();
	const notices: unknown[] = [];
	const session = SessionManager.inMemory(temp);
	const pi = {
		on: (event: string, handler: Function) => handlers.set(event, handler),
		registerCommand: () => {},
		events: { on: () => () => {} },
	}; // No message, entry, or model APIs: using any would fail the test.
	const ctx = {
		mode: "tui", sessionManager: session,
		ui: { notify: (message: string, type: string) => notices.push({ message, type }) },
	};
	const start = (reason = "startup", mode = "tui") => handlers.get("session_start")!({ reason }, { ...ctx, mode });
	try {
		afterword(pi);
		const entries = structuredClone(session.getEntries());
		const projection = session.buildSessionProjection();
		await start();
		assert.deepEqual(notices.pop(), { message: "Afterwords: 0", type: "info" });
		assert.equal(existsSync(dirname(path)), false, "Startup does not create storage");
		mkdirSync(dirname(path));
		const db = new DatabaseSync(path);
		try {
			db.exec("CREATE TABLE afterwords (note TEXT); INSERT INTO afterwords VALUES ('first'), ('second')");
		} finally { db.close(); }
		const bytes = readFileSync(path);
		await start();
		assert.deepEqual(notices.pop(), { message: "Afterwords: 2", type: "info" });
		assert.deepEqual(readFileSync(path), bytes, "Counting never changes stored notes");
		for (const reason of ["reload", "new", "resume", "fork"]) await start(reason);
		for (const mode of ["rpc", "json", "print"]) await start("startup", mode);
		assert.deepEqual(notices, [], "No count outside interactive process startup");
		assert.deepEqual(session.getEntries(), entries, "No persisted count entry");
		assert.deepEqual(session.buildSessionProjection(), projection, "No model context changes");
		if (process.getuid?.() !== 0) {
			chmodSync(dirname(path), 0o000);
			try {
				await start();
				assert.deepEqual(notices.pop(), { message: "Afterwords: unavailable.", type: "warning" }, "Access failure is not an empty database");
			} finally { chmodSync(dirname(path), 0o700); }
		}
		writeFileSync(path, "not a database");
		await start();
		assert.deepEqual(notices.pop(), { message: "Afterwords: unavailable.", type: "warning" });
		assert.equal(readFileSync(path, "utf8"), "not a database", "Unreadable storage is not repaired or overwritten");
	} finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		rmSync(temp, { recursive: true, force: true });
	}
});

// Real Pi projection and SQLite, deterministic provider only.
const sol = { provider: "openai-codex", id: "gpt-6.2-sol", api: "openai-codex-responses", reasoning: true };
/** Selects Sol Medium by default, as saved by /pi-afterword settings. */
const choose = (temp: string, model = "openai-codex/gpt-6.2-sol", thinking = "medium") => {
	mkdirSync(join(temp, "afterword"), { recursive: true });
	const db = new DatabaseSync(join(temp, "afterword", "afterword.db"));
	try {
		db.exec("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
		db.prepare("INSERT OR REPLACE INTO settings VALUES ('lesson_model', ?), ('lesson_thinking', ?)").run(model, thinking);
	} finally { db.close(); }
};
const generating = "Generating afterword with openai-codex/gpt-6.2-sol (medium)…";

test("afterwords survive Done and quit once, reject invalid output, and cannot save after timeout", async (t) => {
	const temp = mkdtempSync("/tmp/pi-afterword-test-");
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = temp;
	const path = join(temp, "afterword", "afterword.db");
	const terminal: string[] = [];
	t.mock.method(console, "log", (message: string) => terminal.push(message));
	const handlers = new Map<string, Function>();
	const listeners = new Map<string, Function>();
	const notices: string[] = [];
	const logs: any[] = [];
	let thinking = "high";
	const settings: any = { thinkingBudgets: { high: 4096 } };
	const busy = "\x1b]9;4;3\x1b\\", clear = "\x1b]9;4;0\x1b\\";
	const progress: string[] = [];
	const kitty = process.env.KITTY_WINDOW_ID;
	const tty = process.stdout.isTTY;
	process.env.KITTY_WINDOW_ID = "1";
	process.stdout.isTTY = true;
	t.after(() => {
		process.stdout.isTTY = tty;
		if (kitty === undefined) delete process.env.KITTY_WINDOW_ID;
		else process.env.KITTY_WINDOW_ID = kitty;
	});
	const write = process.stdout.write.bind(process.stdout);
	t.mock.method(process.stdout, "write", (...args: Parameters<typeof write>) => {
		const [chunk] = args;
		if (typeof chunk !== "string" || !chunk.startsWith("\x1b]9;4;")) return write(...args);
		progress.push(chunk);
		return true;
	});
	const pi = {
		registerCommand: () => {},
		on: (event: string, handler: Function) => handlers.set(event, handler),
		events: { on: (event: string, handler: Function) => { listeners.set(event, handler); return () => { listeners.delete(event); }; } },
		appendEntry: (customType: string, data: any) => { assert.equal(customType, "pi-afterword"); logs.push(data); },
		getThinkingLevel: () => thinking,
		getSettings: () => structuredClone(settings),
	};
	let note = "Keep completion hooks outside Pinote's serial queue so callbacks can query task state without deadlocking the final database write operation. Keep the waitUntil registration synchronous to prevent task completion races.";
	const usage = { input: 2, output: 40, cacheRead: 9000, cacheWrite: 30, totalTokens: 9072, cost: { input: 0, output: 0.0008, cacheRead: 0.0018, cacheWrite: 0.0002, total: 0.0028 } };
	const result = () => ({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: note }], usage });
	let calls = 0;
	const requests: any[][] = [];
	let provider: () => Promise<any> = async () => result();
	const session = SessionManager.inMemory(temp);
	const append = (text: string) => {
		session.appendMessage({ role: "user", content: text, timestamp: Date.now() });
		session.appendMessage({ role: "assistant", content: [{ type: "text", text: `Verified ${text}` }], timestamp: Date.now(), stopReason: "stop" });
	};
	let idle = true;
	let replacedPrompt = false;
	const signals: AbortSignal[] = [];
	const ctx = {
		mode: "tui", hasUI: true, cwd: temp, sessionManager: session, isIdle: () => idle,
		model: { provider: "test", id: "afterword", contextWindow: 32768, reasoning: true },
		modelRegistry: { find: () => sol, hasConfiguredAuth: () => true, streamSimple(model: unknown, context: any, options: any) {
			calls++;
			assert.equal(model, sol, "Every request, including shortening, uses Sol");
			requests.push(context.messages);
			assert.ok(options.signal instanceof AbortSignal);
			signals.push(options.signal);
			const { signal: _signal, ...rest } = options;
			assert.deepEqual(rest, { reasoning: "medium",
				sessionId: session.getSessionId(), disableContinuation: true, transport: "sse" }, "Fixed effort independent of the session; no output cap or cache opt-out");
			if (/^That lesson has \d+ words; the limit is 30\. Rewrite it in at most \d+ words/.test(context.messages.at(-1).content)) {
				assert.deepEqual(context.messages.slice(0, -2), requests.at(-2), "Shortening continues the same conversation");
				assert.equal(context.messages.at(-2).role, "assistant");
				return { result: provider };
			}
			const history = convertToLlm(session.buildSessionProjection().messages);
			if (!settings.images?.blockImages && !replacedPrompt) assert.deepEqual(context.messages.slice(0, -1), history, "Repeats the session's own request");
			const question = context.messages.at(-1);
			assert.equal(question.role, "user");
			assert.match(question.content, /durable, non-obvious lesson you learned in this conversation/);
			assert.match(question.content, /If no such lesson exists, preserve the most consequential decision and its rationale/);
			assert.match(question.content, /Avoid PR status, test counts, completion summaries, and routine next steps/);
			assert.match(question.content, /Aim for at most 25 words; never exceed 30 whitespace-separated words/);
			assert.match(question.content, /do not call tools/);
			return { result: provider };
		} },
		ui: { notify: (message: string) => notices.push(message) },
	};
	const rows = () => {
		const db = new DatabaseSync(path);
		try { return db.prepare("SELECT * FROM afterwords ORDER BY id").all(); }
		finally { db.close(); }
	};
	const deleteLast = () => { // Later assertions count rows from before this case.
		const db = new DatabaseSync(path);
		try { db.exec("DELETE FROM afterwords WHERE id = (SELECT MAX(id) FROM afterwords)"); }
		finally { db.close(); }
	};
	const done = (signal = new AbortController().signal) => {
		const work: Promise<unknown>[] = [];
		listeners.get("pinote:task-completed")!({ taskId: 381, signal, waitUntil: (promise: Promise<unknown>) => work.push(promise) });
		assert.equal(work.length, 1, "Registers completion promise synchronously");
		return Promise.all(work);
	};
	try {
		afterword(pi);
		await handlers.get("session_start")!({ reason: "startup" }, ctx);
		await handlers.get("session_shutdown")!({ reason: "reload" }, ctx);
		assert.equal(calls, 0, "Reload never requests an afterword");
		assert.equal(listeners.size, 0);
		await handlers.get("session_start")!({ reason: "reload" }, ctx);
		await done();
		assert.equal(calls, 0, "Empty session has no afterword");
		for (let i = 0; i < 9; i++) append(`verified step ${i}`);
		const ninthTurn = session.getLeafId()!;
		append("abandoned tenth turn");
		session.branch(ninthTurn);
		await done();
		await handlers.get("session_shutdown")!({ reason: "quit" }, ctx);
		assert.equal(calls, 0, "Done and quit skip nine agent turns; abandoned branches do not count");
		assert.deepEqual(notices.splice(0), ["Afterwords: 0"]);
		assert.equal(existsSync(path), false, "Below the minimum does not create storage");
		choose(temp);
		await handlers.get("session_start")!({ reason: "reload" }, ctx);
		session.appendMessage({ role: "assistant", content: [{ type: "toolCall", id: "check", name: "bash", arguments: { command: "true" } }], timestamp: Date.now(), stopReason: "toolUse" });
		session.appendMessage({ role: "toolResult", toolCallId: "check", toolName: "bash", content: [{ type: "text", text: "Verified queue isolation" }], isError: false, timestamp: Date.now() });
		let finishDone!: (value: any) => void;
		provider = () => new Promise((resolve) => { finishDone = resolve; });
		const pinoteLifetime = new AbortController();
		assert.deepEqual(progress, [], "Skipped sessions don't flash the tab");
		t.mock.timers.enable({ apis: ["setInterval"] });
		const completing = done(pinoteLifetime.signal);
		for (let i = 0; i < 100 && !finishDone; i++) await nextTick();
		assert.equal(typeof finishDone, "function");
		assert.deepEqual(notices.splice(0), [generating]);
		assert.deepEqual(terminal, []);
		assert.deepEqual(progress, [busy]);
		t.mock.timers.tick(125);
		assert.deepEqual(progress, [busy, busy], "Refresh Kitty's tab animation while waiting");
		pinoteLifetime.abort("quit"); // Pinote’s earlier shutdown handler tears down its lifetime first.
		const quitting = handlers.get("session_shutdown")!({ reason: "quit" }, ctx);
		finishDone(result());
		await Promise.all([completing, quitting]);
		provider = async () => result();
		t.mock.timers.tick(250);
		t.mock.timers.reset();
		assert.deepEqual(progress.splice(0), [busy, busy, clear], "One shared indicator stops on save");
		assert.equal(calls, 1, "Concurrent Done and quit share one request");
		let saved = rows();
		assert.equal(saved.length, 1);
		assert.equal(saved[0].note, note);
		assert.deepEqual(terminal.splice(0), [`Afterword saved (cost $0.0028):\n${saved[0].note}`]);
		assert.equal(String(saved[0].note).split(" ").length, 30);
		assert.equal(saved[0].task_id, 381);
		assert.equal(saved[0].reason, "done");
		assert.equal(saved[0].session_id, session.getSessionId());
		assert.equal(saved[0].model, "openai-codex/gpt-6.2-sol");
		assert.equal(saved[0].thinking_level, "medium", "Ignore high session thinking");
		assert.equal(saved[0].fallback_for, null);
		assert.partialDeepStrictEqual(logs.at(-1), { model: "test/afterword", writer: "openai-codex/gpt-6.2-sol", thinkingLevel: "medium" });
		assert.equal(saved[0].cost, 0.0028);
		assert.deepEqual(logs.at(-1).attempts.map((attempt: any) => attempt.usage), [usage], "Diagnostics record token usage and cost");
		assert.equal(statSync(path).mode & 0o777, 0o600);
		assert.equal(statSync(dirname(path)).mode & 0o777, 0o700);
		assert.equal(listeners.size, 0, "Shutdown detaches completion listener");
		await handlers.get("session_start")!({ reason: "reload" }, ctx);
		await done();
		assert.equal(calls, 1, "SQLite deduplication survives extension reload");
		await handlers.get("session_shutdown")!({ reason: "new" }, ctx);
		assert.equal(calls, 1, "/new does not regenerate an unchanged Done lesson");
		assert.deepEqual(progress, [], "Duplicates don't flash the tab");
		assert.deepEqual(notices, []);
		assert.deepEqual(terminal, []);
		await handlers.get("session_start")!({ reason: "resume" }, ctx);
		append("new information");
		ctx.model.reasoning = false;
		thinking = "off";
		note = "New verified information can produce another afterword in the same session.";
		await handlers.get("session_shutdown")!({ reason: "new" }, ctx);
		saved = rows();
		assert.equal(saved.length, 2);
		assert.equal(saved[1].reason, "new");
		assert.deepEqual(progress.splice(0), [busy, clear]);
		assert.equal(saved[1].session_id, session.getSessionId());
		assert.equal(saved[1].thinking_level, "medium", "Ignore disabled session thinking");
		assert.equal(saved[1].task_id, null);
		afterword(pi); // /new binds a fresh extension instance before showing the note.
		await handlers.get("session_start")!({ reason: "new", previousSessionFile: session.getSessionFile() }, ctx);
		assert.deepEqual(notices.splice(0), [generating, `Afterword saved (cost $0.0028):\n${saved[1].note}`]);
		append("invalid response");
		note = Array(31).fill("word").join(" ");
		await done();
		assert.deepEqual(progress.splice(0), [busy, clear], "Retries share one indicator even on failure");
		assert.equal(rows().length, 2, "Overlong text is rejected, not silently cut");
		assert.deepEqual(notices.splice(0), [generating, "Afterword was not saved (note too long). Task completion will continue."]);
		assert.deepEqual(requests.slice(-3).map((request) => request.at(-1).content.match(/^That lesson has 31 words; the limit is 30\. Rewrite it in at most (\d+) words/)?.[1]),
			[undefined, "20", "15"], "Two shortening retries asking for fewer words, then give up");
		assert.partialDeepStrictEqual(logs.at(-1), { outcome: "failed", trigger: "done", taskId: 381, model: "test/afterword", failure: "note too long" });
		assert.deepEqual(logs.at(-1).attempts.map((attempt: any) => [attempt.stopReason, attempt.words]), [["stop", 31], ["stop", 31], ["stop", 31]]);
		assert.doesNotMatch(JSON.stringify(logs), /word word/, "Diagnostics never contain note text");
		const short = "The model shortened its own overlong note when asked.";
		settings.terminal = { showTerminalProgress: false };
		const replies = [Array(31).fill("word").join(" "), short];
		provider = async () => { note = replies.shift()!; return result(); };
		await done();
		provider = async () => result();
		assert.deepEqual(progress, [], "An explicit opt-out also applies in Kitty");
		delete settings.terminal;
		assert.equal(rows().at(-1)!.note, short);
		assert.equal(requests.at(-1)!.at(-2).content[0].text, Array(31).fill("word").join(" "), "The model sees its own rejected note");
		assert.partialDeepStrictEqual(logs.at(-1), { outcome: "saved", attempts: [{ words: 31, usage }, { words: 9, usage }] });
		assert.equal(rows().at(-1)!.cost, 0.0056, "Cost includes shortening requests");
		deleteLast();
		append("blocked images");
		const image = { type: "image", data: "aW1hZ2U=", mimeType: "image/png" };
		session.appendMessage({ role: "user", content: [{ type: "text", text: "See" }, image, image, { type: "text", text: "and" }, image], timestamp: Date.now() });
		settings.images = { blockImages: true };
		const entries = session.getEntries().length;
		await done();
		settings.images = { blockImages: false };
		assert.equal(session.getEntries().length, entries, "The request never enters the session");
		const blocked = "Image reading is disabled.";
		assert.deepEqual(requests.at(-1)!.at(-2).content, [{ type: "text", text: "See" }, { type: "text", text: blocked }, { type: "text", text: "and" }, { type: "text", text: blocked }], "Pi's blocked-image placeholders");
		assert.deepEqual(requests.at(-1)!.slice(0, -2), convertToLlm(session.buildSessionProjection().messages).slice(0, -1));
		deleteLast();
		append("run with a replaced prompt");
		const tool = { name: "bash", description: "Run a command", parameters: { type: "object", properties: {} } };
		session.appendMessage({ role: "system", content: "", sections: { project: "PROJECT-MARKER" }, toolsAdded: [tool], timestamp: Date.now() });
		session.appendMessage({ role: "system", content: "", sections: { project: null }, timestamp: Date.now() });
		append("after the system messages");
		const recordedPrompt = getCurrentSystemPrompt(convertToLlm(session.buildSessionProjection().messages));
		for (const forced of ["Prompt replaced for this run", recordedPrompt]) {
			startRun(handlers, ctx, forced);
			replacedPrompt = true;
			await done();
			replacedPrompt = false;
			const replaced = requests.at(-1)!;
			assert.partialDeepStrictEqual(replaced[0], { role: "system", content: forced, toolsAdded: [tool] }, "Pi's per-run prompt projection, even for identical text");
			assert.deepEqual(replaced.slice(1, -1), convertToLlm(session.buildSessionProjection().messages).filter((message: any) => message.role !== "system"));
			assert.doesNotMatch(JSON.stringify(replaced), /PROJECT-MARKER/, "Never sends recorded prompt sections Pi replaced");
			deleteLast();
		}
		startRun(handlers, ctx, undefined, false);
		append("after a run that failed to start");
		replacedPrompt = true;
		await done();
		replacedPrompt = false;
		assert.doesNotMatch(JSON.stringify(requests.at(-1)), /PROJECT-MARKER/, "Only a started run replaces the last run's prompt");
		deleteLast();
		handlers.get("session_tree")!({ type: "session_tree" }, ctx);
		append("after tree navigation");
		await done(); // The mock asserts the recorded history, system messages included.
		deleteLast();
		startRun(handlers, ctx);
		append("after an unforced run");
		await done();
		assert.match(JSON.stringify(requests.at(-1)), /PROJECT-MARKER/, "Unforced runs keep Pi's recorded system messages");
		deleteLast();
		startRun(handlers, ctx, undefined, true, ["hidden"]);
		const declared = [{ ...tool, name: "hidden" }, { ...tool, description: "Shortened by another extension" }];
		const rewritten = [{ role: "system", content: "Trimmed prompt", toolsAdded: declared, timestamp: 1 }, { role: "user", content: "Filtered history", timestamp: 2 }];
		handlers.get("context_with_system")!({ type: "context_with_system", messages: rewritten }, ctx);
		append("after the last request");
		replacedPrompt = true;
		await done();
		replacedPrompt = false;
		assert.deepEqual(requests.at(-1)!.slice(0, 2), [{ ...rewritten[0], toolsAdded: declared.slice(1) }, rewritten[1]], "Repeats the request other extensions rewrote, without hidden tools");
		assert.deepEqual(requests.at(-1)!.slice(2, -1), convertToLlm(session.buildSessionProjection().messages).slice(-2), "Adds exactly the messages since that request");
		deleteLast();
		handlers.get("session_compact")!({ type: "session_compact" }, ctx);
		append("after compaction");
		await done(); // The mock asserts the recorded history again.
		deleteLast();
		progress.length = 0;
		append("agent still running");
		idle = false;
		const beforeBusy = calls;
		await done();
		idle = true;
		assert.equal(calls, beforeBusy, "Never sends a session request during a running turn");
		assert.deepEqual(notices.splice(0).at(-1), "Afterword was not saved (agent busy). Task completion will continue.");
		assert.partialDeepStrictEqual(logs.at(-1), { outcome: "failed", failure: "agent busy", attempts: [] });
		const becomingBusy = done(); // A turn starts while the duplicate check is pending.
		idle = false;
		await becomingBusy;
		idle = true;
		assert.equal(calls, beforeBusy, "Idle is rechecked when the request would be sent");
		assert.equal(logs.at(-1).failure, "agent busy");
		assert.deepEqual(progress, [], "Busy skips leave the agent's indicator alone");
		let finishTurn!: (value: any) => void;
		provider = () => new Promise((resolve) => { finishTurn = resolve; });
		const overtaken = done();
		for (let i = 0; i < 100 && !finishTurn; i++) await nextTick();
		handlers.get("agent_start")!({ type: "agent_start" }, ctx);
		assert.equal(signals.at(-1)!.aborted, true, "A real turn ends the afterword request");
		finishTurn(result());
		await overtaken;
		assert.deepEqual(progress, [busy], "Don't clear the incoming turn's progress");
		handlers.get("agent_settled")!({}, ctx);
		assert.deepEqual(progress.splice(0), [busy, clear], "No stale progress when the turn settles");
		provider = async () => result();
		assert.equal(logs.at(-1).failure, "interrupted");
		notices.splice(0);
		append("tool call instead of a note");
		provider = async () => ({ stopReason: "toolUse", content: [{ type: "toolCall", id: "call", name: "bash", arguments: {} }], usage });
		await done();
		provider = async () => result();
		assert.partialDeepStrictEqual(logs.at(-1), { outcome: "failed", failure: "incomplete response", attempts: [{ stopReason: "toolUse" }] });
		assert.equal(signals.at(-1)!.aborted, true, "A rejected response's provider request is ended");
		append("reply over both limits");
		replies.push(Array(350).fill("sixsix").join(" "), short);
		provider = async () => { note = replies.shift()!; return result(); };
		await done();
		assert.equal(rows().at(-1)!.note, short, "A reply over the character limit is still shortened by its word count");
		append("provider echoes the rejected note");
		const secret = Array(31).fill("secret").join(" ");
		replies.push(secret);
		provider = async () => {
			if (!replies.length) return { stopReason: "error", errorMessage: `Invalid input: ${secret}`, content: [] };
			note = replies.shift()!; return result();
		};
		await done();
		assert.partialDeepStrictEqual(logs.at(-1), { outcome: "failed", failure: "model error", detail: undefined });
		provider = async () => ({ stopReason: "error", errorMessage: "429 rate limited", content: [] });
		await done();
		assert.partialDeepStrictEqual(logs.at(-1), { failure: "model error", detail: "429 rate limited" });
		assert.doesNotMatch(JSON.stringify(logs), /secret|sixsix/, "Diagnostics never contain note text, even echoed by the provider");
		deleteLast();
		notices.splice(0);
		const projection = session.buildSessionProjection.bind(session);
		session.buildSessionProjection = () => { throw new Error("isolated snapshot failure"); };
		const failedSnapshot = done(); // Must register its rejection rather than throw from the bus listener.
		await assert.rejects(failedSnapshot, /isolated snapshot failure/);
		session.buildSessionProjection = projection;
		append("expired elapsed deadline");
		note = "A valid result must not be saved after its elapsed deadline.";
		let elapsed = 0;
		const clock = t.mock.method(performance, "now", () => elapsed);
		provider = async () => { elapsed = 20_001; return result(); };
		await done();
		clock.mock.restore();
		assert.equal(rows().length, 2, "Elapsed deadline is enforced even before the timer can run");
		assert.equal(logs.at(-1).failure, "timed out");
		append("contended database write");
		const blocker = new DatabaseSync(path);
		try {
			provider = async () => { blocker.exec("BEGIN IMMEDIATE"); return result(); };
			await done(); // Must settle while the competing write lock is still held.
		} finally { blocker.exec("ROLLBACK"); blocker.close(); }
		assert.equal(rows().length, 2, "Write contention never queues a late insert");
		assert.equal(logs.at(-1).failure, "database error");
		append("cancelled response");
		const aborted = new AbortController(); aborted.abort();
		const beforeAbort = calls;
		await done(aborted.signal);
		assert.equal(calls, beforeAbort);

		append("hung provider");
		let release!: (value: any) => void;
		provider = () => new Promise((resolve) => { release = resolve; });
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const now = performance.now.bind(performance);
		const hung = t.mock.method(performance, "now", () => now() + elapsed);
		elapsed = 0;
		progress.length = 0;
		delete process.env.KITTY_WINDOW_ID;
		settings.terminal = { showTerminalProgress: true };
		const pending = done();
		for (let i = 0; i < 100 && !release; i++) await nextTick();
		assert.equal(typeof release, "function");
		elapsed = 20_000;
		t.mock.timers.tick(20_000);
		await pending;
		hung.mock.restore();
		assert.deepEqual(progress, [busy, clear], "Pi's terminal progress opt-in works outside Kitty and clears on timeout");
		assert.equal(logs.at(-1).failure, "timed out");
		assert.ok(logs.at(-1).attempts[0].ms >= 20_000, "A still-pending request reports its elapsed time");
		t.mock.timers.reset();
		note = "This late result must never be saved.";
		release(result());
		await nextTick();
		assert.equal(rows().length, 2, "An uncooperative provider cannot write after timeout");
		const keep = session.appendMessage({ role: "user", content: "Continue after compaction", timestamp: Date.now() });
		session.appendCompaction("Verified queue isolation; remaining checks pending.", keep, 1000);
		assert.deepEqual(session.buildSessionProjection().messages.map((message: any) => message.role), ["system", "compactionSummary", "user"], "Compaction keeps the prompt checkpoint");
		note = "Queue isolation was verified before compaction; finish the remaining checks.";
		provider = async () => ({ ...result(), provider: sol.provider, model: sol.id, responseModel: "gpt-6.2-sol-2026-12-01" });
		await handlers.get("session_shutdown")!({ reason: "quit" }, ctx);
		assert.equal(rows().length, 3, "Compacted-away assistant messages still support an afterword");
		assert.equal(rows()[2].model, "openai-codex/gpt-6.2-sol-2026-12-01", "Preserve the provider-reported model version");
		assert.equal(rows()[2].thinking_level, "medium", "Store the requested lesson level");
		assert.deepEqual(terminal, [generating, `Afterword saved (cost $0.0028):\n${rows()[2].note}`]);
		await handlers.get("session_start")!({ reason: "reload" }, ctx);
		await handlers.get("session_shutdown")!({ reason: "reload" }, ctx);
		await handlers.get("session_start")!({ reason: "startup" }, { ...ctx, mode: "rpc" });
		assert.equal(listeners.size, 0, "Noninteractive sessions never request notes");
	} finally {
		t.mock.timers.reset();
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		rmSync(temp, { recursive: true, force: true });
	}
});

test("another note in the same chat needs ten more agent turns", async (t) => {
	const temp = mkdtempSync("/tmp/pi-afterword-turns-");
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = temp;
	t.after(() => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		rmSync(temp, { recursive: true, force: true });
	});
	t.mock.method(console, "log", () => {});
	t.mock.method(console, "error", () => {});
	choose(temp);
	const session = SessionManager.inMemory(temp);
	const work = (turns: number) => {
		for (let i = 0; i < turns; i++) session.appendMessage({ role: "assistant", content: [{ type: "text", text: `Step ${i}` }], timestamp: Date.now(), stopReason: "stop" });
	};
	const handlers = new Map<string, Function>();
	let complete!: Function;
	afterword({
		registerCommand: () => {},
		on: (event: string, handler: Function) => handlers.set(event, handler),
		events: { on: (_event: string, handler: Function) => { complete = handler; return () => {}; } },
		getSettings: () => ({}), getThinkingLevel: () => "high",
		appendEntry: (type: string, data: unknown) => session.appendCustomEntry(type, data),
	});
	let calls = 0;
	let respond = async () => ({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "A lesson." }] });
	const ctx = {
		mode: "tui", model: sol, cwd: temp, sessionManager: session, isIdle: () => true, ui: { notify() {} },
		modelRegistry: { find: () => sol, hasConfiguredAuth: () => true, streamSimple: () => { calls++; return { result: respond }; } },
	};
	const quit = async () => {
		await handlers.get("session_shutdown")!({ reason: "quit" }, ctx);
		await handlers.get("session_start")!({ reason: "resume" }, ctx);
	};
	await handlers.get("session_start")!({ reason: "startup" }, ctx);
	work(10);
	for (const entry of session.getBranch()) entry.timestamp = new Date(performance.timeOrigin - 1000).toISOString();
	await quit();
	assert.equal(calls, 0, "Turns from before this Pi process do not count");
	work(10);
	const reply = respond;
	respond = async () => { throw new Error("offline"); };
	await quit();
	respond = reply;
	assert.equal(calls, 1);
	let finish!: Function;
	respond = () => new Promise((resolve) => { finish = async () => resolve(await reply()); });
	let completing!: Promise<unknown>;
	complete({ taskId: 1, signal: new AbortController().signal, waitUntil: (promise: Promise<unknown>) => { completing = promise; } });
	for (let i = 0; i < 100 && !finish; i++) await nextTick();
	session.appendCustomMessageEntry("pinote-context", "Task completed", false);
	const quitting = quit();
	await finish();
	await Promise.all([completing, quitting]);
	assert.equal(calls, 2, "A failed note does not restart the count, and quit shares Done's request even after Done adds a message");
	respond = reply;
	await quit();
	const noted = session.getLeafId()!;
	work(10);
	finish = undefined!;
	respond = () => new Promise((resolve) => { finish = async () => resolve(await reply()); });
	complete({ taskId: 1, signal: new AbortController().signal, waitUntil: (promise: Promise<unknown>) => { completing = promise; } });
	for (let i = 0; i < 100 && !finish; i++) await nextTick();
	session.branch(noted);
	handlers.get("session_tree")!({ type: "session_tree" }, ctx);
	await completing;
	assert.equal(session.getEntries().at(-1).data.failure, "interrupted", "A lesson from the branch just left never counts for the new one");
	calls = 2;
	respond = reply;
	work(9);
	await quit();
	assert.equal(calls, 2, "Messages and nine turns since the saved note are not enough");
	work(1);
	await quit();
	assert.equal(calls, 3, "Ten more turns allow another note");
});

test("closing the terminal keeps Pi alive for the lesson without writing to it", async (t) => {
	const temp = mkdtempSync("/tmp/pi-afterword-close-");
	const previous = process.env.PI_CODING_AGENT_DIR;
	const written: string[] = [];
	const write = (chunk: string, done?: () => void) => { written.push(chunk); done?.(); return true; };
	// A stand-in: holding back the real stdout would also drop the test runner's reports.
	const stdout = Object.getOwnPropertyDescriptor(process, "stdout")!;
	Object.defineProperty(process, "stdout", { configurable: true, value: { isTTY: true, write } });
	const { isRaw } = process.stdin;
	const exits = process.listeners("exit");
	process.env.PI_CODING_AGENT_DIR = temp;
	t.after(() => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		Object.defineProperty(process, "stdout", stdout);
		process.stdin.isRaw = isRaw;
		for (const listener of process.listeners("exit")) if (!exits.includes(listener)) process.off("exit", listener); // Prints the note.
		rmSync(temp, { recursive: true, force: true });
	});
	choose(temp);
	const session = SessionManager.inMemory(temp);
	const handlers = new Map<string, Function>();
	afterword({
		registerCommand: () => {},
		on: (event: string, handler: Function) => handlers.set(event, handler),
		events: { on: () => () => {} },
		getSettings: () => ({ terminal: { showTerminalProgress: true } }), getThinkingLevel: () => "high", appendEntry: () => {},
	});
	let calls = 0;
	const ctx = {
		mode: "tui", model: sol, cwd: temp, sessionManager: session, isIdle: () => true,
		ui: { notify: (message: string) => process.stdout.write(message) }, // Pi's screen updates end up here.
		modelRegistry: { find: () => sol, hasConfiguredAuth: () => true, streamSimple: () => {
			calls++;
			return { result: async () => {
				await new Promise<void>((resolve) => process.stdout.write("", () => resolve())); // Held-back writes still complete.
				return { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "A lesson." }] };
			} };
		} },
	};
	const leave = async (reason: string) => {
		for (let i = 0; i < 10; i++) session.appendMessage({ role: "assistant", content: [{ type: "text", text: `Step ${i}` }], timestamp: Date.now(), stopReason: "stop" });
		await handlers.get("session_shutdown")!({ reason }, ctx);
		assert.equal(process.stdout.write, write, "Output works again afterwards");
		return written.splice(0).join("");
	};
	const start = (reason: string) => handlers.get("session_start")!({ reason }, ctx);
	process.stdin.isRaw = true; // Pi restores the terminal only after a signal shutdown's handlers.
	const listeners = process.stdin.listenerCount("end");
	await start("resume");
	assert.match(await leave("new"), /Generating afterword/, "/new still reports progress");
	assert.equal(process.stdin.listenerCount("end"), listeners, "Sessions leave no listeners behind");
	await start("resume");
	assert.equal(process.stdin.listenerCount("end"), listeners + 1);
	const timers = () => process.getActiveResourcesInfo().filter((name) => name === "Timeout").length;
	const before = timers();
	process.stdin.emit("end");
	assert.ok(timers() > before, "Pi stays alive between the end of input and SIGHUP");
	await start("resume");
	assert.equal(await leave("quit"), "", "A write to a closed terminal would make Pi exit before the lesson is saved");
	assert.equal(calls, 2);
	const db = new DatabaseSync(join(temp, "afterword", "afterword.db"), { readOnly: true });
	try { assert.equal(db.prepare("SELECT COUNT(*) AS count FROM afterwords").get()!.count, 2); } finally { db.close(); }
});

test("Codex payloads repeat the chat's effort, or start at the chosen medium after a Sol High chat", async (t) => {
	const { streamSimple } = await import("@earendil-works/pi-ai/api/openai-codex-responses");
	const temp = mkdtempSync("/tmp/pi-afterword-effort-");
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = temp;
	t.after(() => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		rmSync(temp, { recursive: true, force: true });
	});
	const session = SessionManager.inMemory(temp);
	const model = { ...sol, input: ["text"], baseUrl: "https://example.invalid", compat: { supportsMidConvoEffort: true } };
	const reply = (text: string, effort: string) => ({
		role: "assistant", model: sol.id, provider: sol.provider, api: sol.api, providerThinkingLevel: effort,
		content: [{ type: "text", text }], stopReason: "stop", timestamp: Date.now(), usage: { totalTokens: 30 },
	});
	for (let i = 0; i < 10; i++) {
		session.appendMessage({ role: "user", content: `Step ${i}`, timestamp: Date.now() });
		session.appendMessage(reply("Checked", "high"));
	}
	const handlers = new Map<string, Function>();
	afterword({
		registerCommand: () => {},
		on: (event: string, handler: Function) => handlers.set(event, handler),
		getSettings: () => ({}), getThinkingLevel: () => "high", appendEntry: () => {},
	});
	// Exercise Pi's real Codex serializer but stop before any network request.
	const apiKey = `test.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test" } }))}.test`;
	const payloads: any[] = [];
	const efforts: string[] = [];
	const ctx = {
		mode: "tui", model, cwd: temp, sessionManager: session, isIdle: () => true, ui: { notify() {} },
		modelRegistry: {
			find: () => model, hasConfiguredAuth: () => true,
			streamSimple: (writer: any, context: any, options: any) => ({
				result: async () => {
					for (const message of context.messages) if (message.providerThinkingLevel) efforts.push(message.providerThinkingLevel);
					await streamSimple(writer, context, { ...options, apiKey, onPayload(body: any) {
						payloads.push(body);
						throw new Error("offline payload check");
					} }).result();
					return reply(payloads.length === 1 ? "long ".repeat(31) : "Shortened lesson.", "medium");
				},
			}),
		},
	};
	choose(temp, "Current", "Current");
	await handlers.get("session_shutdown")!({ reason: "new" }, ctx);
	assert.ok(efforts.includes("high"), "Following the chat repeats its efforts, so the request matches its cache");
	assert.equal(payloads[0].reasoning.effort, "high");
	payloads.length = efforts.length = 0;
	choose(temp);
	await handlers.get("session_start")!({ reason: "reload" }, { ...ctx, mode: "print" });
	session.appendMessage({ role: "user", content: "Another step", timestamp: Date.now() });
	const before = structuredClone(session.buildSessionProjection().messages);
	await handlers.get("session_shutdown")!({ reason: "new" }, ctx);
	assert.equal(payloads.length, 2, "Initial request and shortening");
	for (const body of payloads) {
		assert.equal(body.model, sol.id);
		assert.equal(body.reasoning.effort, "medium");
		assert.ok(!body.input.some((item: any) => item.type === "configuration_update" && item.reasoning?.effort !== "medium"));
	}
	assert.ok(!efforts.includes("high"), "Do not replay historical Sol High metadata");
	assert.deepEqual(session.buildSessionProjection().messages, before, "Preserve the original Sol High session");
});

test("settings default to Sol for Codex chats and the chat's own model otherwise, ignore legacy routing and never fall back", async (t) => {
	const temp = mkdtempSync("/tmp/pi-afterword-settings-test-");
	const previous = process.env.PI_CODING_AGENT_DIR;
	const previousState = process.env.XDG_STATE_HOME;
	process.env.PI_CODING_AGENT_DIR = temp;
	process.env.XDG_STATE_HOME = join(temp, "state");
	const terminal: string[] = [];
	const errors: string[] = [];
	t.mock.method(console, "log", (message: string) => terminal.push(message));
	t.mock.method(console, "error", (message: string) => errors.push(message));
	const handlers = new Map<string, Function>();
	const logs: any[] = [];
	let command: any;
	let chatThinking = "off";
	afterword({
		registerCommand: (_name: string, definition: any) => { command = definition; },
		on: (event: string, handler: Function) => handlers.set(event, handler),
		events: { on: () => () => {} },
		appendEntry: (_type: string, data: any) => logs.push(data),
		getThinkingLevel: () => chatThinking,
		getSettings: () => ({ thinkingBudgets: { high: 4096 } }),
	});
	const session = SessionManager.inMemory(temp);
	const append = (text: string) => {
		session.appendMessage({ role: "user", content: text, timestamp: Date.now() });
		session.appendMessage({ role: "assistant", content: [{ type: "text", text: `Verified ${text}` }], timestamp: Date.now(), stopReason: "stop" });
	};
	for (let i = 0; i < 10; i++) append(`step ${i}`);
	let available: (typeof sol & { thinkingLevelMap?: { medium: string } }) | undefined = sol;
	const other = { provider: "other", id: "vendor/writer", api: "anthropic-messages", reasoning: true,
		compat: { allowedFallbackModels: [{ provider: "other", model: "substitute" }] },
		thinkingLevelMap: { off: null, minimal: null, medium: null } };
	const claude = { provider: "claude-bridge", id: "claude-opus-5-6", api: "claude-bridge", reasoning: true };
	let usage: any = { cost: { total: 0.01 } };
	const plain = { provider: "test", id: "plain", api: "openai-completions", reasoning: false };
	const router = { provider: "auto", id: "router", api: "pi-virtual", reasoning: true };
	const gateways = ["auto", "openrouter/auto"].map((id) => ({ provider: "openrouter", id, api: "openai-completions", reasoning: true }));
	let authenticated = true;
	let otherEnabled = true;
	let shorten = false;
	const budgets: unknown[] = [];
	const writers: unknown[] = [];
	const screens: string[] = [];
	let keys: string[] = [];
	const ctx: any = {
		mode: "tui", hasUI: true, cwd: temp, sessionManager: session, isIdle: () => true, model: { provider: "test", id: "chat" },
		modelRegistry: {
			getAvailable: () => [sol, other, plain, router, ...gateways],
			find(provider: string, id: string) {
				return [available, other, plain, router, ...gateways].find((model) => model?.provider === provider && model.id === id);
			},
			hasConfiguredAuth: (model: unknown) => model === other ? otherEnabled : authenticated,
			streamSimple(model: unknown, _context: unknown, options: any) {
				writers.push([model, options.reasoning]);
				budgets.push(options.thinkingBudgets);
				const text = shorten ? "long ".repeat(31) : "Keep lessons independent of chat settings.";
				shorten = false;
				return { result: async () => ({ role: "assistant", stopReason: "stop", content: [{ type: "text", text }], usage }) };
			},
		},
		ui: {
			notify: (message: string) => assert.fail(message),
			custom: async (factory: Function) => {
				let closed = false;
				let result: unknown;
				const component = factory({ terminal: { rows: 40 }, requestRender: () => {} }, themeModule.theme, getKeybindings(), (value: unknown) => { closed = true; result = value; });
				while (!closed) {
					assert.ok(keys.length, "The view closes");
					screens.push(component.render(100).map(stripVTControlCharacters).join("\n"));
					component.handleInput(keys.shift());
				}
				return result;
			},
		},
	};
	const quit = async () => {
		await handlers.get("session_start")!({ type: "session_start", reason: "reload" }, ctx);
		await handlers.get("session_shutdown")!({ type: "session_shutdown", reason: "quit" }, ctx);
	};
	const db = () => new DatabaseSync(join(temp, "afterword", "afterword.db"));
	const query = (sql: string) => { const handle = db(); try { return handle.prepare(sql).all(); } finally { handle.close(); } };
	try {
		keys = ["\x1b"];
		await command.handler(" settings ", ctx);
		assert.match(screens[0], /Model\s+Auto \(test\/chat\)/);
		assert.match(screens[0], /Thinking\s+Auto \(off\)/);
		assert.match(screens[0], /Reset to defaults/);
		assert.doesNotMatch(screens[0], /Excluded model|Fallback model/);
		assert.deepEqual(query("SELECT * FROM settings"), [], "Opening settings does not persist defaults");

		const handle = db();
		try {
			handle.exec("INSERT INTO settings VALUES ('excluded_model', 'test/chat'), ('fallback_model', 'test/old')");
		} finally { handle.close(); }
		choose(temp);
		await quit();
		assert.deepEqual(writers, [[sol, "medium"]]);
		assert.deepEqual(terminal.splice(0), [generating, "Afterword saved (cost $0.0100):\nKeep lessons independent of chat settings."]);
		assert.partialDeepStrictEqual(query("SELECT * FROM afterwords")[0], { model: "openai-codex/gpt-6.2-sol", fallback_for: null, thinking_level: "medium" });

		// A historical fallback still appears in both the list and detail view.
		const legacy = db();
		try { legacy.exec("UPDATE afterwords SET model = 'test/old', fallback_for = 'test/chat'"); }
		finally { legacy.close(); }
		authenticated = false;
		keys = ["s", "\x1b", "\r", "\x1b", "\x1b"];
		await command.handler("", ctx);
		assert.match(screens[1], /s settings/);
		assert.match(screens[2], /Unavailable/);
		assert.match(screens[3], /test\/old \(fallback for test\/chat\)/);
		assert.match(screens[4], /Afterword #1 · [\s\S]*test\/old \(fallback for test\/chat\)/);
		assert.deepEqual(keys, []);

		append("more");
		await quit(); // No credentials
		authenticated = true;
		available = undefined;
		await quit();
		available = { ...sol, api: "pi-virtual" };
		await quit();
		available = { ...sol, reasoning: false };
		await quit();
		available = { ...sol, thinkingLevelMap: { medium: "high" } };
		await quit();
		assert.deepEqual(writers, [[sol, "medium"]]);
		assert.deepEqual(errors, Array(5).fill("pi-afterword: note was not saved (lesson model or thinking unavailable)."));
		assert.partialDeepStrictEqual(logs.at(-1), { outcome: "failed", failure: "lesson model or thinking unavailable", attempts: [] });
		assert.equal(query("SELECT * FROM afterwords").length, 1);

		available = sol;
		ctx.model = undefined;
		await quit();
		assert.deepEqual(writers, [[sol, "medium"], [sol, "medium"]], "No current session model is needed");

		const esc = "\x1b", enter = "\r", down = "\x1b[B";
		const edit = async (...inputs: string[]) => {
			keys = [...inputs, esc];
			screens.length = 0;
			await command.handler("settings", ctx);
			assert.deepEqual(keys, []);
			return screens.at(-1)!;
		};
		let view = await edit(enter, ..."writer", enter, down, enter, down, enter);
		assert.match(screens[1], /other\/vendor\/writer/);
		assert.doesNotMatch(screens[1], /auto\/router|openrouter\/auto/);
		assert.doesNotMatch(screens[7], /test\/plain|openai-codex/);
		assert.match(screens.at(-3)!, /low[\s\S]*high/);
		assert.doesNotMatch(screens.at(-3)!, /medium|minimal|off/);
		assert.match(view, /Model\s+other\/vendor\/writer/);
		assert.match(view, /Thinking\s+high/);
		assert.match(await edit(enter, ..."plain", esc), /Thinking\s+high/, "Cancel preserves both saved settings");

		const second = SessionManager.inMemory(temp);
		for (let i = 0; i < 10; i++) second.appendMessage({ role: "assistant", content: [{ type: "text", text: `More work ${i}` }], timestamp: Date.now(), stopReason: "stop" });
		ctx.sessionManager = second;
		otherEnabled = false;
		await quit();
		assert.equal(writers.length, 2, "Missing credentials never redirect even to available Sol");
		assert.partialDeepStrictEqual(logs.at(-1), { writer: "other/vendor/writer", thinkingLevel: "high", attempts: [] });
		otherEnabled = true;
		shorten = true;
		await quit();
		const direct = { ...other, compat: { allowedFallbackModels: [] } };
		assert.deepEqual(writers.slice(2), [[direct, "high"], [direct, "high"]], "Generation and shortening disable provider fallback");
		assert.equal(other.compat.allowedFallbackModels.length, 1, "Leave the original chat model untouched");
		assert.partialDeepStrictEqual(query("SELECT * FROM afterwords ORDER BY id DESC")[0], { model: "other/vendor/writer", thinking_level: "high" });

		view = await edit(enter, ..."plain", enter);
		assert.match(view, /Thinking\s+off/);
		second.appendMessage({ role: "user", content: "One more check", timestamp: Date.now() });
		await quit();
		assert.deepEqual(writers.at(-1), [plain, undefined]);
		assert.equal(query("SELECT * FROM afterwords ORDER BY id DESC")[0].thinking_level, "off");

		ctx.model = plain;
		await edit("\x1b[A", enter);
		view = await edit();
		assert.match(view, /Model\s+Auto \(test\/plain\)/);
		assert.match(view, /Thinking\s+Auto \(off\)/);
		second.appendMessage({ role: "user", content: "After reset", timestamp: Date.now() });
		await quit();
		assert.deepEqual(writers.at(-1), [plain, undefined]);

		view = await edit(down, down, enter, enter, down, enter, ..."plain", " ", enter, esc, down, enter, ..."plain", enter);
		assert.match(view, /Expired cache\s+Use cheaper model/);
		assert.match(view, /Cheaper models\s+claude-bridge\/claude-sonnet-5-6, openai-codex\/gpt-6\.2-sol, test\/plain/);
		assert.match(view, /Default cheaper model\s+test\/plain/);
		view = await edit(down, down, down, enter, ..."plain", enter, esc);
		assert.match(screens.at(-2)!, /\[ \] test\/plain\s+off/);
		assert.match(view, /Default cheaper model\s+Auto/, "Turning the default off restores Auto");
		await edit("\x1b[A", enter);
		assert.match(await edit(), /Expired cache\s+Ask[\s\S]*Cheaper models\s+claude-bridge\/claude-sonnet-5-6, openai-codex\/gpt-6\.2-sol\n/);

		ctx.model = other;
		chatThinking = "high";
		await edit(enter, ..."gpt-6.2-sol", enter);
		view = await edit(enter, "\x1b[A", enter, down, enter);
		assert.match(screens[1], /Current\s+→ openai-codex\/gpt-6.2-sol/, "Current is directly above the saved model");
		assert.match(view, /Model\s+Current \(other\/vendor\/writer\)/);
		assert.match(view, /Thinking\s+Current \(high\)/);
		assert.match(view, /Choose a fixed model/, "Thinking cannot be independently changed in Current mode");
		assert.deepEqual(query("SELECT value FROM settings WHERE key IN ('lesson_model', 'lesson_thinking')").map((row) => row.value), ["Current", "Current"]);

		second.appendMessage({ role: "user", content: "Current mode", timestamp: Date.now() });
		shorten = true;
		await handlers.get("session_start")!({ reason: "reload" }, ctx);
		const pending = handlers.get("session_shutdown")!({ reason: "quit" }, ctx);
		ctx.model = plain;
		chatThinking = "off";
		await pending;
		assert.deepEqual(writers.slice(-2), [[direct, "high"], [direct, "high"]], "Use the chat at trigger time, including for shortening");
		assert.deepEqual(budgets.slice(-2), [{ high: 4096 }, { high: 4096 }]);
		assert.partialDeepStrictEqual(logs.at(-1), { writer: "other/vendor/writer", thinkingLevel: "high" });
		assert.partialDeepStrictEqual(query("SELECT * FROM afterwords ORDER BY id DESC")[0], { model: "other/vendor/writer", thinking_level: "high" });

		ctx.sessionManager = session;
		append("changed chat");
		assert.match(await edit(), /Current \(test\/plain\)[\s\S]*Current \(off\)/);
		await quit();
		assert.deepEqual(writers.at(-1), [plain, undefined], "Current follows the next session without reconfiguration");
		assert.partialDeepStrictEqual(logs.at(-1), { writer: "test/plain", thinkingLevel: "off" });
		ctx.model = undefined;
		append("missing chat");
		const count = writers.length;
		await quit();
		assert.equal(writers.length, count, "Current never falls back to Sol when there is no chat model");
		await edit(enter, ..."writer", enter, down, enter, esc);
		assert.match(screens.at(-2)!, /Lesson thinking/, "Choosing a fixed model re-enables thinking selection");
		await edit("\x1b[A", enter);
		ctx.model = claude;
		chatThinking = "high";
		assert.match(await edit(), /Model\s+Auto \(claude-bridge\/claude-opus-5-6\)[\s\S]*Thinking\s+Auto \(high\)/);
		terminal.length = 0;
		usage = { input: 2, cacheRead: 90_000, cacheWrite: 1000, cost: { total: 0.02 } };
		append("cached Claude chat");
		await quit();
		assert.deepEqual(writers.at(-1), [claude, "high"], "Reset restores the chat's own model and thinking");
		assert.doesNotMatch(terminal.join("\n"), /Cache miss/);
		usage = { input: 2, cacheRead: 2000, cacheWrite: 98_000, cost: { total: 0.8 } };
		append("uncached Claude chat");
		await quit();
		assert.match(terminal.at(-1)!, /Cache miss: only 2,000 of 100,002 tokens were cached\.$/);
		const [cacheLog] = readdirSync(join(temp, "state", "pi-afterword"));
		const lines = readFileSync(join(temp, "state", "pi-afterword", cacheLog), "utf8").trim().split("\n").map((line) => JSON.parse(line));
		assert.partialDeepStrictEqual(lines, [{ model: "claude-bridge/claude-opus-5-6", thinking: "high", miss: false },
			{ read: 2000, tokens: 100_002, miss: true, cost: 0.8 }]);
		ctx.model = { ...sol, id: "gpt-6.3-astra" };
		assert.match(await edit(), /Model\s+Auto \(openai-codex\/gpt-6\.2-sol\)[\s\S]*Thinking\s+Auto \(medium\)/);
		append("Codex chat");
		await quit();
		assert.deepEqual(writers.at(-1), [sol, "medium"], "Auto uses Sol medium for Codex chats");
		ctx.model = claude;
		await edit(enter, ..."gpt-6.2-sol", enter);
		append("uncached Sol lesson");
		await quit();
		assert.deepEqual(writers.at(-1), [sol, "medium"]);
		assert.doesNotMatch(terminal.at(-1)!, /Cache miss/, "Sol never had this chat cached");
		ctx.model = sol;
		chatThinking = "medium";
		append("uncached Sol chat");
		await quit();
		assert.match(terminal.at(-1)!, /Cache miss/, "Any lesson by the chat's own model and thinking reports a miss");
		usage = { cost: { total: 0.01 } };
		ctx.sessionManager = second;

		// A second menu changes provider while the first still shows Sol Medium.
		const warnings: string[] = [];
		const staleUI = {
			notify: (message: string) => warnings.push(message),
			custom: async (factory: Function) => {
				const menu = factory({ requestRender() {} }, themeModule.theme, getKeybindings(), () => {});
				menu.handleInput(down);
				menu.handleInput(enter);
				await edit(enter, ..."plain", enter);
				menu.handleInput(down);
				menu.handleInput(enter);
				const refreshed = menu.render(100).map(stripVTControlCharacters).join("\n");
				assert.match(refreshed, /Model\s+test\/plain/);
				assert.match(refreshed, /Thinking\s+off/);
				menu.handleInput(esc);
			},
		};
		await command.handler("settings", { ...ctx, ui: staleUI });
		assert.match(warnings.join(" "), /changed in another session/);
		assert.match(await edit(), /Model\s+test\/plain/, "A stale edit must not restore the previous provider");

		const previousCalls = writers.length;
		second.appendMessage({ role: "user", content: "Router check", timestamp: Date.now() });
		for (const gateway of gateways) {
			const stored = db();
			const key = `openrouter/${gateway.id}`;
			try { stored.prepare("UPDATE settings SET value = ? WHERE key = 'lesson_model'").run(key); }
			finally { stored.close(); }
			await quit();
			assert.equal(writers.length, previousCalls, "A previously stored router is not used");
			assert.partialDeepStrictEqual(logs.at(-1), { writer: key, failure: "lesson model or thinking unavailable", attempts: [] });
		}
	} finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		if (previousState === undefined) delete process.env.XDG_STATE_HOME;
		else process.env.XDG_STATE_HOME = previousState;
		rmSync(temp, { recursive: true, force: true });
	}
});

test("a lesson from an expired cache asks, skips or uses a cheaper model", async (t) => {
	const temp = mkdtempSync("/tmp/pi-afterword-expired-");
	const saved = { PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR, XDG_STATE_HOME: process.env.XDG_STATE_HOME };
	process.env.XDG_STATE_HOME = join(temp, "state");
	const { isRaw } = process.stdin;
	t.after(() => {
		for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
		process.stdin.isRaw = isRaw;
		process.stdin.pause();
		rmSync(temp, { recursive: true, force: true });
	});
	const shown: string[] = [];
	t.mock.method(console, "log", (message: string) => shown.push(message));
	t.mock.method(console, "error", (message: string) => shown.push(message));
	const cost = (input: number) => ({ input, output: 5 * input, cacheRead: input / 20, cacheWrite: 1.25 * input });
	const claude = (id: string, input: number) => ({ provider: "claude-bridge", id, api: "claude-bridge", reasoning: true, cost: cost(input) });
	const opus = claude("claude-opus-5-6", 4), sonnet = claude("claude-sonnet-5-6", 2);
	const codex = { ...sol, cost: cost(2) };
	const SONNET = "Send chat to claude-bridge/claude-sonnet-5-6 (medium) · about $0.46";
	const SOL = "Send chat to openai-codex/gpt-6.2-sol (medium) · about $0.23";
	const OPUS = "Send chat to claude-bridge/claude-opus-5-6 (high) · about $0.93";
	const skipped = "Afterword skipped: cache expired";
	let count = 0;
	const chat = async ({ model = opus as any, hours = 3.2, warmed = false, settings = {}, available = [opus, sonnet, codex] as any[], answer = async (_options: string[], _signal: AbortSignal): Promise<string | undefined> => undefined } = {}) => {
		const folder = join(temp, String(count++));
		process.env.PI_CODING_AGENT_DIR = folder;
		const store = (values: Record<string, string>) => {
			choose(folder, values.lesson_model ?? "Auto", values.lesson_thinking ?? "Auto");
			const db = new DatabaseSync(join(folder, "afterword", "afterword.db"));
			try { for (const [key, value] of Object.entries(values)) db.prepare("INSERT OR REPLACE INTO settings VALUES (?, ?)").run(key, value); } finally { db.close(); }
		};
		store(settings);
		const session = SessionManager.inMemory(folder);
		const respond = (timestamp = Date.now(), turns = 1) => {
			for (let i = 0; i < turns; i++) session.appendMessage({ role: "assistant", provider: model.provider, model: model.id, content: [{ type: "text", text: `Step ${i}` }], timestamp, stopReason: "stop" });
		};
		respond(Date.now() - hours * 3_600_000, 10);
		const handlers = new Map<string, Function>();
		let complete!: Function, command: any;
		const writers: string[] = [], questions: { title: string; options: string[] }[] = [];
		let reply = async (): Promise<any> => ({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "A lesson." }], usage: { input: 116_000, cacheRead: 0, cacheWrite: 0, cost: { total: 0.1 } } });
		const sessionManager = new Proxy(session, { get: (target, key) => key === "getBranch" && warmed
			? () => [...target.getBranch(), { type: "usage", kind: "cache_warm", provider: model.provider, model: model.id, timestamp: new Date(Date.now() - 60_000).toISOString() }]
			: typeof target[key] === "function" ? target[key].bind(target) : target[key] });
		const ctx: any = {
			mode: "tui", model, cwd: folder, sessionManager, isIdle: () => true, getContextUsage: () => ({ tokens: 116_000 }),
			ui: {
				notify: (message: string) => shown.push(message),
				select: async (title: string, options: string[], { timeout, signal }: any) => {
					assert.equal(timeout, 10_000);
					questions.push({ title, options });
					return answer(options, signal);
				},
			},
			modelRegistry: {
				find: (provider: string, id: string) => available.find((item) => item.provider === provider && item.id === id), hasConfiguredAuth: () => true,
				streamSimple: (writer: any, _context: unknown, { reasoning }: any) => { writers.push(`${writer.id} ${reasoning}`); return { result: () => reply() }; },
			},
		};
		afterword({
			registerCommand: (_name: string, definition: any) => { command = definition; },
			on: (event: string, handler: Function) => handlers.set(event, handler),
			events: { on: (_event: string, handler: Function) => { complete = handler; return () => {}; } },
			getSettings: () => ({}), getThinkingLevel: () => "high",
			appendEntry: (type: string, data: unknown) => session.appendCustomEntry(type, data),
		});
		await handlers.get("session_start")!({ reason: "resume" }, ctx);
		shown.length = 0;
		const take = () => shown.splice(0).filter((message) => !message.startsWith("Generating"));
		return {
			writers, questions, respond, store, take, setModel: (next: any) => { ctx.model = next; }, warm: (on: boolean) => { warmed = on; }, command: () => command.handler("skip", ctx), setReply: (next: typeof reply) => { const before = reply; reply = next; return before; },
			log: () => session.getEntries().at(-1).data,
			done: async () => {
				let work!: Promise<unknown>;
				complete({ taskId: 1, signal: new AbortController().signal, waitUntil: (promise: Promise<unknown>) => { work = promise; } });
				await work;
				return take();
			},
			leave: async (reason: string, raw = false) => {
				process.stdin.isRaw = raw;
				await handlers.get("session_shutdown")!({ reason }, ctx);
				process.stdin.isRaw = false;
				const messages = take();
				await handlers.get("session_start")!({ reason: "resume" }, ctx);
				return messages;
			},
		};
	};
	/** Quitting asks in the plain terminal: type into it. */
	const inTerminal = async (work: () => Promise<string[]>, ...keys: string[]) => {
		const stdout = Object.getOwnPropertyDescriptor(process, "stdout")!;
		let screen = "";
		Object.defineProperty(process, "stdout", { configurable: true, value: Object.assign(Object.create(process.stdout), { columns: 120, rows: 40, write: (chunk: string) => { screen += chunk; return true; } }) });
		try {
			const messages = work();
			for (let i = 0; i < 200 && !screen.includes("Skip lesson"); i++) await new Promise((resolve) => setTimeout(resolve, 10));
			for (const key of keys) process.stdin.emit("data", key);
			return { messages: await messages, screen: stripVTControlCharacters(screen) };
		} finally { Object.defineProperty(process, "stdout", stdout); }
	};

	// Ask, the default.
	let run = await chat();
	assert.deepEqual(await run.done(), [skipped]);
	assert.deepEqual(run.questions, [{ title: "Afterword: the prompt cache has expired. Write a lesson anyway?\nclaude-bridge/claude-opus-5-6 · 116k tokens of context · idle for 3h 12m\nEsc or no answer skips the lesson", options: ["Skip lesson", SONNET, SOL, OPUS] }]);
	assert.partialDeepStrictEqual(run.log(), { outcome: "skipped", reason: "cache expired", expired: { idleMinutes: 192, setting: "Ask", answer: "none" } });
	assert.deepEqual(await run.leave("quit"), [], "Nothing new in the chat: no second question or message");
	run.warm(true);
	assert.deepEqual(await run.leave("quit"), [], "Warming the cache does not undo a skip");
	run.warm(false);
	run.setModel({ ...codex, id: "gpt-6.3-astra" });
	assert.deepEqual([await run.leave("quit"), run.writers], [[], []], "Switching the chat model does not undo a skip");
	run.setModel(opus);
	assert.deepEqual(run.writers, []);
	run.respond(Date.now() - 2 * 3_600_000);
	assert.deepEqual(await run.done(), [skipped], "A new response allows another question");
	assert.equal(run.questions.length, 2);

	run = await chat({ answer: async (options) => options[1] });
	const reply = run.setReply(async () => { throw new Error("offline"); });
	assert.match((await run.done())[0], /not saved \(model error\)/);
	run.setReply(reply);
	assert.deepEqual(await run.leave("new"), []);
	assert.deepEqual([run.writers, run.questions.length], [["claude-sonnet-5-6 medium", "claude-sonnet-5-6 medium"], 2], "An answer covers one lesson: after a failure, ask again");

	run = await chat({ answer: async (options) => options.at(-1) });
	assert.deepEqual(await run.leave("new"), [], "/new reports in the next session");
	assert.deepEqual(run.writers, ["claude-opus-5-6 high"]);
	assert.equal(run.log().expired.answer, "claude-bridge/claude-opus-5-6");

	// The terminal question on quit.
	run = await chat();
	let quit = await inTerminal(() => run.leave("quit"), "\r");
	assert.match(quit.screen, /→ Skip lesson[\s\S]*Send chat to claude-bridge\/claude-sonnet-5-6/);
	assert.deepEqual([quit.messages, run.writers, run.log().expired.answer], [[skipped], [], "skip"]);
	quit = await inTerminal((run = await chat()).leave.bind(null, "quit"), "j", "j", "\r");
	assert.deepEqual([quit.messages, run.writers], [["Afterword saved (cost $0.1000):\nA lesson."], ["gpt-6.2-sol medium"]]);
	run = await chat();
	assert.deepEqual([await run.leave("quit", true), run.questions, run.writers, run.log().outcome], [[], [], [], "skipped"], "A closed terminal cannot ask");

	// Shutting down closes Done's question; the skip is only logged.
	let opened!: () => void;
	const open = new Promise<void>((resolve) => { opened = resolve; });
	run = await chat({ answer: (_options, signal) => new Promise((resolve) => { signal.addEventListener("abort", () => resolve(undefined)); opened(); }) });
	const pending = run.done();
	await open;
	assert.deepEqual(await run.leave("quit", true), []);
	await pending;
	assert.deepEqual([run.writers, run.log().outcome], [[], "skipped"]);

	// Warm chats and other writers are unaffected.
	for (const options of [{ hours: 0.9 }, { warmed: true }]) {
		run = await chat(options);
		assert.match((await run.done())[0], /^Afterword saved[\s\S]*Cache miss/);
		run = await chat(options);
		assert.match((await run.leave("quit"))[0], /^Afterword saved/);
		assert.deepEqual([run.writers, run.questions], [["claude-opus-5-6 high"], []]);
	}
	run = await chat({ settings: { lesson_model: "openai-codex/gpt-6.2-sol", lesson_thinking: "medium" } });
	assert.match((await run.done())[0], /^Afterword saved/);
	assert.deepEqual([run.writers, run.questions], [["gpt-6.2-sol medium"], []], "A fixed lesson model still writes one");

	// Skip and Use cheaper model never ask.
	run = await chat({ settings: { expired_cache: "Skip" } });
	assert.deepEqual([await run.done(), await run.leave("quit")], [[skipped], []]);
	run.store({ expired_cache: "Use cheaper model" });
	assert.match((await run.leave("quit"))[0], /^Afterword saved/, "Changing the setting reconsiders the chat");
	assert.deepEqual([run.writers, run.questions], [["claude-sonnet-5-6 medium"], []]);
	const cheaper = { expired_cache: "Use cheaper model" };
	for (const [options, writer] of [
		[{ model: codex }, "gpt-6.2-sol medium"],
		[{ settings: { ...cheaper, default_cheaper_model: "openai-codex/gpt-6.2-sol" } }, "gpt-6.2-sol medium"],
		[{ available: [opus, codex] }, undefined],
		[{ settings: { ...cheaper, cheaper_models: "[]" } }, undefined],
	] as [any, string | undefined][]) {
		run = await chat({ settings: cheaper, ...options });
		const [message] = await run.done();
		if (writer) assert.match(message, /^Afterword saved \(cost \$0\.1000\):\nA lesson\.$/, "An expected miss is not reported");
		else assert.equal(message, "Afterword skipped: cheaper model unavailable");
		assert.deepEqual(run.writers, writer ? [writer] : []);
	}
	const available = [opus];
	run = await chat({ settings: cheaper, available });
	assert.deepEqual([await run.done(), await run.done()], [["Afterword skipped: cheaper model unavailable"], []]);
	available.push(sonnet);
	assert.match((await run.leave("quit"))[0], /^Afterword saved/, "A cheaper model that became available is used");
	run = await chat({ model: sonnet, answer: async (options) => options[1] });
	await run.done();
	assert.deepEqual([run.questions[0].options.slice(1), run.writers], [[SONNET.replace("medium", "high"), SOL], ["claude-sonnet-5-6 high"]], "The chat's own model keeps its thinking level");
	run = await chat({ model: codex, available: [sonnet, codex] });
	await run.done();
	assert.deepEqual(run.questions[0].options, ["Skip lesson", SOL, SONNET], "The chat's provider comes first, and its own model is listed once");

	// The manual skip, even for a warm chat.
	run = await chat({ hours: 0 });
	await run.command();
	assert.deepEqual(run.take(), ["Afterword off for this session. Run /pi-afterword skip again to turn it back on."]);
	assert.deepEqual([await run.done(), await run.leave("quit")], [["Afterword skipped: off for this session"], []]);
	await run.command();
	assert.deepEqual(run.take(), ["Afterword on for this session."]);
	assert.deepEqual(run.writers, []);
	assert.match((await run.leave("quit"))[0], /^Afterword saved/);
	run = await chat({ hours: 0 });
	let finish!: (value: unknown) => void;
	run.setReply(() => new Promise((resolve) => { finish = resolve; }));
	const writing = run.done();
	for (let i = 0; i < 100 && !finish; i++) await nextTick();
	await run.command();
	assert.match((await writing).join("\n"), /not saved \(interrupted\)/, "Turning the lesson off also stops one being written");
});

import { clean, fit, wrap } from "./text";

export type Style = "text" | "muted" | "accent" | "selected" | "error" | "good" | "heading" | "project";
export interface Row {
	text: string;
	style: Style;
	detail?: { start: number; style: Style };
	spans?: readonly { text: string; style: Style; surface?: "add" | "remove" }[];
}
export type Action = { type: string; id?: string; key?: string; message?: string };

type Data = Record<string, unknown>;
type Item = { text: string; style: Style; identity: string; action?: Action; group?: string; detail?: string; detailStyle?: Style; selected?: boolean };
type Hit = { action: Action; identity: string };
type Press = Hit & { x: number; y: number };
type PendingScript = { id: string; label: unknown; command: unknown; cwd: unknown; source: unknown; offset: number };
type Modifiers = { shift?: boolean; ctrl?: boolean; alt?: boolean; meta?: boolean };

function data(value: unknown): Data {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Data : {};
}

function records(value: unknown): Data[] {
	return Array.isArray(value) ? value.filter((entry): entry is Data => entry !== null && typeof entry === "object" && !Array.isArray(entry)) : [];
}

function field(object: Data, key: string, fallback = "", limit = 256): string {
	const value = object[key];
	return typeof value === "string" && value !== "" ? clean(value.slice(0, limit), true) : fallback;
}

function same(a: Action | undefined, b: Action | undefined): boolean {
	return a !== undefined && b !== undefined && a.type === b.type && a.id === b.id && a.key === b.key;
}

const statuses: Record<string, string> = { working: "running", idle: "done", completed: "done", failed: "failed", awaiting_input: "waiting" };
const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

class Input {
	private chars: string[] = [];
	private cursor = 0;

	value(): string { return this.chars.join(""); }

	insert(text: string): void {
		const incoming = Array.from(segmenter.segment(clean(text, true)), ({ segment }) => segment).slice(0, 4096 - this.chars.length);
		const before = this.chars.slice(0, this.cursor).join("") + incoming.join("");
		const after = this.chars.slice(this.cursor).join("");
		this.chars = Array.from(segmenter.segment(before + after), ({ segment }) => segment);
		this.cursor = Math.min(this.chars.length, Array.from(segmenter.segment(before)).length);
	}

	key(name: string): void {
		if (name === "backspace" && this.cursor > 0) this.chars.splice(--this.cursor, 1);
		else if (name === "delete") this.chars.splice(this.cursor, 1);
		else if (name === "left") this.cursor = Math.max(0, this.cursor - 1);
		else if (name === "right") this.cursor = Math.min(this.chars.length, this.cursor + 1);
		else if (name === "home") this.cursor = 0;
		else if (name === "end") this.cursor = this.chars.length;
		else if (name === "clear") { this.chars = []; this.cursor = 0; }
	}

	display(width: number): string {
		if (width <= 0) return "";
		let start = 0;
		let used = Bun.stringWidth(this.chars.slice(0, this.cursor).join(""));
		while (start < this.cursor && used >= width) used -= Bun.stringWidth(this.chars[start++]!);
		const text = this.chars.slice(start, this.cursor).join("") + "▏" + this.chars.slice(this.cursor).join("");
		const out: string[] = [];
		used = 0;
		for (const { segment } of segmenter.segment(text)) {
			const size = Bun.stringWidth(segment);
			if (used + size > width) break;
			out.push(segment);
			used += size;
		}
		return out.join("");
	}
}

/** Renderer-independent workspace state and interactions; coordinates are zero-based. */
export class Panel {
	private snapshot: Data = {};
	private offset = 0;
	private rows: Item[] = [];
	private hits = new Map<number, Hit>();
	private width = 79;
	private height = 24;
	private available = 23;
	private notice = "";
	private noticeError = false;
	private remoteNotice: string | undefined;
	private remoteError: boolean | undefined;
	private input = new Input();
	private inputKind: "run-script" | "commit" | undefined;
	private pendingScript: PendingScript | undefined;
	private collapsed = new Set<string>();
	private keyboard = false;
	private focus: Action | undefined;
	private press: Press | undefined;
	private curationPending = false;
	private curationBefore: unknown;

	constructor(private readonly send: (action: Action) => void) {}

	receive(snapshot: unknown): void {
		this.snapshot = data(snapshot);
		const notice = field(this.snapshot, "notice", "", 1000);
		const error = this.snapshot.noticeError === true;
		const curation = data(this.snapshot.scriptCuration);
		const changed = notice !== this.remoteNotice || error !== this.remoteError;
		if (this.curationPending && (((curation.phase === "done" || curation.phase === "error") && curation.id !== this.curationBefore) || (error && changed))) {
			this.curationPending = false;
		}
		if (changed) {
			if (notice !== "" || !this.inputKind) { this.notice = notice; this.noticeError = error; }
			this.remoteNotice = notice;
			this.remoteError = error;
		}
		// A status refresh must not cancel a held click. render checks its identity.
	}

	report(message: string, error: boolean): void {
		this.notice = clean(message, true);
		this.noticeError = error;
		if (error) this.curationPending = false;
	}

	private script(id: string): Data | undefined {
		return records(data(this.snapshot.project).scripts).find((script) => script.id === id);
	}

	private projectRows(): Item[] {
		const s = this.snapshot;
		const project = data(s.project);
		const main = data(s.main);
		const rows: Item[] = [];
		const add = (text: string, style: Style, identity: string, action?: Action, detail?: string): Item => {
			const item: Item = { text, style, identity, action, detail };
			rows.push(item);
			return item;
		};
		const group = (id: string, label: string, count?: number): boolean => {
			if (rows.length) add("", "text", `gap:${id}`);
			const item = add(label, "heading", `group:${id}`, { type: "toggle", id }, count?.toString());
			item.group = id;
			return !this.collapsed.has(id);
		};
		if (this.inputKind === "run-script" && this.pendingScript) {
			const pending = this.pendingScript;
			add(field(pending, "label", pending.id), "heading", "run:title");
			const current = this.script(pending.id);
			if (current?.state) {
				add(field(current, "state") + (current.pid ? ` · PID ${clean(String(current.pid), true)}` : ""), current.state === "failed" ? "error" : "muted", "run:state");
			}
			for (const name of ["cwd", "source", "command"] as const) {
				const value = field(pending, name, "", 1048576);
				if (!value) continue;
				add("", "text", `run:gap:${name}`);
				wrap(value, this.width).forEach((line, i) => add(line, name === "command" ? "text" : "muted", `run:${name}:${i}`));
			}
			if (current?.logFile) {
				add("", "text", "run:gap:log");
				wrap(field(current, "logFile", "", 4096), this.width).forEach((line, i) => add(line, "muted", `run:log:${i}`));
			}
			return rows;
		}
		if (!Object.keys(s).length) { add("Connecting to workspace…", "muted", "connecting"); return rows; }
		const cwd = field(project, "cwd", field(main, "cwd", "", 4096), 4096).replace(/\/+$/, "");
		const git = project.git === true;
		add(`▌ ${cwd.split("/").pop() || "/"}`, "project", "project");
		if (git) add(`  ⎇ ${field(project, "branch", field(project, "head", "No commits"))}`, "muted", "branch");
		const editor = data(project.editor);
		if (editor.available === true) add(`Open in ${field(editor, "label", "editor")}`, "accent", "editor", { type: "open-editor" });
		add("Terminal", "accent", "terminal", { type: "open-terminal" });
		if (git) {
			add(`  ${"─".repeat(Math.max(0, this.width - 2))}`, "muted", "gap:git");
			const changes = data(project.changes);
			const files = typeof changes.files === "number" || typeof changes.files === "string" ? Number(changes.files) || 0 : 0;
			let summary = `Changes · ${files} ${files === 1 ? "file" : "files"}`;
			let detail = `+${clean(String(changes.added ?? 0), true)} -${clean(String(changes.removed ?? 0), true)}`;
			if (changes.incomplete) { summary = "Changes"; detail = "incomplete"; }
			else if (changes.headExists === false) summary = "Changes · empty tree";
			add(summary, "text", "changes", { type: "diff" }, detail);
			add("Commit staged", "accent", "commit", { type: "commit" }, changes.staged === undefined ? undefined : clean(String(changes.staged), true));
		}
		const agents = records(s.agents).filter((agent) => typeof agent.key === "string");
		if (agents.length && group("agents", "Subagents", agents.length)) {
			for (const agent of agents) {
				const key = agent.key as string;
				const status = field(agent, "status", "unknown", 64);
				const item = add(field(agent, "name", field(agent, "id", key)), status === "failed" || status === "error" ? "error" : "text", `agent:${key}`, { type: "select", key }, statuses[status] ?? status);
				item.selected = key === s.selected;
				if (status === "failed" || status === "error") item.detailStyle = "error";
				else if (status === "idle" || status === "completed" || status === "done") item.detailStyle = "good";
				if (item.selected) item.style = "accent";
			}
		}
		const tasks = records(project.tasks ?? project.scripts).filter((task) => typeof task.id === "string" && (project.tasks !== undefined && project.tasks !== null || task.state === "running"));
		const taskIds = new Set(tasks.map((task) => task.id));
		const scripts = records(project.scripts).filter((script) => typeof script.id === "string" && !taskIds.has(script.id));
		if (group("scripts", "Scripts", scripts.length || undefined)) {
			for (const script of scripts) {
				const id = script.id as string;
				add(`Run ${field(script, "label", id)}`, script.state === "failed" ? "error" : "text", `script:${id}`, { type: "run-script", id }, script.state ? field(script, "state") : undefined);
			}
			const curation = data(s.scriptCuration);
			if (this.curationPending || curation.phase === "queued" || curation.phase === "running") {
				add("Selecting scripts…", "muted", "curate-scripts");
			} else if (data(s.capabilities).scriptCuration === true) {
				add("Add script", "accent", "curate-scripts", { type: "curate-scripts" });
			} else if (s.provider !== "codex") {
				wrap("Start a new OMP session to add scripts", this.width).forEach((line, i) => add(line, "muted", `curate-scripts:${i}`));
			}
			if (curation.phase === "error" && typeof curation.error === "string") {
				wrap(clean(curation.error, true), this.width).forEach((line, i) => add(line, "error", `curation-error:${i}`));
			}
		}
		const servers = records(project.servers).filter((server) => typeof server.id === "string");
		if (servers.length && group("servers", "Servers", servers.length)) {
			for (const server of servers) {
				const id = server.id as string;
				add(field(server, "label", field(server, "url", id)), "accent", `server:${id}`, { type: "open-url", id }, server.port ? `:${clean(String(server.port), true)}` : undefined);
			}
		}
		if (Array.isArray(s.diagnostics) && s.diagnostics.length) add("Unlinked agents", "error", "diagnostics", { type: "diagnostics" }, String(s.diagnostics.length));
		if (typeof project.error === "string" && project.error) {
			add("", "text", "gap:error");
			wrap(`! ${clean(project.error, true)}`, Math.max(1, this.width - 2)).forEach((line, i) => add(`  ${line}`, "error", `error:${i}`));
		}
		if (tasks.length) {
			// Fill spare body space, but let the entire Running section scroll when crowded.
			const gap = Math.max(1, this.available - rows.length - tasks.length - 1);
			for (let i = 0; i < gap; i++) add("", "text", `gap:running:${i}`);
			add(`Running · ${tasks.length}`, "heading", "running");
			for (const task of tasks) {
				const id = task.id as string;
				add(field(task, "label", id), "accent", `task:${id}`, { type: "open-task", id });
			}
		}
		return rows;
	}

	render(width: number, height: number): Row[] {
		const anchor = this.rows[this.offset];
		const oldFocusIndex = this.rows.findIndex((item) => same(item.action, this.focus));
		this.width = Number.isFinite(width) ? Math.max(1, Math.floor(width)) : 1;
		this.height = Number.isFinite(height) ? Math.max(0, Math.floor(height)) : 0;
		const inputRows = this.inputKind && this.height > 0 ? 1 : 0;
		const footerRows = this.height > inputRows ? 1 : 0;
		this.available = Math.max(0, this.height - footerRows - inputRows);
		this.hits.clear();
		this.rows = this.projectRows();
		let valid = false;
		let nearest: Action | undefined;
		let distance = Infinity;
		for (let i = 0; i < this.rows.length; i++) {
			const item = this.rows[i]!;
			if (anchor && item.identity === anchor.identity) this.offset = i;
			if (!item.action) continue;
			if (same(item.action, this.focus)) valid = true;
			const delta = Math.abs(i - Math.max(0, oldFocusIndex));
			if (delta < distance) { nearest = item.action; distance = delta; }
		}
		if (!valid) this.focus = nearest;
		this.offset = Math.max(0, Math.min(this.offset, this.rows.length - this.available));
		const out: Row[] = [];
		for (let i = this.offset; i < Math.min(this.rows.length, this.offset + this.available); i++) {
			const item = this.rows[i]!;
			let { text, style } = item;
			let detail: Row["detail"];
			if (item.action) {
				const focused = this.keyboard && same(item.action, this.focus) && !this.inputKind;
				const held = this.press && same(item.action, this.press.action) && item.identity === this.press.identity && this.press.y === out.length;
				const marker = this.width <= 2 ? "" : item.group ? this.collapsed.has(item.group) ? "▸ " : "▾ " : focused ? "› " : item.selected ? "● " : "  ";
				const room = this.width - marker.length;
				const detailBudget = Math.min(Math.floor(room / 2), room - 9);
				const suffixWidth = item.detail ? Bun.stringWidth(item.detail) : 0;
				if (item.detail && suffixWidth && suffixWidth <= detailBudget) {
					const label = fit(text, room - suffixWidth - 1);
					text = marker + label + " ".repeat(room - Bun.stringWidth(label) - suffixWidth);
					detail = { start: text.length, style: item.detailStyle ?? "muted" };
					text += item.detail;
				} else text = marker + fit(text, room);
				this.hits.set(out.length, { action: item.action, identity: item.identity });
				if (focused || held) { style = "selected"; detail = undefined; }
			}
			out.push(detail ? { text, style, detail } : { text: fit(text, this.width), style });
		}
		if (this.press) {
			const hit = this.hits.get(this.press.y);
			if (!hit || hit.identity !== this.press.identity || !same(hit.action, this.press.action)) this.press = undefined;
		}
		while (out.length < this.available) out.push({ text: "", style: "text" });
		if (footerRows) {
			let footer = this.notice;
			if (!footer && !this.inputKind) {
				const script = this.focus?.type === "run-script" && this.focus.id ? this.script(this.focus.id) : undefined;
				const main = data(this.snapshot.main);
				footer = script ? field(script, "command", "", 4096) : field(main, "intent", field(main, "state", "", 512), 512);
			}
			if (!footer && !this.inputKind && this.rows.some(row => row.action)) {
				footer = this.width >= 27 ? "↑↓ Move   ↵ Open   q Hide" : "↑↓  ↵  q";
			}
			out.push({ text: fit((this.noticeError && footer ? "! " : "") + footer, this.width), style: this.noticeError ? "error" : "muted" });
		}
		if (inputRows) {
			if (this.inputKind === "run-script") {
				const current = this.pendingScript ? this.script(this.pendingScript.id) : undefined;
				out.push({ text: fit(current?.state === "running" ? "Esc Back" : this.width >= 20 ? "↵ Run   Esc Cancel" : "↵ Run  Esc", this.width), style: "accent" });
			} else {
				const prompt = this.width >= 30 ? "Commit message › " : this.width >= 12 ? "Message › " : "";
				out.push({ text: fit(prompt + this.input.display(this.width - Bun.stringWidth(prompt)), this.width), style: "accent" });
			}
		}
		return out;
	}

	private activate(action: Action | undefined): void {
		if (!action || !this.projectRows().some((item) => same(item.action, action))) return;
		this.notice = "";
		this.noticeError = false;
		this.press = undefined;
		if (action.type === "toggle" && action.id) {
			if (this.collapsed.has(action.id)) this.collapsed.delete(action.id);
			else this.collapsed.add(action.id);
			this.focus = action;
			this.render(this.width, this.height);
			this.move(0);
		} else if (action.type === "diagnostics") {
			this.report("Use rex-omp to include eval agents", true);
		} else if (action.type === "run-script" && action.id) {
			const script = this.script(action.id);
			if (!script) return;
			this.pendingScript = { id: action.id, label: script.label, command: script.command, cwd: script.executionCwd ?? script.cwd, source: script.source, offset: this.offset };
			this.inputKind = "run-script";
			this.offset = 0;
			this.focus = undefined;
		} else if (action.type === "curate-scripts") {
			this.curationPending = true;
			this.curationBefore = data(this.snapshot.scriptCuration).id;
			this.send({ type: "curate-scripts" });
		} else if (action.type === "commit") {
			this.inputKind = "commit";
			this.input = new Input();
		} else this.send(action);
	}

	private submit(): void {
		if (this.inputKind === "run-script") {
			const pending = this.pendingScript;
			const current = pending ? this.script(pending.id) : undefined;
			if (current?.state === "running") return;
			this.inputKind = undefined;
			this.pendingScript = undefined;
			this.focus = pending ? { type: "run-script", id: pending.id } : undefined;
			this.offset = pending?.offset ?? 0;
			// Validate raw values, not sanitized display text: the consent covers this exact execution.
			if (!pending || !current || typeof current.command !== "string" || !current.command.trim() || current.command !== pending.command || (current.executionCwd ?? current.cwd) !== pending.cwd || current.source !== pending.source) {
				this.report("Command changed; select it again", true);
				return;
			}
			this.send({ type: "run-script", id: pending.id });
			return;
		}
		const value = this.input.value().trim();
		if (!value) { this.report("Enter a commit message", true); return; }
		this.inputKind = undefined;
		this.input = new Input();
		this.notice = "";
		this.noticeError = false;
		this.send({ type: "commit", message: value });
	}

	private move(amount: number): void {
		const actions: number[] = [];
		let current = 0;
		for (let i = 0; i < this.rows.length; i++) {
			const item = this.rows[i]!;
			if (!item.action) continue;
			actions.push(i);
			if (same(item.action, this.focus)) current = actions.length - 1;
		}
		if (!actions.length) return;
		const index = actions[Math.max(0, Math.min(actions.length - 1, current + amount))]!;
		this.focus = this.rows[index]!.action;
		const available = Math.max(1, this.available);
		if (index < this.offset) this.offset = index;
		else if (index >= this.offset + available) this.offset = index - available + 1;
	}

	key(name: string, text?: string, modifiers: Modifiers = {}): void {
		const originalName = name;
		name = name.toLowerCase();
		if (name.startsWith("arrow")) name = name.slice(5);
		if (name === "return") name = "enter";
		if (name === "esc") name = "escape";
		if (name === "space" || name === "spacebar") name = " ";
		if (name === "tab" && modifiers.shift) name = "backtab";
		if (name === "quit" || modifiers.ctrl && (name === "c" || name === "d")) {
			this.press = undefined;
			this.send({ type: "hide" });
			return;
		}
		if (modifiers.ctrl && name === "u") name = "clear";
		this.press = undefined;
		if (this.inputKind) {
			if (name === "escape") {
				const pending = this.pendingScript;
				this.inputKind = undefined;
				this.pendingScript = undefined;
				this.input = new Input();
				this.notice = "";
				this.noticeError = false;
				if (pending) { this.offset = pending.offset; this.focus = { type: "run-script", id: pending.id }; }
			} else if (name === "enter") this.submit();
			else if (this.inputKind === "run-script") {
				if (name === "up") this.offset = Math.max(0, this.offset - 1);
				else if (name === "down") this.offset++;
				else if (name === "pageup") this.offset = Math.max(0, this.offset - Math.max(1, this.available));
				else if (name === "pagedown") this.offset += Math.max(1, this.available);
			} else {
				if (name === "backspace" || name === "delete" || name === "left" || name === "right" || name === "home" || name === "end" || name === "clear") this.input.key(name);
				else if (!modifiers.ctrl && !modifiers.alt && !modifiers.meta && name !== "tab" && name !== "backtab" && name !== "up" && name !== "down" && name !== "pageup" && name !== "pagedown" && (text !== undefined || Array.from(name).length === 1)) this.input.insert(text ?? (name === " " ? " " : originalName));
			}
			return;
		}
		if (modifiers.ctrl || modifiers.alt || modifiers.meta) return;
		const key = Array.from(name).length === 1 || name === "text" ? text ?? (name === " " ? " " : originalName) : name;
		this.keyboard = true;
		this.render(this.width, this.height);
		if (key === "q") this.send({ type: "hide" });
		else if (key === "up" || key === "k" || key === "backtab") this.move(-1);
		else if (key === "down" || key === "j" || key === "tab") this.move(1);
		else if (key === "pageup") this.move(-Math.max(1, this.available));
		else if (key === "pagedown") this.move(Math.max(1, this.available));
		else if (key === "home") this.move(-this.rows.length);
		else if (key === "end") this.move(this.rows.length);
		else if (key === "enter" || key === " ") this.activate(this.focus);
		else if (key === "left" || key === "right") {
			if (this.focus?.type === "toggle" && this.focus.id) {
				if (key === "left") this.collapsed.add(this.focus.id);
				else this.collapsed.delete(this.focus.id);
			} else if (key === "left") {
				const index = this.rows.findIndex((item) => same(item.action, this.focus));
				for (let i = index - 1; i >= 0; i--) {
					const item = this.rows[i]!;
					if (!item.group) continue;
					this.focus = item.action;
					this.collapsed.add(item.group);
					break;
				}
			}
			this.render(this.width, this.height);
			this.move(0);
		}
	}

	paste(text: string): void {
		if (this.inputKind === "commit") this.input.insert(text);
	}

	mouse(type: "down" | "up" | "drag" | "scroll", x: number, y: number, delta = 0): void {
		this.keyboard = false;
		this.render(this.width, this.height);
		if (type === "scroll") {
			this.press = undefined;
			if (Number.isFinite(delta)) this.offset = Math.max(0, this.offset + Math.sign(delta) * 3);
			return;
		}
		if (this.inputKind || type === "drag") { this.press = undefined; return; }
		const hit = Number.isInteger(x) && Number.isInteger(y) && x >= 0 && x < this.width && y >= 0 ? this.hits.get(y) : undefined;
		if (type === "down") this.press = hit ? { ...hit, x, y } : undefined;
		else if (type === "up") {
			const press = this.press;
			this.press = undefined;
			if (press && hit && press.x === x && press.y === y && press.identity === hit.identity && same(press.action, hit.action)) {
				this.focus = hit.action;
				this.activate(hit.action);
			}
		}
	}
}

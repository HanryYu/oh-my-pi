import type { Row, Style } from "./panel";
import { clean, fit, wrap } from "./text";

type DetailSnapshot = { title?: unknown; text?: unknown; task?: Record<string, unknown> };

export class Detail {
	private snapshot: DetailSnapshot = {};
	private lines: Row[] = [];
	private width = 0;
	private page = 1;
	private offset: number | undefined;

	constructor(private readonly kind: "diff" | "task", private readonly close: () => void) {
		this.offset = kind === "diff" ? 0 : undefined;
	}

	receive(snapshot: unknown) {
		this.snapshot = snapshot && typeof snapshot === "object" ? snapshot as DetailSnapshot : {};
		this.width = 0;
		if (this.kind === "diff") this.offset = 0;
	}

	report(message: string, error: boolean) {
		if (error) {
			this.snapshot = this.kind === "task" ? { task: { error: message } } : { title: "Changes", text: message };
			this.width = 0;
		}
	}

	render(width: number, height: number): Row[] {
		const task = this.snapshot.task;
		const isTask = this.kind === "task";
		this.page = Math.max(0, height - (isTask ? 2 : 1));
		const state = task?.state === "running" ? "Running" : `Exited ${task?.exitCode ?? "?"}`;
		const title = isTask ? task?.pid ? `${clean(task.label, true)} · PID ${task.pid} · ${state}` : "Task" : clean(this.snapshot.title, true) || "Changes";
		if (this.width !== width) {
			this.width = width;
			this.lines = [];
			const append = (text: string, style: Style = "text") => {
				for (const line of wrap(text, width)) this.lines.push({ text: line, style });
			};
			if (task) {
				if (task.pid) {
					append(`Command  ${clean(task.command, true)}`);
					append(`Directory  ${clean(task.cwd, true)}`);
					append(`Log  ${clean(task.logFile, true)}`, "muted");
					if (task.truncated) append("[Earlier output omitted · showing recent log tail]", "muted");
					append("");
					const log = clean(task.text);
					append(log || "[No output yet]", log ? "text" : "muted");
				}
				if (task.error) append(clean(task.error), "error");
			} else if (!isTask) {
				for (const line of clean(this.snapshot.text).split("\n")) {
					append(line, line.startsWith("+") ? "good" : line.startsWith("-") ? "error" : line.startsWith("@@") ? "accent" : "text");
				}
			}
		}
		const start = this.offset === undefined ? this.maximum() : Math.min(this.offset, this.maximum());
		const rows: Row[] = [{ text: fit(title, width), style: "heading" }, ...this.lines.slice(start, start + this.page)];
		if (isTask && height >= 2) {
			while (rows.length < height - 1) rows.push({ text: "", style: "text" });
			rows.push({ text: fit("↑↓ Scroll · Home Details · End Follow · Esc Close", width), style: "muted" });
		}
		return rows;
	}

	private maximum() { return Math.max(0, this.lines.length - this.page); }
	private move(delta: number) {
		this.offset = Math.max(0, Math.min(this.maximum(), (this.offset ?? this.maximum()) + delta));
	}

	key(name: string, input?: string, modifiers?: { ctrl?: boolean }) {
		if (name === "escape" || input === "q" || (modifiers?.ctrl && (name === "c" || name === "d"))) this.close();
		else if (name === "home") this.offset = 0;
		else if (name === "end" || input === "G") this.offset = undefined;
		else if (name === "up" || input === "k") this.move(-1);
		else if (name === "down" || input === "j") this.move(1);
		else if (name === "pageup") this.move(-Math.max(1, this.page - 1));
		else if (name === "pagedown") this.move(Math.max(1, this.page - 1));
	}

	paste(_text: string) {}
	mouse(type: string, _x: number, _y: number, delta = 0) { if (type === "scroll") this.move(delta); }
}

import { type DiffFile, parseDiff } from "./diff-content";
import type { Row, Style } from "./panel";
import { clean, fit, wrap } from "./text";

type Span = NonNullable<Row["spans"]>[number];

function spans(parts: Span[]): Row {
	return { text: parts.map(part => part.text).join(""), style: "text", spans: parts };
}

function padded(text: string, width: number): string {
	return text + " ".repeat(Math.max(0, width - Bun.stringWidth(text)));
}

function stat(added: number, removed: number): Span[] {
	return [{ text: `+${added}`, style: "good" }, { text: "  ", style: "muted" }, { text: `−${removed}`, style: "error" }];
}

function withStat(label: string, style: Style, changes: Span[], width: number): Row {
	const size = changes.reduce((total, part) => total + Bun.stringWidth(part.text), 0);
	if (!size || Bun.stringWidth(label) + size + 2 > width) return { text: fit(label, width), style };
	return spans([{ text: padded(label, width - size), style }, ...changes]);
}

function bodyRows(file: DiffFile | undefined, width: number): { rows: Row[]; hunks: number[] } {
	const rows: Row[] = [];
	const hunks: number[] = [];
	if (!file) return { rows, hunks };
	const append = (text: string, style: Style) => {
		for (const row of wrap(text, width)) rows.push({ text: row, style });
	};
	if (file.previous && file.previous !== file.path) append(`From ${file.previous}`, "muted");
	if (file.status === "?") append("Untracked file · contents not shown", "muted");
	let digits = 1;
	for (const line of file.lines) digits = Math.max(digits, String(Math.max(line.old ?? 0, line.next ?? 0)).length);
	// Both line numbers fit on a normal pane; use a single number when its gutter would crowd the code.
	const columns = width >= 2 * digits + 22 ? 2 : width >= digits + 14 ? 1 : 0;
	const markerWidth = width >= 8 ? 3 : width >= 4 ? 2 : 1;
	const gutter = columns ? digits * columns + columns + 2 : 0;
	const contentWidth = Math.max(1, width - gutter - markerWidth);
	for (const line of file.lines) {
		if (line.kind === "hunk") {
			if (hunks.length) rows.push({ text: "", style: "text" });
			hunks.push(rows.length);
			const sections = /^@@\s*(.*?)\s*@@\s*(.*)$/.exec(line.text);
			const label = sections ? `── ${sections[1]}${sections[2] ? `  ${sections[2]}` : ""}` : `── ${line.text}`;
			append(label, "accent");
			continue;
		}
		if (line.kind === "meta") { append(`  ${line.text}`, "muted"); continue; }
		const surface = line.kind === "add" || line.kind === "remove" ? line.kind : undefined;
		const sign = line.kind === "add" ? "+" : line.kind === "remove" ? "−" : " ";
		const style = line.kind === "add" ? "good" : line.kind === "remove" ? "error" : "text";
		const number = (value?: number) => (value === undefined ? "" : String(value)).padStart(digits);
		const nums = columns === 2 ? `${number(line.old)} ${number(line.next)}  │` :
			columns === 1 ? `${number(line.next ?? line.old)}  │` : "";
		let first = true;
		for (const code of wrap(line.text, contentWidth)) {
			const marker = first ? sign : "↳";
			const rail = columns ? first ? nums : `${" ".repeat(gutter - 1)}│` : "";
			const prefix = markerWidth === 3 ? ` ${marker} ` : markerWidth === 2 ? ` ${marker}` : marker;
			rows.push(spans([
				{ text: rail, style: "muted" },
				{ text: prefix, style, surface },
				{ text: code, style: "text", surface },
			]));
			first = false;
		}
	}
	return { rows, hunks };
}

export class Diff {
	private patch = parseDiff(undefined);
	private title = "Changes";
	private error = "";
	private loaded = false;
	private partial = false;
	private selected = 0;
	private railStart = 0;
	private railHeight = 0;
	private railWidth = 0;
	private bodyTop = 0;
	private held: number | undefined;
	private top = 0;
	private page = 1;
	private cachedWidth = 0;
	private rows: Row[] = [];
	private hunks: number[] = [];
	private totals: Span[] = [];

	constructor(private readonly close: () => void) {}

	receive(snapshot: unknown) {
		const data = snapshot && typeof snapshot === "object" ? snapshot as { title?: unknown; text?: unknown } : {};
		this.title = clean(data.title, true) || "Changes";
		this.patch = parseDiff(data.text);
		this.partial = this.patch.notes.some(note => /截断|truncat/i.test(note));
		let added = 0, removed = 0;
		for (const file of this.patch.files) { added += file.added; removed += file.removed; }
		this.totals = this.patch.files.length && !this.partial ? stat(added, removed) : [];
		this.error = "";
		this.loaded = true;
		this.select(0);
		this.railStart = 0;
		this.held = undefined;
	}

	report(message: string, error: boolean) {
		if (!error) return;
		this.error = clean(message, true);
		this.cachedWidth = 0;
	}

	private select(index: number) {
		this.selected = Math.max(0, Math.min(index, this.patch.files.length - 1));
		this.top = 0;
		this.cachedWidth = 0;
		if (this.selected < this.railStart) this.railStart = this.selected;
		else if (this.railHeight && this.selected >= this.railStart + this.railHeight) this.railStart = this.selected - this.railHeight + 1;
	}

	render(width: number, height: number): Row[] {
		if (!height) return [];
		const { files, intro, notes } = this.patch;
		const file = files[this.selected];
		const count = files.length ? `  ${files.length}${this.partial ? "+" : ""} ${files.length === 1 && !this.partial ? "file" : "files"}` : this.partial ? "  Partial diff" : "";
		const out = [withStat(`▌ ${this.title}${count}`, "project", this.totals, width)];
		if (height >= 7 && intro) {
			const base = intro.startsWith("相对 HEAD") ? "HEAD · staged + unstaged" :
				intro.startsWith("HEAD 尚不存在") ? "Empty tree · staged + unstaged" : intro;
			out.push({ text: fit(`  ${base}`, width), style: "muted" });
		}
		if (height >= 9) out.push({ text: "─".repeat(width), style: "muted" });
		const showFooter = height - out.length > 2;
		const oldRailWidth = this.railWidth;
		this.railWidth = width >= 96 && files.length > 1 && height - out.length >= 5 ? Math.min(32, Math.floor(width / 3)) : 0;
		const pane = width - (this.railWidth ? this.railWidth + 2 : 0);
		const withRail = (row: Row, label = "", style: Style = "muted") => {
			if (!this.railWidth) return row;
			return spans([{ text: padded(fit(label, this.railWidth - 1), this.railWidth), style },
				{ text: "│ ", style: "muted" }, ...(row.spans ?? [row])]);
		};
		if (height - out.length > 1 && file) {
			// Long paths wrap here even when the navigation rail has to abbreviate them.
			const fileLabel = `${file.status}  ${file.path}`;
			const title = wrap(fileLabel, pane);
			const maxTitle = Math.max(1, height - out.length - (showFooter ? 2 : 1));
			for (let i = 0; i < Math.min(maxTitle, title.length); i++) {
				const row = title.length === 1 && file.status !== "?" ? withStat(fileLabel, "heading", stat(file.added, file.removed), pane) :
					{ text: i === maxTitle - 1 && title.length > maxTitle ? fit(`${title[i]}…`, pane) : title[i]!, style: "heading" as const };
				out.push(withRail(row, i ? "" : " Files", "heading"));
			}
		}
		this.bodyTop = out.length;
		this.page = Math.max(0, height - this.bodyTop - (showFooter ? 1 : 0));
		this.railHeight = this.railWidth ? this.page : 0;
		if (!oldRailWidth && this.railHeight && this.selected >= this.railHeight) this.railStart = this.selected - this.railHeight + 1;
		this.railStart = Math.min(this.railStart, Math.max(0, files.length - this.railHeight));
		if (this.cachedWidth !== pane) {
			this.cachedWidth = pane;
			const body = bodyRows(file, pane);
			this.rows = body.rows;
			this.hunks = body.hunks;
			if (this.error || !file || this.selected === files.length - 1 && notes.length) {
				if (this.rows.length) this.rows.push({ text: "", style: "text" });
				const messages = this.error ? [this.error] : notes.length ? notes : [this.loaded ? "No changes" : "Loading changes…"];
				for (const message of messages) for (const row of wrap(message, pane)) this.rows.push({ text: row, style: this.error ? "error" : "muted" });
			}
		}
		const start = Math.min(this.top, Math.max(0, this.rows.length - 1));
		for (let i = 0; i < this.page; i++) {
			const index = this.railStart + i;
			const item = files[index];
			const current = index === this.selected;
			const label = item ? `${current ? "›" : " "} ${item.status} ${item.path}` : "";
			out.push(withRail(this.rows[start + i] ?? { text: "", style: "text" }, label, current ? "selected" : "text"));
		}
		if (showFooter) {
			const hints = width >= 56 ? ["↑↓ Scroll", ...(this.hunks.length ? ["n/N Hunk"] : []), ...(files.length > 1 ? ["[ ] File"] : []), "Esc Close"] :
				["↑↓", ...(this.hunks.length ? ["n/N"] : []), ...(files.length > 1 ? ["[ ]"] : []), "Esc"];
			out.push({ text: fit(` ${hints.join("   ")}`, width), style: "muted" });
		}
		return out;
	}

	private maximum() { return Math.max(0, this.rows.length - this.page); }
	private move(delta: number) { this.top = Math.max(0, Math.min(Math.max(this.maximum(), this.top), this.top + delta)); }

	key(name: string, input?: string, modifiers?: { ctrl?: boolean }) {
		if (name === "escape" || input === "q" || (modifiers?.ctrl && (name === "c" || name === "d"))) { this.close(); return; }
		if (modifiers?.ctrl) return;
		this.held = undefined;
		if (name === "home" || input === "g") this.top = 0;
		else if (name === "end" || input === "G") this.top = this.maximum();
		else if (name === "up" || input === "k") this.move(-1);
		else if (name === "down" || input === "j") this.move(1);
		else if (name === "pageup") this.move(-Math.max(1, this.page - 1));
		else if (name === "pagedown") this.move(Math.max(1, this.page - 1));
		else if (input === "[" && this.selected > 0) this.select(this.selected - 1);
		else if (input === "]" && this.selected < this.patch.files.length - 1) this.select(this.selected + 1);
		else if (input === "n" || input === "N") {
			const hunk = input === "n" ? this.hunks.find(row => row > this.top) : this.hunks.findLast(row => row < this.top);
			// Jump to the actual hunk header even when there are fewer lines after it than a full page.
			if (hunk !== undefined) this.top = hunk;
		}
	}

	paste(_text: string) {}

	mouse(type: string, x: number, y: number, delta = 0) {
		const row = y - this.bodyTop;
		const inRail = x >= 0 && x < this.railWidth && row >= 0 && row < this.railHeight;
		const index = inRail ? this.railStart + row : undefined;
		if (type === "down") this.held = index;
		else if (type === "up") {
			if (index !== undefined && index === this.held && this.patch.files[index] && index !== this.selected) this.select(index);
			this.held = undefined;
		} else if (type === "drag") this.held = undefined;
		else if (type === "scroll") {
			this.held = undefined;
			if (inRail) this.railStart = Math.max(0, Math.min(this.patch.files.length - this.railHeight, this.railStart + delta));
			else this.move(delta);
		}
	}
}

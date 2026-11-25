import { BoxRenderable, createCliRenderer, RGBA, StyledText, TextAttributes, TextRenderable } from "@opentui/core";
import type { Subprocess } from "bun";
import { closeSync, constants, type FSWatcher, fstatSync, openSync, readFileSync, watch } from "node:fs";
import { join } from "node:path";
import { Detail } from "./detail";
import { Diff } from "./diff";
import { type Action, Panel, type Style } from "./panel";
import { clean } from "./text";

const [kind, directory, mode, ...command] = Bun.argv.slice(2);
if ((kind !== "panel" && kind !== "diff" && kind !== "task") || !directory?.startsWith("/") ||
	(mode !== undefined && mode !== "request" && mode !== "observer") ||
	(mode !== undefined && !command[0]?.startsWith("/")) || (kind === "panel" && !mode)) {
	throw new Error("Usage: tui-entry panel|diff|task /snapshot/root [request|observer /command …]");
}

// Foreground roles follow the active Rex theme; diff surfaces tint that same background.
const defaultFg = RGBA.defaultForeground();
const foreground: Record<Style, RGBA> = {
	text: defaultFg, heading: defaultFg, muted: RGBA.fromIndex(8), accent: RGBA.fromIndex(6),
	project: RGBA.fromIndex(6), selected: defaultFg, error: RGBA.fromIndex(1), good: RGBA.fromIndex(2),
};
const emphasis: Partial<Record<Style, number>> = {
	heading: TextAttributes.BOLD, project: TextAttributes.BOLD, selected: TextAttributes.INVERSE,
};
const renderer = await createCliRenderer({
	backgroundColor: RGBA.defaultBackground(), screenMode: "alternate-screen",
	consoleMode: "disabled", openConsoleOnError: false, exitOnCtrlC: false,
	useKittyKeyboard: null, useMouse: true, enableMouseMovement: false,
});
const snapshotName = kind === "panel" ? "view.json" : kind === "diff" ? "preview.json" : "task.json";
const source = join(directory, snapshotName);
let closing = false;
let queue = Promise.resolve();
let observer: Subprocess<"pipe", "ignore", "pipe"> | undefined;

function finish() {
	if (closing) return;
	closing = true;
	renderer.destroy();
}

function send(action: Action) {
	if (closing) return;
	const exit = action.type === "hide" || action.type === "close-preview";
	if (!mode || (exit && mode === "observer" && action.type === "hide")) {
		if (exit) finish();
		return;
	}
	queue = queue.then(async () => {
		if (closing) return;
		const payload = `${JSON.stringify(action)}\n`;
		try {
			if (observer) {
				if (observer.exitCode !== null || observer.signalCode !== null) throw new Error("Workspace observer stopped");
				observer.stdin.write(payload);
				await observer.stdin.flush();
			} else {
				const child = Bun.spawn(command, { stdin: new Response(payload), stdout: "ignore", stderr: "pipe",
					signal: AbortSignal.timeout(4000) });
				const [code, error] = await Promise.all([child.exited, new Response(child.stderr).text()]);
				if (code !== 0) throw new Error(clean(error, true) || "Workspace request failed");
			}
			if (exit) finish();
		} catch (error) {
			model.report(error instanceof Error ? error.message : String(error), true);
			if (exit) finish();
			else draw();
		}
	});
}

const closePreview = () => send({ type: "close-preview" });
const model = kind === "panel" ? new Panel(send) : kind === "diff" ? new Diff(closePreview) : new Detail(closePreview);
const screen = new BoxRenderable(renderer, {
	width: "100%", height: "100%", flexDirection: "column", overflow: "hidden",
	onMouseDown(event) { if (event.button === 0) { model.mouse("down", event.x, event.y); draw(); } },
	onMouseUp(event) { if (event.button === 0) { model.mouse("up", event.x, event.y); draw(); } },
	onMouseDrag(event) { model.mouse("drag", event.x, event.y); draw(); },
	onMouseScroll(event) {
		if (event.scroll?.direction === "up" || event.scroll?.direction === "down") {
			model.mouse("scroll", event.x, event.y, event.scroll.direction === "up" ? -3 : 3);
			draw();
		}
	},
});
renderer.root.add(screen);
const slots: TextRenderable[] = [];
const diffSurface: Partial<Record<"add" | "remove", RGBA>> = {};
if (kind === "diff") {
	const updateDiffColors = (palette: { defaultBackground: string | null; palette: readonly (string | null)[] }) => {
		const base = palette.defaultBackground ? RGBA.fromHex(palette.defaultBackground) : undefined;
		for (const [role, index] of [["add", 2], ["remove", 1]] as const) {
			const color = palette.palette[index];
			if (!base || !color) { delete diffSurface[role]; continue; }
			const tone = RGBA.fromHex(color);
			diffSurface[role] = RGBA.fromValues(
				base.r + (tone.r - base.r) * 0.16,
				base.g + (tone.g - base.g) * 0.16,
				base.b + (tone.b - base.b) * 0.16,
			);
		}
		draw();
	};
	renderer.on("palette", updateDiffColors);
	void renderer.getPalette({ timeout: 350 }).catch(() => { /* Indexed markers remain visible without a palette reply. */ });
}
function draw() {
	if (closing) return;
	const height = Math.max(1, renderer.height);
	// Leave the last column unused, matching Rex's existing workspace chrome.
	const width = Math.max(1, renderer.width - 1);
	const rows = model.render(width, height);
	while (slots.length > height) slots.pop()!.destroy();
	for (let index = 0; index < height; index++) {
		const row = rows[index];
		const style = row?.style ?? "text";
		const fg = foreground[style];
		const attributes = emphasis[style] ?? TextAttributes.NONE;
		const text = row?.text ?? "";
		const content = row?.spans ? new StyledText(row.spans.map((span, i, all) => {
			const bg = span.surface && diffSurface[span.surface];
			const value = bg && i === all.length - 1 ? span.text + " ".repeat(Math.max(0, width - Bun.stringWidth(text))) : span.text;
			return { __isChunk: true, text: value, fg: foreground[span.style], bg, attributes: emphasis[span.style] };
		})) : row?.detail ? new StyledText([
			{ __isChunk: true, text: text.slice(0, row.detail.start), fg, attributes },
			{ __isChunk: true, text: text.slice(row.detail.start), fg: foreground[row.detail.style] },
		]) : text;
		let node = slots[index];
		if (!node) {
			node = new TextRenderable(renderer, { width: "100%", height: 1, flexShrink: 0,
				content, fg, attributes, selectable: false, wrapMode: "none" });
			slots[index] = node;
			screen.add(node);
		} else {
			node.content = content;
			node.fg = fg;
			node.attributes = attributes;
		}
	}
}

renderer.keyInput.on("keypress", event => {
	const name = event.name === "return" ? "enter" : event.name;
	const alt = event.meta || event.option;
	const text = !event.ctrl && !alt && !event.super && !event.hyper && event.sequence &&
		!/[\p{Cc}\p{Cs}]/u.test(event.sequence) ? event.sequence : undefined;
	model.key(name, text, { ctrl: event.ctrl, shift: event.shift, alt, meta: event.super });
	draw();
});
const decode = new TextDecoder();
renderer.keyInput.on("paste", event => { model.paste(decode.decode(event.bytes)); draw(); });
renderer.on("resize", draw);

let last = "";
let readError = "";
function readSnapshot() {
	let fd: number | undefined;
	try {
		fd = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		const info = fstatSync(fd, { bigint: true });
		const version = `${info.ino}:${info.mtimeNs}:${info.size}`;
		if (last === version) return;
		if (!info.isFile() || info.size > 1024n * 1024n) throw new Error("Invalid workspace snapshot size or type");
		const snapshot = JSON.parse(readFileSync(fd, "utf8"));
		last = version;
		readError = "";
		if (snapshot?.closed === true) finish();
		else { model.receive(snapshot); draw(); }
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		const message = error instanceof Error ? error.message : String(error);
		if (message !== readError) { readError = message; model.report(message, true); draw(); }
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

let snapshots: FSWatcher | undefined;
try {
	// Writers replace the file atomically. Watch its parent, not an old inode.
	snapshots = watch(directory, { persistent: false }, (_, name) => {
		if (name === snapshotName || name === null) readSnapshot();
	});
	snapshots.on("error", () => snapshots?.close());
} catch {
	// Reconcile periodically even on filesystems without notifications.
}
const interval = setInterval(readSnapshot, 5_000);
renderer.on("destroy", () => {
	closing = true;
	snapshots?.close();
	clearInterval(interval);
	if (observer) observer.stdin.end();
});
if (mode === "observer") {
	observer = Bun.spawn(command, { stdin: "pipe", stdout: "ignore", stderr: "pipe" });
	const child = observer;
	void Promise.all([child.exited, new Response(child.stderr).text()]).then(([code, error]) => {
		if (!closing) {
			readSnapshot(); // A departing agy marks its snapshot closed before exiting.
			if (!closing) { model.report(clean(error, true) || `Workspace observer stopped (${code})`, true); draw(); }
		}
	});
}
readSnapshot();
draw();
await renderer.closed;

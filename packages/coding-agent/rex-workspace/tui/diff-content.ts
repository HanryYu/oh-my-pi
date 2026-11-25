import { clean } from "./text.ts";

export type DiffLine = {
	kind: "hunk" | "add" | "remove" | "context" | "meta";
	text: string;
	old?: number;
	next?: number;
};

export type DiffFile = {
	path: string;
	status: "M" | "A" | "D" | "R" | "C" | "?";
	previous?: string;
	added: number;
	removed: number;
	lines: DiffLine[];
};

type Paths = { old: string; next: string };
type Hunk = { old: number; next: number; oldLeft: number; nextLeft: number; header: string };
type Current = { file: DiffFile; header: string; seenHunk: boolean; unnumbered: boolean };

const decoder = new TextDecoder();
const escapes: Record<string, string> = {
	a: "\x07", b: "\b", t: "\t", n: "\n", v: "\v", f: "\f", r: "\r", '"': '"', "\\": "\\",
};

/** Git quotes bytes, not Unicode code points: adjacent octal escapes form UTF-8. */
function quotedPath(value: string): { path: string; end: number } | undefined {
	if (!value.startsWith('"')) return;
	let path = "";
	const bytes: number[] = [];
	const flush = () => {
		if (bytes.length) {
			path += decoder.decode(new Uint8Array(bytes));
			bytes.length = 0;
		}
	};
	for (let i = 1; i < value.length; i++) {
		const char = value[i];
		if (char === '"') {
			flush();
			return { path: clean(path, true), end: i + 1 };
		}
		if (char === "\\") {
			const octal = /^[0-7]{1,3}/.exec(value.slice(i + 1));
			if (octal) {
				bytes.push(Number.parseInt(octal[0], 8));
				i += octal[0].length;
				continue;
			}
			flush();
			if (i + 1 >= value.length) return;
			const escaped = value[++i];
			path += escapes[escaped] ?? `\\${escaped}`;
		} else {
			flush();
			path += char;
		}
	}
}

function pathValue(value: string): string {
	const quoted = quotedPath(value);
	return quoted && quoted.end === value.length ? quoted.path : clean(value, true);
}

function withoutPrefix(path: string): string {
	return /^[abciw12]\//.test(path) ? path.slice(2) : path;
}

function headerPaths(value: string): Paths | undefined {
	if (value.startsWith('"')) {
		const first = quotedPath(value);
		if (!first || value[first.end] !== " ") return;
		const rest = value.slice(first.end + 1);
		const second = rest.startsWith('"') ? quotedPath(rest) : undefined;
		if (!rest || (rest.startsWith('"') && (!second || second.end !== rest.length))) return;
		return { old: first.path, next: second ? second.path : rest };
	}
	// Spaces are legal unquoted Git path characters. Prefer the matching pair
	// (ordinary edits), and let ---/+++ or rename metadata resolve ambiguity.
	const candidates: Paths[] = [];
	for (let i = value.indexOf(" "); i >= 0; i = value.indexOf(" ", i + 1)) {
		const rest = value.slice(i + 1);
		if (rest.startsWith('"')) {
			const second = quotedPath(rest);
			if (second && second.end === rest.length) candidates.push({ old: value.slice(0, i), next: second.path });
		} else if (/^[abciw12]\//.test(rest)) {
			candidates.push({ old: value.slice(0, i), next: rest });
		}
	}
	return candidates.find(pair => withoutPrefix(pair.old) === withoutPrefix(pair.next)) ??
		(candidates.length === 1 ? candidates[0] : undefined);
}

function applyPaths(file: DiffFile, paths: Paths): void {
	const old = paths.old === "/dev/null" ? "" : withoutPrefix(paths.old);
	const next = paths.next === "/dev/null" ? "" : withoutPrefix(paths.next);
	file.path = next || old;
	if (!old && next) file.status = "A";
	else if (old && !next) file.status = "D";
	else if (old && next && old !== next) {
		file.status = file.status === "C" ? "C" : "R";
		file.previous = old;
	}
}

function inputText(value: unknown): string {
	try {
		const text = typeof value === "string" ? value : value == null ? "" : String(value);
		// Git terminates unquoted ---/+++ space paths with a tab. Preserve
		// that delimiter through clean(), without colliding with literal text.
		const escaped = text.replace(/[\uE000\t]/g, char => char === "\t" ? "\uE000t" : "\uE000\uE000");
		return clean(escaped).replace(/\uE000([\uE000t])/g, (_, char: string) => char === "t" ? "\t" : "\uE000");
	} catch {
		return "";
	}
}

/** Parse only supplied rows; counts never imply that a capped patch is complete. */
export function parseDiff(value: unknown): { intro: string; files: DiffFile[]; notes: string[] } {
	const rows = inputText(value).split("\n");
	const files: DiffFile[] = [];
	const notes: string[] = [];
	let intro = "";
	let current: Current | undefined;
	let hunk: Hunk | undefined;
	let untracked = false;
	let binary = false;

	const endHunk = () => {
		if (hunk && (hunk.oldLeft || hunk.nextLeft)) {
			notes.push(`${current?.file.path || "补丁"}: ${hunk.header}（内容不完整，缺少旧行 ${hunk.oldLeft} / 新行 ${hunk.nextLeft}）`);
		}
		hunk = undefined;
	};
	const finish = () => {
		endHunk();
		if (current) {
			if (current.file.path) files.push(current.file);
			else {
				if (current.header) notes.push(current.header);
				for (const line of current.file.lines) {
					const prefix = line.kind === "add" ? "+" : line.kind === "remove" ? "-" : line.kind === "context" ? " " : "";
					notes.push(prefix + line.text);
				}
			}
		}
		current = undefined;
		binary = false;
	};
	const start = (header: string, paths?: Paths) => {
		finish();
		current = { file: { path: "", status: "M", added: 0, removed: 0, lines: [] }, header, seenHunk: false, unnumbered: false };
		if (paths) applyPaths(current.file, paths);
	};
	const meta = (text: string) => current!.file.lines.push({ kind: "meta", text });
	const incompleteNumbering = () => {
		if (!current!.unnumbered) {
			notes.push(`${current!.file.path || "补丁"}: 存在无法匹配 hunk 范围的内容行；仅统计可见内容`);
			current!.unnumbered = true;
		}
	};

	for (let i = 0; i < rows.length; i++) {
		const row = rows[i];
		if (/^(?:相对 HEAD（暂存 \+ 未暂存）|HEAD 尚不存在；相对空树（暂存 \+ 未暂存）)$/.test(row)) {
			finish();
			intro = intro ? `${intro}\n${row}` : row;
			continue;
		}
		if (/^未跟踪文件(?:（.*）)?[:：]$/.test(row)) {
			finish();
			untracked = true;
			continue;
		}
		if (untracked && row.startsWith("  ") && row.length > 2) {
			// The producer lists literal, sanitized paths, not C-quoted tokens.
			files.push({ path: row.slice(2), status: "?", added: 0, removed: 0, lines: [] });
			continue;
		}
		if (/^\[.*(?:截断|省略|truncat|omitt).*/i.test(row)) {
			endHunk();
			notes.push(row);
			continue;
		}
		if (row.startsWith("diff --git ")) {
			untracked = false;
			start(row, headerPaths(row.slice(11)));
			continue;
		}
		if (untracked) {
			if (row) notes.push(row);
			continue;
		}

		const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?:.*)$/.exec(row);
		if (match && current) {
			endHunk();
			const numbers = [match[1], match[3], match[2] ?? "1", match[4] ?? "1"].map(Number);
			current.seenHunk = true;
			current.file.lines.push({ kind: "hunk", text: row });
			if (numbers.every(Number.isSafeInteger) && numbers[0] <= Number.MAX_SAFE_INTEGER - numbers[2] &&
				numbers[1] <= Number.MAX_SAFE_INTEGER - numbers[3]) {
				hunk = { old: numbers[0], next: numbers[1], oldLeft: numbers[2], nextLeft: numbers[3], header: row };
			} else incompleteNumbering();
			binary = false;
			continue;
		}
		if (current && row.startsWith("\\ No newline at end of file")) {
			meta(row.slice(2));
			continue;
		}
		if (row.startsWith("--- ") && rows[i + 1]?.startsWith("+++ ") &&
			(!current?.seenHunk || (hunk && hunk.oldLeft === 0 && hunk.nextLeft === 0))) {
			const paths = {
				old: pathValue(row.slice(4).split("\t", 1)[0]),
				next: pathValue(rows[++i].slice(4).split("\t", 1)[0]),
			};
			if (!current || current.seenHunk) start("", paths);
			else applyPaths(current.file, paths);
			continue;
		}
		// A hunk owns its prefixed rows, even when their text looks like file
		// headers. Never reinterpret ---/+++ content as a pathname.
		if (current && hunk && /^[ +\-]/.test(row)) {
			const kind = row[0] === "+" ? "add" : row[0] === "-" ? "remove" : "context";
			const line: DiffLine = { kind, text: row.slice(1) };
			if (kind !== "add") {
				if (hunk.oldLeft > 0) { line.old = hunk.old++; hunk.oldLeft--; }
				else incompleteNumbering();
			}
			if (kind !== "remove") {
				if (hunk.nextLeft > 0) { line.next = hunk.next++; hunk.nextLeft--; }
				else incompleteNumbering();
			}
			if (kind === "add") current.file.added++;
			if (kind === "remove") current.file.removed++;
			current.file.lines.push(line);
			continue;
		}
		if (!current) {
			if (row) notes.push(row);
			continue;
		}

		let binaryPayload = false;
		if (binary && /^[A-Za-z][0-9A-Za-z!#$%&()*+\-;<=>?@^_`{|}~]+$/.test(row)) {
			const bytes = row.charCodeAt(0) - (row[0] <= "Z" ? 64 : 70);
			binaryPayload = row.length === 1 + 5 * Math.ceil(bytes / 4);
		}
		if (/^(?:new file mode|deleted file mode|old mode|new mode) \d+$/.test(row)) {
			endHunk();
			if (row.startsWith("new file")) current.file.status = "A";
			if (row.startsWith("deleted file")) current.file.status = "D";
			meta(row);
		} else if (/^(?:rename|copy) (?:from|to) /.test(row)) {
			endHunk();
			const change = /^(rename|copy) (from|to) (.*)$/.exec(row)!;
			const path = pathValue(change[3]);
			current.file.status = change[1] === "copy" ? "C" : "R";
			if (change[2] === "from") current.file.previous = path;
			else current.file.path = path;
			meta(`${change[1]} ${change[2]} ${path}`);
		} else if (/^index [0-9a-f]+\.\.[0-9a-f]+(?: \d+)?$/i.test(row) || /^(?:dis)?similarity index \d+%$/.test(row)) {
			// Hashes and similarity bookkeeping add no readable patch content.
		} else if (/^Binary files .+ differ$/.test(row) || row === "GIT binary patch") {
			endHunk();
			meta(row === "GIT binary patch" ? "二进制补丁（不展开正文）" : row);
			binary = row === "GIT binary patch";
		} else if (binary && (/^(?:literal|delta) \d+$/.test(row) || binaryPayload || !row)) {
			// Git's encoded binary payload is machine data, not source text.
		} else if (row.startsWith("@@")) {
			endHunk();
			current.seenHunk = true;
			meta(row);
			incompleteNumbering();
		} else if (current.seenHunk && /^[ +\-]/.test(row)) {
			const kind = row[0] === "+" ? "add" : row[0] === "-" ? "remove" : "context";
			current.file.lines.push({ kind, text: row.slice(1) });
			if (kind === "add") current.file.added++;
			if (kind === "remove") current.file.removed++;
			incompleteNumbering();
		} else {
			endHunk();
			if (row) notes.push(row);
		}
	}
	finish();
	for (const file of files) {
		file.path = clean(file.path, true);
		if (file.previous !== undefined) file.previous = clean(file.previous, true);
		for (const line of file.lines) line.text = clean(line.text);
	}
	for (let i = 0; i < notes.length; i++) notes[i] = clean(notes[i]);
	return { intro, files, notes };
}

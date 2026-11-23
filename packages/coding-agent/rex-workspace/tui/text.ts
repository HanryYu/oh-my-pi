const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Plain terminal text, without escape sequences, bidi overrides or control codes. */
export function clean(value: unknown, singleLine = false): string {
	if (typeof value !== "string") return "";
	const out: string[] = [];
	for (let i = 0; i < value.length; ) {
		const code = value.codePointAt(i)!;
		const char = String.fromCodePoint(code);
		i += char.length;
		if (code === 0x1b || code === 0x9b || code === 0x9d || code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) {
			const next = code === 0x1b ? value[i++] : code === 0x9b ? "[" : code === 0x9d ? "]" : "P";
			if (next === "[") {
				while (i < value.length) {
					const n = value.charCodeAt(i++);
					if (n >= 0x40 && n <= 0x7e) break;
				}
			} else if (next === "]" || next === "P" || next === "X" || next === "^" || next === "_") {
				while (i < value.length) {
					const n = value.charCodeAt(i++);
					if (n === 0x9c || (next === "]" && n === 7)) break;
					if (n === 0x1b && value[i] === "\\") { i++; break; }
				}
			} else if (next !== undefined) {
				// ESC intermediates (for example charset designation ESC ( B).
				let n = next.charCodeAt(0);
				while (n >= 0x20 && n <= 0x2f && i < value.length) n = value.charCodeAt(i++);
			}
			continue;
		}
		if (code === 13 && value[i] === "\n") continue;
		if (code === 10 || code === 13 || code === 0x2028 || code === 0x2029) out.push(singleLine ? " " : "\n");
		else if (code === 9) out.push(singleLine ? " " : "    ");
		else if (code < 32 || (code >= 127 && code <= 159) || (code >= 0x202a && code <= 0x202e) ||
			(code >= 0x2060 && code <= 0x206f) || code === 0x061c || code === 0x200e || code === 0x200f ||
			code === 0xfeff || code === 0x00ad || code === 0x200b || (code >= 0xd800 && code <= 0xdfff)) continue;
		else out.push(char);
	}
	return out.join("");
}

function cells(width: number): number {
	return Number.isFinite(width) ? Math.max(0, Math.floor(width)) : 0;
}

/** Truncate at a grapheme boundary, reserving a cell for an ellipsis. */
export function fit(value: string, width: number): string {
	width = cells(width);
	if (!width) return "";
	const text = clean(value, true);
	if (Bun.stringWidth(text) <= width) return text;
	const out: string[] = [];
	let used = 0;
	for (const { segment } of segmenter.segment(text)) {
		const size = Bun.stringWidth(segment);
		if (used + size > width - 1) break;
		out.push(segment);
		used += size;
	}
	return `${out.join("")}…`;
}

/** Hard-wrap plain text without splitting graphemes or overflowing a narrow pane. */
export function wrap(value: string, width: number): string[] {
	width = Math.max(1, cells(width));
	const result: string[] = [];
	let part: string[] = [];
	let used = 0;
	for (const { segment } of segmenter.segment(clean(value))) {
		if (segment === "\n") {
			result.push(part.join(""));
			part = [];
			used = 0;
			continue;
		}
		const size = Bun.stringWidth(segment);
		if (used + size > width && part.length) {
			result.push(part.join(""));
			part = [];
			used = 0;
		}
		if (size <= width) {
			part.push(segment);
			used += size;
		}
	}
	result.push(part.join(""));
	return result;
}

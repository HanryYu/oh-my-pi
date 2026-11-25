import { expect, test } from "bun:test";
import { Detail } from "../../packages/coding-agent/rex-workspace/tui/detail";
import { Diff } from "../../packages/coding-agent/rex-workspace/tui/diff";
import { clean, fit, wrap } from "../../packages/coding-agent/rex-workspace/tui/text";

test("diff and task viewers scroll and never render executable terminal control strings", () => {
	const payload = `\x1b]52;c;AAAA\x07\u202e${"中".repeat(20_000)}\n尾部`;
	expect(clean(payload)).not.toMatch(/[\u001b\u0007\u202e]/u);
	expect(Bun.stringWidth(fit("🧑‍💻中é", 3))).toBeLessThanOrEqual(3);
	expect(wrap("中文é", 2)).toEqual(["中", "文", "é"]);
	let closed = false;
	const view = new Diff(() => { closed = true; });
	view.receive({ title: "Changes", text: payload });
	view.render(40, 6); view.key("end");
	expect(view.render(40, 6).map(row => row.text)).toContain("尾部");
	view.key("q", "q"); expect(closed).toBe(true);
	const task = new Detail(() => {});
	task.receive({ task: { label: "Dev", pid: 42, state: "running", command: "bun run dev", text: "ready" } });
	expect(task.render(36, 10).map(row => row.text).join("\n")).toContain("PID 42 · Running");
	task.receive({ task: { label: "Dev", pid: 42, state: "done", exitCode: 0, text: "done" } });
	expect(task.render(36, 10).map(row => row.text).join("\n")).toContain("PID 42 · Exited 0");
});

test("unified Changes renders true line numbers and can jump to a final short hunk", () => {
	const view = new Diff(() => {});
	view.receive({ title: "Changes", text: [
		"相对 HEAD（暂存 + 未暂存）",
		"diff --git a/src/first.ts b/src/first.ts",
		"index 1234567..abcdef0 100644",
		"--- a/src/first.ts",
		"+++ b/src/first.ts",
		"@@ -10,2 +20,3 @@ setup",
		" context",
		"-before",
		"+after",
		"++++ actual content, not a file header",
		"@@ -99 +100 @@ teardown",
		"-old tail",
		"+new tail",
		"diff --git a/src/second.ts b/src/second.ts",
		"new file mode 100644",
		"--- /dev/null",
		"+++ b/src/second.ts",
		"@@ -0,0 +1 @@",
		"+second file",
	].join("\n") });
	const render = (width: number) => view.render(width, 18).map(row => row.text);
	const first = render(72).join("\n");
	expect(first).toContain(" 10  20  │   context");
	expect(first).toContain(" 11      │ − before");
	expect(first).toContain("     22  │ + +++ actual content");
	expect(first).not.toContain("index 1234567");
	view.key("n", "n");
	const jumped = render(72).join("\n");
	expect(jumped).toContain("teardown");
	expect(jumped).not.toContain("setup");
	view.key("n", "N");
	expect(render(72).join("\n")).toContain("setup");
	view.key("]", "]");
	expect(render(28).join("\n")).toContain("second file");
	const wide = render(110);
	const firstFile = wide.findIndex(line => line.startsWith("  M src/first.ts"));
	expect(firstFile).toBeGreaterThan(0);
	view.mouse("down", 4, firstFile); view.mouse("up", 4, firstFile);
	expect(render(110).join("\n")).toContain("actual content");
	expect(render(110).join("\n")).not.toContain("second file");
});

test("Changes preserves wrapped source and metadata without rendering untracked contents", () => {
	const view = new Diff(() => {});
	view.receive({ text: [
		"HEAD 尚不存在；相对空树（暂存 + 未暂存）",
		'diff --git \"a/src/\\346\\225\\260\\346\\215\\256.txt\" \"b/src/\\346\\225\\260\\346\\215\\256.txt\"',
		"new file mode 100644",
		"--- /dev/null",
		'+++ \"b/src/\\346\\225\\260\\346\\215\\256.txt\"',
		"@@ -0,0 +9 @@",
		`+${"中文".repeat(12)} 마지막`,
		"\\ No newline at end of file",
		"[Diff 超过 512KiB，显示已截断]",
		"",
		"未跟踪文件（计入 Changes 数量；不展开文件正文）:",
		"  notes draft.md",
	].join("\n") });
	const rows = view.render(26, 25).map(row => row.text);
	expect(rows.every(line => Bun.stringWidth(line) <= 26)).toBe(true);
	expect(rows.join("\n")).toContain("src/数据.txt");
	expect(rows.join("\n")).toContain("마지막");
	expect(rows.filter(row => row.includes("↳")).length).toBeGreaterThan(0);
	view.key("]", "]");
	const untracked = view.render(35, 20).map(row => row.text).join("\n");
	expect(untracked).toContain("notes draft.md");
	expect(untracked).toContain("contents not shown");
	expect(untracked).toContain("已截断");
});

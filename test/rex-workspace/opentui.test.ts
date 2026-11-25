import { expect, test } from "bun:test";
import { Detail } from "../../packages/coding-agent/rex-workspace/tui/detail";
import { Diff } from "../../packages/coding-agent/rex-workspace/tui/diff";
import { type Action, Panel } from "../../packages/coding-agent/rex-workspace/tui/panel";
import { clean, fit, wrap } from "../../packages/coding-agent/rex-workspace/tui/text";

function fixture(width = 36, height = 26) {
	const sent: Action[] = [];
	const panel = new Panel(action => { sent.push(action); });
	const snapshot = {
		capabilities: { scriptCuration: true }, notice: "", noticeError: false,
		project: { cwd: "/project", editor: { label: "Cursor", available: true }, git: true,
			changes: { files: 1, staged: 0, added: 3, removed: 0 },
			scripts: [{ id: "dev", label: "Dev", command: "bun run dev", cwd: ".", executionCwd: "/project", state: "" }],
			servers: [{ id: "port-3000", label: "App", port: 3000 }] },
		agents: [{ key: "worker:1", name: "Worker", status: "running" }],
		scriptCuration: { id: "old", phase: "done", error: "" },
	};
	const refresh = () => { panel.receive(structuredClone(snapshot)); };
	const lines = () => panel.render(width, height).map(row => row.text);
	function y(label: string) {
		const row = lines().findIndex(line => line.includes(label));
		if (row < 0) throw new Error(`Missing ${label}: ${lines().join("\n")}`);
		return row;
	}
	function click(label: string) {
		const row = y(label);
		panel.mouse("down", 3, row); panel.mouse("up", 3, row);
	}
	refresh();
	return { panel, sent, snapshot, refresh, lines, y, click };
}

test("routes project actions and generation IDs from the rendered targets", () => {
	const f = fixture();
	for (const label of ["Open in Cursor", "Terminal", "Changes ·", "Worker", ":3000"]) f.click(label);
	expect(f.sent).toEqual([{ type: "open-editor" }, { type: "open-terminal" }, { type: "diff" },
		{ type: "select", key: "worker:1" }, { type: "open-url", id: "port-3000" }]);
	f.snapshot.project.git = false; f.snapshot.project.editor.available = false;
	f.snapshot.agents = []; f.snapshot.project.servers = []; f.refresh();
	expect(f.lines().join("\n")).not.toMatch(/Open in|Changes|Commit|Subagents|Servers/);
});

test("workspace rows prioritize the action label when status cannot fit", () => {
	const f = fixture();
	f.snapshot.agents[0].name = "构建 Worker";
	f.snapshot.agents[0].status = "failed";
	f.refresh();

	const wide = f.panel.render(36, 26).find(row => row.text.includes("Worker"))!;
	expect(wide.detail?.style).toBe("error");
	expect(wide.text.slice(wide.detail!.start)).toBe("failed");
	expect(Bun.stringWidth(wide.text)).toBe(36);

	const narrow = f.panel.render(13, 26).find(row => row.text.includes("Worker"))!;
	expect(narrow.text.trim()).toBe("构建 Worker");
	expect(narrow.detail).toBeUndefined();
});

test("clicks survive status updates but cannot activate a moved or replaced row", () => {
	const f = fixture();
	const y = f.y("Worker");
	f.panel.mouse("down", 3, y);
	f.snapshot.agents[0].status = "waiting";
	f.snapshot.notice = "Updated"; f.refresh();
	f.lines(); f.panel.mouse("up", 3, y);
	expect(f.sent).toEqual([{ type: "select", key: "worker:1" }]);
	f.panel.mouse("down", 3, y);
	f.snapshot.agents[0].key = "worker:2"; f.refresh();
	f.lines(); f.panel.mouse("up", 3, y);
	f.panel.mouse("down", 3, y); f.panel.mouse("drag", 4, y); f.panel.mouse("up", 3, y);
	expect(f.sent).toHaveLength(1);
});

test("pending and stale run confirmation never execute; Running opens details", () => {
	const f = fixture();
	f.click("Run Dev");
	expect(f.lines().join("\n")).toContain("/project");
	expect(f.sent).toHaveLength(0);
	f.snapshot.project.scripts[0].command = "bun run changed"; f.refresh();
	f.panel.key("enter");
	expect(f.sent).toHaveLength(0);
	f.click("Run Dev"); f.panel.key("enter");
	expect(f.sent).toEqual([{ type: "run-script", id: "dev" }]);
	f.snapshot.project.scripts[0].state = "running"; f.refresh();
	expect(f.lines().at(-3)).toContain("Running · 1");
	f.click("Dev");
	expect(f.sent.at(-1)).toEqual({ type: "open-task", id: "dev" });
	f.snapshot.project.scripts[0].state = "done"; f.refresh();
	expect(f.lines().join("\n")).not.toContain("Running ·");
});

test("scrolls to and runs the seventh selected script", () => {
	const f = fixture(36, 14);
	f.snapshot.project.scripts = Array.from({ length: 7 }, (_, i) => ({
		...f.snapshot.project.scripts[0], id: `script-${i + 1}`, label: `Workflow ${i + 1}`,
	}));
	f.refresh();
	expect(f.lines().join("\n")).not.toContain("Run Workflow 7");
	for (let i = 0; i < 25 && !f.lines().join("\n").includes("Run Workflow 7"); i++) {
		f.panel.key("down");
	}
	f.click("Run Workflow 7");
	f.panel.key("enter");
	expect(f.sent).toEqual([{ type: "run-script", id: "script-7" }]);
});

test("commit requires explicit nonempty submission; bracketed paste does not submit", () => {
	const f = fixture();
	f.click("Commit staged"); f.panel.key("enter");
	expect(f.sent).toHaveLength(0);
	f.panel.paste("Update workspace\nsettings");
	expect(f.sent).toHaveLength(0);
	f.panel.key("enter");
	expect(f.sent).toEqual([{ type: "commit", message: "Update workspace settings" }]);
});

test("curation is disabled while pending and can recover from a rejected request", () => {
	const f = fixture();
	f.click("Add script");
	expect(f.lines().join("\n")).not.toContain("Add script");
	f.snapshot.scriptCuration = { id: "new", phase: "running", error: "" }; f.refresh();
	expect(f.lines().join("\n")).toContain("Selecting scripts");
	f.snapshot.scriptCuration = { id: "new", phase: "error", error: "Selection failed" }; f.refresh();
	f.click("Add script");
	f.panel.report("Request refused", true);
	expect(f.lines().join("\n")).toContain("Request refused");
	expect(f.sent).toHaveLength(2);
});

test("folded groups remain keyboard reachable and narrow confirmations scroll", () => {
	const f = fixture(22, 18);
	f.click("Scripts"); expect(f.lines().join("\n")).not.toContain("Run Dev");
	f.panel.key("right"); f.click("Run Dev"); f.panel.key("escape");
	f.snapshot.project.scripts[0].command = "x".repeat(420) + " LAST_ARGUMENT"; f.refresh();
	f.click("Run Dev");
	for (let i = 0; i < 4; i++) { f.panel.key("pagedown"); f.lines(); }
	expect(f.lines().join("")).toContain("LAST_ARGUMENT");
	f.panel.key("escape"); f.panel.key("q", "q");
	expect(f.sent).toEqual([{ type: "hide" }]);
});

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

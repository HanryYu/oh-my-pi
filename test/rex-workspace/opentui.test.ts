import { expect, test } from "bun:test";
import { Detail } from "../../packages/coding-agent/rex-workspace/tui/detail";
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
	const view = new Detail("diff", () => { closed = true; });
	view.receive({ title: "Changes", text: payload });
	view.render(40, 6); view.key("end");
	expect(view.render(40, 6).map(row => row.text)).toContain("尾部");
	view.key("q", "q"); expect(closed).toBe(true);
	const task = new Detail("task", () => {});
	task.receive({ task: { label: "Dev", pid: 42, state: "running", command: "bun run dev", text: "ready" } });
	expect(task.render(36, 10).map(row => row.text).join("\n")).toContain("PID 42 · Running");
	task.receive({ task: { label: "Dev", pid: 42, state: "done", exitCode: 0, text: "done" } });
	expect(task.render(36, 10).map(row => row.text).join("\n")).toContain("PID 42 · Exited 0");
});

import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { LiveState } from "../../src/rex/readonly/live";
import type { SourceSelection } from "../../src/rex/readonly/security";
import { NativeStreamView } from "../../src/rex/readonly/live-renderer";
import { Settings } from "../../src/config/settings";
import { signal } from "@oh-my-pi/pi-tui";
import { renderBlock } from "@oh-my-pi/pi-tui/term/render";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { DisplayFlags, PresenterHost } from "../../src/modes/interactive/transcript";
import { Shell, Transcript, ViewList } from "../../src/ui/shell";
import { toolPresenter } from "../../src/ui/tools/registry";
import "../../src/ui/styles";
import { sameMessageContent as same, sessionMessagePersistenceKey as identity } from "../../src/session/turn-persistence";

const fixtures: string[] = [];
afterEach(() => { for (const directory of fixtures.splice(0)) fs.rmSync(directory, { recursive: true, force: true }); });
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
function message(text: string, timestamp = 1): AssistantMessage {
  return { role: "assistant", timestamp, api: "openai-responses", provider: "test", model: "model", usage, content: [{ type: "text", text }], stopReason: "stop" };
}
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rsv-live-"));
  fixtures.push(root);
  const selected = { key: "Agent:1", id: "Agent", generation: 1, name: "Agent", taskId: "current", sessionFile: "/native/main/Agent.jsonl", liveFile: "live-test.json", status: "running" };
  const selection: SourceSelection = { taskId: "current", sourceSessionFile: "/native/main.jsonl", sessionId: "main", ompExecutable: "/bin/omp", pid: process.pid, closed: false, selected, cwd: root };
  let seq = 0;
  const publish = (body: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
    const row = { v: 1, key: selected.key, taskId: selection.taskId, sourceSessionFile: selection.sourceSessionFile, sessionFile: selected.sessionFile, seq: ++seq, tools: [], ...body, ...extra };
    const temporary = path.join(root, "next.json");
    fs.writeFileSync(temporary, JSON.stringify(row), { mode: 0o600 });
    fs.renameSync(temporary, path.join(root, selected.liveFile));
  };
  return { root, selection, publish, live: new LiveState(root) };
}
test("complete cumulative assistant snapshots exceed both 4000 chars and 1MiB", () => {
  const state = fixture();
  const first = message("partial ```ts\nconst value = 1");
  state.publish({ assistant: { streamId: "stream-1", ended: false, message: first } });
  expect(state.live.poll(state.selection)).toBe(true);
  expect(state.live.activeAssistant?.message).toEqual(first);
  const second = message("x".repeat(1100000) + "TAIL-MARKER");
  state.publish({ assistant: { streamId: "stream-1", ended: false, message: second } });
  state.live.poll(state.selection);
  expect(state.live.activeAssistant?.message).toEqual(second);
  expect(state.live.poll(state.selection)).toBe(false);
});
test("terminal handoff stays visible until exact native persisted message appears", () => {
  const state = fixture();
  const final = message("final answer");
  state.publish({ assistant: { streamId: "stream-1", ended: true, message: final } });
  state.live.poll(state.selection);
  expect(state.live.settling).toEqual([final]);
  state.publish({ assistant: { streamId: "stream-2", ended: false, message: message("new stream", 2) } });
  state.live.poll(state.selection);
  state.live.reconcile([message("different same-timestamp content")], identity, same);
  expect(state.live.settling).toEqual([final]);
  state.live.reconcile([final], identity, same);
  expect(state.live.settling).toEqual([]);
  expect(state.live.activeAssistant?.streamId).toBe("stream-2");
  const revision = state.live.revision;
  state.publish({ assistant: { streamId: "stream-1", ended: true, message: final } });
  state.live.poll(state.selection);
  expect(state.live.revision).toBe(revision);
  expect(state.live.settling).toEqual([]);
});

test.each([false, true])("journal signature elision completes the assistant handoff (ended=%s)", ended => {
  const state = fixture();
  const final = message("final answer");
  final.responseId = "same-response";
  final.content = [
    { type: "thinking", thinking: "plan", summary: true, thinkingSignature: "opaque replay signature" },
    { type: "text", text: "final answer", textSignature: "text identity" },
  ];
  const durable: AssistantMessage = { ...final, content: [
    { type: "thinking", thinking: "plan", summary: true },
    { type: "text", text: "final answer", textSignature: "text identity" },
  ] };
  state.publish({ assistant: { streamId: "signed-stream", ended, message: final } });
  state.live.poll(state.selection);
  state.live.reconcile([durable], identity, same);
  expect(state.live.activeAssistant).toBeUndefined();
  expect(state.live.settling).toEqual([]);
});

test("journal handoff preserves different thinking with the same final text and metadata", () => {
  const state = fixture();
  const final = message("final answer");
  final.content = [
    { type: "thinking", thinking: "live reasoning", thinkingSignature: "opaque replay signature" },
    { type: "text", text: "final answer" },
  ];
  const durable: AssistantMessage = { ...final, content: [
    { type: "thinking", thinking: "different reasoning" },
    { type: "text", text: "final answer" },
  ] };
  state.publish({ assistant: { streamId: "signed-stream", ended: true, message: final } });
  state.live.poll(state.selection);
  state.live.reconcile([durable], identity, same);
  expect(state.live.settling).toEqual([final]);
});

test("full tool partials and completed results hand off by native toolCallId", () => {
  const state = fixture();
  const partial = { content: [{ type: "text" as const, text: "output-".repeat(2000) }], details: { native: { progress: [1, 2, 3] } } };
  const tool = { toolCallId: "call-native", toolName: "bash", args: { command: "example" }, partialResult: partial, ended: false };
  state.publish({ tools: [tool] });
  state.live.poll(state.selection);
  expect(state.live.tools[0].partialResult).toEqual(partial);
  state.publish({ tools: [{ ...tool, result: partial, ended: true }] });
  state.live.poll(state.selection);
  state.publish({ tools: [] });
  state.live.poll(state.selection);
  expect(state.live.tools[0].result).toEqual(partial);
  const durable: AgentMessage = { role: "toolResult", toolCallId: "call-native", toolName: "bash", content: partial.content, isError: false, timestamp: 3 };
  state.live.reconcile([durable], identity, same);
  expect(state.live.tools).toEqual([]);
});
test("in-flight duplicate is suppressed if durable final beats its end snapshot", () => {
  const state = fixture();
  const final = message("complete");
  state.publish({ assistant: { streamId: "stream-1", ended: false, message: final } });
  state.live.poll(state.selection);
  state.live.reconcile([final], identity, same);
  expect(state.live.activeAssistant).toBeUndefined();
});
test("source/task/selected-generation mismatches never expose snapshot content", () => {
  const state = fixture();
  state.publish({ assistant: { streamId: "s", ended: false, message: message("wrong task") } }, { taskId: "previous" });
  expect(() => state.live.poll(state.selection)).toThrow("selected native session");
  state.publish({}, { key: "Agent:0" });
  expect(() => state.live.poll(state.selection)).toThrow("selected native session");
  state.publish({}, { sessionFile: "/elsewhere/secret.jsonl" });
  expect(() => state.live.poll(state.selection)).toThrow("selected native session");
});
test("partial JSON arguments survive unmodified transport metadata", () => {
  const state = fixture();
  const native = message("");
  native.content = [{ type: "toolCall", id: "call", name: "write", arguments: {} }];
  const json = '{"path":"file.ts","content":"' + "x".repeat(20000);
  state.publish({ assistant: { streamId: "s", ended: false, message: native, partialArgs: [{ index: 0, json }] } });
  state.live.poll(state.selection);
  expect(state.live.activeAssistant?.partialArgs).toEqual([{ index: 0, json }]);
});

/** A renderer-only host: no AgentSession, model/auth registry or executable tool. */
function streamView() {
  const shell = new Shell();
  const display: DisplayFlags = {
    toolOutputExpanded: signal(false),
    toolActivity: signal("detailed"),
    hideThinking: signal(false),
    proseOnlyThinking: signal(true),
    expandThinkingBlocks: signal(false),
    showImages: signal(false),
    renderSvg: signal(false),
    renderEmbeds: signal(false),
    figureCell: signal(undefined),
    figureRows: signal(undefined),
    tableCharts: () => false,
    shellVisualization: signal(false),
    mcpMarkdown: signal(false),
    readPreview: signal(true),
  };
  const host: PresenterHost = {
    shell: { transcript: new Transcript(), host: undefined, overlays: shell.overlays, size: shell.size },
    display,
    viewSession: {
      sessionManager: { getCwd: () => "/readonly" },
      hasBuiltInTool: name => toolPresenter(name) !== undefined,
    },
    pendingShellRuns: new ViewList(),
    linkTargets: () => new Map(),
    messages: {
      expanded: display.toolOutputExpanded,
      activityVisible: () => display.toolActivity() !== "hidden",
      advisorCollapsedLines: () => 3,
      renderer: () => undefined,
      onRenderError: (_type, error) => { throw error; },
      imageLinks: () => undefined,
      skillPath: () => undefined,
      actions: () => false,
      hour12: () => undefined,
      promptZones: () => false,
      magicKeywords: () => [],
      onUserAction: () => { throw new Error("Unexpected writable action"); },
    },
  };
  const view = new NativeStreamView(host, Settings.isolated({ "display.smoothStreaming": false }));
  const text = () => view.blocks().flatMap(block => renderBlock(block.node, 100, { theme: currentTheme() }).rows).map(stripVTControlCharacters).join("\n");
  return { view, display, text, dispose: () => { view.reset(); host.shell.transcript.clear(); shell.surface.dispose(); } };
}

test("the native stream presents reply/tool blocks in timeline order and honors disclosure settings", () => {
  const state = streamView();
  try {
    const native = message("before-tool");
    native.content.push(
      { type: "toolCall", id: "call-native", name: "fixture_tool", arguments: { input: "do not execute" } },
      { type: "text", text: "after-tool" },
    );
    const partial = { content: [{ type: "text", text: Array.from({ length: 30 }, (_, index) => `result-row-${index}`).join("\n") }] };
    state.view.update({ streamId: "s", ended: false, message: native, partialArgs: [] }, [
      { toolCallId: "call-native", toolName: "fixture_tool", args: {}, partialResult: partial, ended: false },
    ], new Map());
    const compact = state.text();
    expect(compact.indexOf("before-tool")).toBeLessThan(compact.indexOf("result-row-0"));
    expect(compact.indexOf("result-row-0")).toBeLessThan(compact.indexOf("after-tool"));
    expect(compact).not.toContain("result-row-29");
    state.display.toolOutputExpanded.set(true);
    expect(state.text()).toContain("result-row-29");
    state.display.toolActivity.set("hidden");
    const hidden = state.text();
    expect(hidden).toContain("after-tool");
    expect(hidden).not.toContain("result-row-0");
    state.view.reset();
    expect(state.view.blocks()).toEqual([]);
    expect(state.view.container.length).toBe(0);
  } finally { state.dispose(); }
});

test("the native stream uses read-group content rendering rather than a text-only summary", () => {
  const state = streamView();
  try {
    const native = message("");
    native.content = [{ type: "toolCall", id: "read-native", name: "read", arguments: { path: "/readonly/file.ts" } }];
    state.view.update({ streamId: "s", ended: false, message: native, partialArgs: [] }, [
      { toolCallId: "read-native", toolName: "read", args: { path: "/readonly/file.ts" }, result: { content: [{ type: "text", text: "const visibleReadBody = true;" }] }, ended: true },
    ], new Map());
    expect(state.text()).toContain("visibleReadBody");
    expect(state.text()).toContain("file.ts");
  } finally { state.dispose(); }
});

test("native streamed result replies disappear only when the matching durable reply exists", () => {
  const state = streamView();
  try {
    const tool = { toolCallId: "reply-native", toolName: "fixture_tool", args: {}, partialResult: { content: [], details: { replies: ["live reply body"] } }, ended: false };
    state.view.update(undefined, [tool], new Map());
    expect(state.text()).toContain("live reply body");
    state.view.update(undefined, [tool], new Map([["reply-native", ["different durable reply"]]]));
    expect(state.text()).toContain("live reply body");
    state.view.update(undefined, [tool], new Map([["reply-native", ["live reply body"]]]));
    expect(state.view.blocks()).toEqual([]);
  } finally { state.dispose(); }
});

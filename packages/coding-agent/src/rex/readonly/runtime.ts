/**
 * A data-only host for the local focus/replay pipeline. The ordinary transcript
 * presenters draw the journal and live snapshots; no executing session,
 * historical extension host, account registry or composer is constructed.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { jsx, signal, type KeyEvent } from "@oh-my-pi/pi-tui";
import { activeTerminalDriver } from "@oh-my-pi/pi-tui/driver/session";
import { driverImages } from "@oh-my-pi/pi-tui/term/backend";
import type { PaintEnvironment, PaintImages } from "@oh-my-pi/pi-tui/term/paint";
import { renderBlock } from "@oh-my-pi/pi-tui/term/render";
import { truncate } from "@oh-my-pi/pi-tui/text/width";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { getBlobsDir } from "@oh-my-pi/pi-utils/dirs";
import {
  imageLinksForMessage, replayTranscriptSteps, type TranscriptReplayTarget,
} from "../../modes/utils/ui-helpers";
import {
  TranscriptPresenter, type DisplayFlags, type PresenterHost, type TranscriptPresenterSession,
} from "../../modes/interactive/transcript";
import type { MessageFaceEnv } from "../../modes/interactive/messages";
import { Settings } from "../../config/settings";
import { all as allSettings } from "../../config/registry";
import {
  cfgThemeDark, cfgThemeLight, cfgSymbolPreset, cfgColorBlindMode,
  cfgDisplayToolActivity, cfgTerminalShowImages, cfgDisplayAdvisorCollapsedLines,
  cfgDisplayShellVisualization, cfgTuiRenderSvg, cfgTuiRenderEmbeds,
  cfgMotionResolved,
} from "../../modes/settings";
import { cfgMcpRenderMarkdownResults } from "../../mcp/settings";
import { cfgReadToolResultPreview } from "../../tools/settings";
import { parseSessionContent, resolveBlobRefsInEntries } from "../../session/session-loader";
import { migrateToCurrentVersion } from "../../session/session-migrations";
import { buildSessionContext } from "../../session/session-context";
import { BlobStore, lazyImageDataSync, type BlobPutResult } from "../../session/blob-store";
import type { FileEntry, SessionEntry, SessionHeader } from "../../session/session-entries";
import { sessionMessagePersistenceKey, sameMessageContent } from "../../session/turn-persistence";
import { cfgExpandThinkingBlocks, cfgProseOnlyThinking, cfgHideThinkingBlock } from "../../session/settings";
import { toolResultReplies } from "../../session/transcript/reply-write";
import { ServedModelTracker } from "../../session/transcript/served-model-marker";
import { asyncJobState, isSettledJobFrame, settleWithJobFrame } from "../../session/transcript/tool-execution";
import { Shell, Transcript, ViewList, type TranscriptBlock } from "../../ui/shell";
import { presentFullscreen } from "../../ui/apps/fullscreen";
import { TranscriptBrowser, TranscriptBrowserModel } from "../../ui/transcript/figures/browser";
import { DEFAULT_FIGURE_CELL, type FigureCell } from "../../ui/transcript/figures/svg";
import { toolPresenter } from "../../ui/tools/registry";
import { followTerminal, initTheme } from "../../ui/theme/service";
import { LiveState } from "./live";
import { NativeStreamView } from "./live-renderer";
import { SessionJournal } from "./journal";
import { WorkspaceSource, type SourceSelection } from "./security";

export interface ViewerOptions { root: string; module: string }
interface FileBinding { path: string; dev: number; ino: number; headerId?: string }

/** Image links may refer to existing blobs; displaying never materializes one. */
function existingBlobLink(data: Buffer): BlobPutResult {
  const hash = crypto.createHash("sha256").update(data).digest("hex");
  const file = path.join(getBlobsDir(), hash);
  return { hash, path: file, displayPath: fs.existsSync(file) ? file : "", ref: `blob:sha256:${hash}` };
}

export async function run(options: ViewerOptions): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("Read-only viewer requires a TTY");
  const source = new WorkspaceSource(options.root);
  const initial = source.read();
  // Merge effective display settings without a DB, migration or writable config.
  // The existing renderer's global proxy sees this same in-memory scope.
  const readOnlySettings = await Settings.loadReadOnly({ cwd: initial.cwd });
  const overrides = Object.fromEntries(allSettings().map(setting => [setting.id, setting.get(readOnlySettings)]).filter(([, value]) => value !== undefined));
  const settings = await Settings.init({ inMemory: true, cwd: initial.cwd, overrides });
  initTheme({
    watch: false,
    symbolPreset: cfgSymbolPreset.get(settings),
    colorBlindMode: cfgColorBlindMode.get(settings),
    dark: cfgThemeDark.get(settings),
    light: cfgThemeLight.get(settings),
  });
  const shell = new Shell();
  const blobs = new BlobStore(getBlobsDir());
  const stopped = Promise.withResolvers<void>();
  const revision = signal(0);
  const clock = signal(Date.now());
  const notice = signal("");
  let ending = false;
  let stopPromise: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let stopAppearance: (() => void) | undefined;
  let stopMouse: (() => void) | undefined;
  let images: PaintImages | undefined;
  let epoch = 0;
  let selection = "";
  let active: SourceSelection | undefined;
  let journal: SessionJournal | undefined;
  let entries: FileEntry[] = [];
  let sessionEntries: SessionEntry[] = [];
  let durableMessages: AgentMessage[] = [];
  const durableReplies = new Map<string, readonly string[]>();
  let live = new LiveState(source.root);
  let replayedLiveRevision = -1;
  let chat = new Transcript();
  let displayedChat = chat;
  let painting = false;
  let reading = false;
  const bindings = new Map<string, FileBinding>();
  let rejected = "";
  const display: DisplayFlags = {
    toolOutputExpanded: signal(true),
    toolActivity: signal(cfgDisplayToolActivity.get(settings)),
    hideThinking: signal(cfgHideThinkingBlock.get(settings)),
    proseOnlyThinking: signal(cfgProseOnlyThinking.get(settings)),
    expandThinkingBlocks: signal(cfgExpandThinkingBlocks.get(settings)),
    showImages: signal(cfgTerminalShowImages.get(settings)),
    renderSvg: signal(cfgTuiRenderSvg.get(settings)),
    renderEmbeds: signal(cfgTuiRenderEmbeds.get(settings)),
    figureCell: signal<FigureCell | undefined>(undefined),
    figureRows: signal<number | undefined>(undefined),
    tableCharts: () => false,
    shellVisualization: signal(cfgDisplayShellVisualization.get(settings)),
    mcpMarkdown: signal(cfgMcpRenderMarkdownResults.get(settings)),
    readPreview: signal(cfgReadToolResultPreview.get(settings)),
  };
  const sessionCapabilities = {
    getCwd: () => active?.cwd ?? initial.cwd,
    getSessionId: () => entries.find((entry): entry is SessionHeader => entry.type === "session")?.id ?? "",
    getEntries: () => sessionEntries,
    getArtifactsDir: () => journal?.file.slice(0, -6) ?? "",
    putBlobSync: existingBlobLink,
    putBlob: async (data: Buffer) => existingBlobLink(data),
    getConversationTip: () => undefined,
  };
  const viewCapabilities = {
    sessionManager: sessionCapabilities,
    get isStreaming() { return live.active; },
    activeToolExecutionUpdates: () => live.tools.filter(tool => tool.partialResult !== undefined).map(tool => ({ type: "tool_execution_update" as const, toolCallId: tool.toolCallId, toolName: tool.toolName, args: tool.args, partialResult: tool.partialResult! })),
    getToolByName: (_name: string) => undefined,
    hasBuiltInTool: (name: string) => toolPresenter(name) !== undefined,
    retryAttempt: 0,
  } satisfies TranscriptPresenterSession & TranscriptReplayTarget["viewSession"];
  const messages: MessageFaceEnv = {
    expanded: display.toolOutputExpanded,
    activityVisible: () => display.toolActivity() !== "hidden",
    advisorCollapsedLines: () => cfgDisplayAdvisorCollapsedLines.get(settings),
    // A historical extension or skill is not loaded merely to display a journal.
    renderer: () => undefined,
    onRenderError: (_type, error) => { throw error; },
    imageLinks: (_message, attached) => imageLinksForMessage(attached, sessionCapabilities),
    skillPath: () => undefined,
    actions: () => false,
    hour12: shell.hour12,
    promptZones: () => false,
    magicKeywords: () => [],
    onUserAction: () => { throw new Error("Read-only transcript actions cannot modify a session"); },
  };
  const pendingShellRuns = new ViewList();
  const linkTargets: ReadonlyMap<string, string> = new Map();
  const presenterHost = (transcript: Transcript): PresenterHost => ({
    shell: { transcript, host: undefined, overlays: shell.overlays, size: shell.size },
    viewSession: viewCapabilities,
    display,
    pendingShellRuns,
    linkTargets: () => linkTargets,
    messages,
  });
  const streaming = new NativeStreamView(presenterHost(chat), settings);
  let durablePresenter: TranscriptPresenter;
  function replayTarget(transcript: Transcript): TranscriptReplayTarget {
    durablePresenter = new TranscriptPresenter(presenterHost(transcript));
    const presenter = durablePresenter;
    return {
      shell: { transcript, native: shell.native },
      viewSession: viewCapabilities,
      settings,
      pendingTools: new Map(),
      transcriptBlocks: new WeakMap(),
      lastAssistantUsage: undefined,
      servedModelTracker: new ServedModelTracker(),
      get toolActivity() { return display.toolActivity(); },
      present: (factory, options) => {
        const block = options?.before
          ? transcript.insertBefore(options.before, factory, options)
          : transcript.append(factory, options);
        if (!options?.live) transcript.settle(block);
        return block;
      },
      presentAssistant: (message, options) => presenter.presentAssistant(message, options),
      presentMessage: (message, options) => presenter.presentMessage(message, options),
      presentToolCall: (spec, options) => presenter.presentToolCall(spec, options),
      presentReadGroup: options => presenter.presentReadGroup(options),
      presentExecRun: (run, options) => presenter.presentExecRun(run, options),
    };
  }
  let context = replayTarget(chat);
  const motion = cfgMotionResolved.get(settings);
  const environment: PaintEnvironment = {
    theme: currentTheme,
    clock: () => clock(),
    focus: () => null,
    reduceMotion: () => !motion.effects,
    spinnerInterval: () => motion.spinnerInterval,
    hyperlinks: () => shell.host?.driver.capabilities.hyperlinks ?? false,
    get images() { return display.showImages() ? images : undefined; },
  };
  function renderTranscript(transcript: Transcript, blocks: readonly TranscriptBlock[], width: number): string[] {
    const rows: string[] = [];
    let previous: TranscriptBlock | undefined;
    for (const block of blocks) {
      const painted = renderBlock(block.node, width, { env: environment }).rows;
      if (painted.length === 0) continue;
      if (previous) for (let gap = transcript.separator(previous.node, block.node); gap > 0; gap--) rows.push("");
      for (const row of painted) rows.push(row);
      previous = block;
    }
    return rows;
  }
  const browser = new TranscriptBrowserModel({
    height: () => shell.size().rows,
    minimumBodyRows: 0,
    followBottom: true,
    frame: ({ contentWidth, chromeWidth }) => {
      revision();
      const history = renderTranscript(displayedChat, displayedChat.blocks(), contentWidth);
      const tail = renderTranscript(streaming.container, streaming.blocks(), contentWidth);
      return {
        header: [truncate(active?.selected?.name ?? "Subagent", chromeWidth)],
        body: { lines: notice() ? [currentTheme().fg("warning", truncate(notice(), contentWidth))] : [...history, ...(history.length && tail.length ? [""] : []), ...tail] },
        footer: [currentTheme().fg("dim", chromeWidth >= 24 ? "↑↓  o expand  q close" : "↑↓  o  q")],
      };
    },
  });
  const invalidate = (): void => { revision.set(revision.peek() + 1); };

  function disposeChat(): void {
    for (const tool of context.pendingTools.values()) tool.seal();
    context.pendingTools.clear();
    chat.clear();
  }
  function clearSelection(): void {
    ++epoch;
    journal?.close();
    journal = undefined;
    entries = [];
    sessionEntries = [];
    durableMessages = [];
    durableReplies.clear();
    live = new LiveState(source.root);
    replayedLiveRevision = -1;
    streaming.reset();
    active = undefined;
    if (!painting) { disposeChat(); displayedChat = chat; }
    invalidate();
  }
  function assertSelection(generation: number): void {
    if (generation !== epoch || ending) throw new Error("Selection changed");
    const latest = source.read();
    if (latest.closed || `${latest.taskId}\0${latest.selected?.key ?? ""}` !== selection || latest.selected?.sessionFile !== journal?.file) throw new Error("Selection changed");
  }
  function syncLive(): void {
    // Retained browser blocks can still receive a background job's latest frame,
    // even after its initial result removed it from the live chat's pending map.
    const calls = new Map(context.pendingTools);
    for (const block of chat.blocks()) {
      const entry = durablePresenter.transcriptEntry(block);
      if (entry?.kind === "tool" && entry.tool.call) calls.set(entry.tool.call.id, entry.tool);
    }
    for (const tool of live.tools) {
      const component = calls.get(tool.toolCallId);
      if (!component) continue;
      if (tool.args !== undefined) component.updateArgs(tool.args, tool.toolCallId);
      component.setArgsComplete(tool.toolCallId);
      component.setExecutionStarted(tool.toolCallId);
      const frame = tool.ended ? tool.result : tool.partialResult;
      if (!frame) continue;
      const durable = durableMessages.findLast(message => message.role === "toolResult" && message.toolCallId === tool.toolCallId);
      const background = durable?.role === "toolResult" && asyncJobState(durable.details) === "running";
      if (background && isSettledJobFrame(frame.details)) {
        settleWithJobFrame(component, frame, tool.toolCallId);
        context.pendingTools.delete(tool.toolCallId);
      } else {
        component.updateResult({ ...frame, isError: tool.isError === true || frame.isError }, !tool.ended, tool.toolCallId);
        if (tool.ended && asyncJobState(frame.details) === "running") component.parkAsBackground();
        else if (tool.ended) context.pendingTools.delete(tool.toolCallId);
      }
    }
    streaming.update(live.activeAssistant, live.tools, durableReplies);
    invalidate();
  }
  async function paint(): Promise<void> {
    if (painting || ending) return;
    const generation = epoch;
    painting = true;
    const previous = displayedChat;
    chat = new Transcript();
    context = replayTarget(chat);
    try {
      const inFlightToolCallIds = new Set<string>();
      for (const entry of sessionEntries) {
        if (entry.type !== "message") continue;
        if (entry.message.role === "user") inFlightToolCallIds.clear();
        if (entry.message.role === "assistant") for (const part of entry.message.content) if (part.type === "toolCall") inFlightToolCallIds.add(part.id);
        if (entry.message.role === "toolResult") inFlightToolCallIds.delete(entry.message.toolCallId);
      }
      for (const tool of live.tools) inFlightToolCallIds.add(tool.toolCallId);
      const transcript = buildSessionContext(sessionEntries, undefined, undefined, {
        transcript: true,
        collapseCompactedHistory: false,
        inFlightToolCallIds: live.active || active?.selected?.status === "running" ? inFlightToolCallIds : undefined,
        resolveFrameData: data => lazyImageDataSync(blobs, data),
      });
      transcript.messages.push(...live.settling);
      // The same production replay algorithm as interactive mode, yielded in
      // bounded chunks. Replica mode never looks up an idle recap in history.db.
      const steps = replayTranscriptSteps(context, transcript, {}, true);
      let count = 0;
      let started = performance.now();
      while (!steps.next().done) {
        if (++count < 32 && performance.now() - started < 8) continue;
        assertSelection(generation);
        await Bun.sleep(0);
        count = 0;
        started = performance.now();
      }
      assertSelection(generation);
      displayedChat = chat;
      replayedLiveRevision = live.revision;
      syncLive();
      notice.set("");
      invalidate();
    } finally {
      previous.clear();
      painting = false;
    }
  }
  async function refresh(): Promise<void> {
    if (ending || reading || painting) return;
    reading = true;
    try {
      const next = source.read();
      if (next.closed) { await finish(); return; }
      const token = `${next.taskId}\0${next.selected?.key ?? ""}`;
      if (token !== selection) {
        clearSelection();
        selection = token;
        rejected = "";
        browser.scrollToBottom();
      }
      active = next;
      if (!next.selected) { notice.set("Select a subagent"); return; }
      if (!next.selected.sessionFile) { notice.set("Waiting for the native session file"); return; }
      if (rejected === token) return;
      if (!journal) {
        const file = next.selected.sessionFile;
        const info = fs.lstatSync(file);
        const known = bindings.get(token);
        if (known && (known.path !== file || known.dev !== info.dev || known.ino !== info.ino)) { rejected = token; throw new Error("Selected transcript was replaced"); }
        journal = new SessionJournal(file);
        if (!known) bindings.set(token, { path: file, dev: info.dev, ino: info.ino });
      } else if (journal.file !== next.selected.sessionFile) {
        rejected = token;
        throw new Error("Selected transcript path changed");
      }
      const generation = epoch;
      const beforeRevision = live.revision;
      const liveChanged = live.poll(next);
      const update = await journal.poll(() => {
        assertSelection(generation);
        return false;
      });
      if (generation !== epoch || ending) return;
      if (update) {
        const parsed = parseSessionContent(update.text);
        if (update.reset) { entries = []; durableMessages = []; durableReplies.clear(); }
        for (const entry of parsed.entries) {
          entries.push(entry);
          if (entry.type === "message") durableMessages.push(entry.message);
          if (entry.type === "message" && entry.message.role === "toolResult") durableReplies.set(entry.message.toolCallId, toolResultReplies(entry.message.details));
        }
        const header = entries.find((entry): entry is SessionHeader => entry.type === "session");
        const binding = bindings.get(token)!;
        if (header && binding.headerId && header.id !== binding.headerId) { rejected = token; throw new Error("Transcript session identity changed"); }
        if (header) binding.headerId = header.id;
        migrateToCurrentVersion(entries);
        sessionEntries = entries.filter((entry): entry is SessionEntry => entry.type !== "session");
        await resolveBlobRefsInEntries(parsed.entries, blobs);
        if (parsed.malformedRecords) throw new Error("Native transcript contains malformed records");
      }
      assertSelection(generation);
      if (update || live.revision !== beforeRevision) live.reconcile(durableMessages, sessionMessagePersistenceKey, sameMessageContent);
      if (update?.text || update?.reset || replayedLiveRevision !== live.revision) {
        await paint();
      } else if (liveChanged) {
        notice.set("");
        syncLive();
      }
    } catch (error: unknown) {
      if (ending) return;
      const message = error instanceof Error ? error.message : String(error);
      if (message === "Selection changed") { clearSelection(); notice.set(""); return; }
      // Never keep an old agent's content after its source authority fails.
      clearSelection();
      notice.set(message);
    } finally {
      reading = false;
      if (!ending) invalidate();
    }
  }
  function finish(): Promise<void> {
    if (stopPromise) return stopPromise;
    ending = true;
    ++epoch;
    journal?.close();
    clearInterval(timer);
    stopPromise = shell.stop().finally(() => stopped.resolve());
    return stopPromise;
  }
  async function closeDetail(): Promise<void> {
    await finish();
    // Only this immutable runtime's trusted worker runs; --module selects its
    // IPC namespace, never executable code.
    const worker = path.resolve(import.meta.dir, "../../../rex-workspace/worker.py");
    const child = Bun.spawn(["/usr/bin/python3", worker, "request", "--root", source.root, "--module", options.module, "--view", "detail"], { stdin: "pipe", stdout: "ignore", stderr: "pipe", env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1", OMP_CONFIG_SYNC: "0" } });
    child.stdin.write(JSON.stringify({ type: "close-detail" }));
    child.stdin.end();
    const error = await new Response(child.stderr).text();
    if (await child.exited !== 0) process.stderr.write(error || "Could not close the detail pane\n");
  }
  const reportCloseError = (error: unknown): void => { process.stderr.write(`${String(error)}\n`); };
  function onKey(key: KeyEvent): boolean {
    if (key.kind === "release") return false;
    if (key.id === "q" || key.id === "escape" || key.id === "ctrl+c") {
      if (!ending) void closeDetail().catch(reportCloseError);
      return true;
    }
    if (key.id === "o" || key.id === "ctrl+o") {
      display.toolOutputExpanded.set(!display.toolOutputExpanded.peek());
      return true;
    }
    if (key.text === "G" || key.id === "end") browser.scrollToBottom();
    else if (key.id === "g" || key.id === "home") browser.scrollToTop();
    else if (key.id === "j") browser.scroll(1);
    else if (key.id === "k") browser.scroll(-1);
    else return browser.handleKey(key);
    return true;
  }
  const onSignal = (): void => { void finish().catch(reportCloseError); };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  process.once("SIGHUP", onSignal);
  process.stdin.once("end", onSignal);
  try {
    // This browser is the terminal-row fullscreen view; Tern-native chat pages
    // are not a capability required from Rex.
    await shell.start({ theme: currentTheme, title: "Subagent", native: false, role: "omp.session" });
    const terminal = activeTerminalDriver();
    if (terminal) {
      stopAppearance = followTerminal(terminal);
      images = driverImages(terminal.images, () => terminal.capabilities);
      const updateCell = (): void => {
        const caps = terminal.capabilities;
        display.figureCell.set(caps.images ? (caps.cell ?? DEFAULT_FIGURE_CELL) : undefined);
      };
      updateCell();
      const unwatch = terminal.onCapabilities(updateCell);
      const unfollow = stopAppearance;
      stopAppearance = () => { unwatch(); unfollow(); };
    }
    stopMouse = shell.interceptInput(event => {
      if (event.type !== "mouse" || event.mouse.action !== "press") return false;
      if (event.mouse.button === "wheel-up") browser.scroll(-3);
      else if (event.mouse.button === "wheel-down") browser.scroll(3);
      else return false;
      return true;
    });
    const showing = presentFullscreen(shell, () => ({
      view: () => jsx("col", { onKey, children: jsx(TranscriptBrowser, { model: browser }) }),
      mouse: "click",
      done: stopped.promise,
    }));
    timer = setInterval(() => { clock.set(Date.now()); void refresh(); }, 50);
    await refresh();
    await showing;
  } finally {
    await finish();
    streaming.reset();
    while (reading || painting) await Bun.sleep(1);
    disposeChat();
    pendingShellRuns.clear();
    stopMouse?.();
    stopAppearance?.();
    shell.surface.dispose();
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    process.off("SIGHUP", onSignal);
    process.stdin.off("end", onSignal);
  }
}

import { getStreamingPartialJson, setStreamingPartialJson } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { signal } from "@oh-my-pi/pi-tui";
import type { Settings } from "../../config/settings";
import type { AssistantView, PendingTool } from "../../modes/types";
import { TranscriptPresenter, type PresenterHost } from "../../modes/interactive/transcript";
import { decodeStreamedToolArgs, streamingStringKeysForTool } from "../../modes/controllers/tool-args-reveal";
import { StreamingRevealController } from "../../modes/controllers/streaming-reveal";
import { cfgDisplaySmoothStreaming } from "../../modes/settings";
import { readArgsCollapseIntoGroup } from "../../session/transcript/read-tool-group";
import { assistantHasVisibleContent, splitAssistantMessageToolTimeline } from "../../session/transcript/transcript-render-helpers";
import { isReplyWrite, replyDisplayMessage, toolResultReplies } from "../../session/transcript/reply-write";
import { Transcript, type TranscriptBlock } from "../../ui/shell";
import type { LiveAssistant, LiveTool } from "./live";

/** Production transcript presenters, with data-only capabilities: no agent,
 * event controller, extension host, composer, speech or tool execution. */
export class NativeStreamView {
  readonly container = new Transcript();
  readonly #presenter: TranscriptPresenter;
  readonly #reveal: StreamingRevealController;
  readonly #ordered = signal<readonly TranscriptBlock[]>([]);
  #streamId = "";
  #leading: AssistantView | undefined;
  #cards = new Map<number, { id: string; kind: string; component: PendingTool }>();
  #segments = new Map<number, AssistantView>();
  #replies = new Map<string, AssistantView>();

  constructor(readonly context: PresenterHost, settings: Settings) {
    this.#presenter = new TranscriptPresenter({
      ...context,
      shell: { ...context.shell, transcript: this.container, host: undefined },
    });
    this.#reveal = new StreamingRevealController({
      getSmoothStreaming: () => cfgDisplaySmoothStreaming.get(settings),
      getHideThinkingBlock: () => context.display.hideThinking(),
      getProseOnlyThinking: () => context.display.proseOnlyThinking(),
    });
  }

  /** Presentation order may differ from creation order as streamed prose arrives. */
  readonly blocks = (): readonly TranscriptBlock[] => this.#ordered();

  update(current: LiveAssistant | undefined, tools: readonly LiveTool[], durableReplies: ReadonlyMap<string, readonly string[]>): void {
    if (!current) {
      if (this.#streamId) this.reset();
      const ordered: TranscriptBlock[] = [];
      this.#appendReplies(tools, ordered, durableReplies);
      this.#mount(ordered);
      return;
    }
    const fresh = current.streamId !== this.#streamId;
    if (fresh) { this.reset(); this.#streamId = current.streamId; }
    // JSON cannot carry Symbols: restore metadata only on this private snapshot.
    for (const part of current.partialArgs) {
      const block = current.message.content[part.index];
      if (!block || block.type !== "toolCall") throw new Error("Streaming argument index is not a tool call");
      setStreamingPartialJson(block, part.json);
    }
    const timeline = splitAssistantMessageToolTimeline(current.message);
    if (!this.#leading) this.#leading = this.#presenter.presentAssistant();
    if (fresh) this.#reveal.begin(this.#leading, timeline.beforeTools, timeline.hasToolCalls);
    else this.#reveal.setTarget(timeline.beforeTools, timeline.hasToolCalls);
    this.#leading.finalized.set(timeline.hasToolCalls);
    const ordered: TranscriptBlock[] = [this.#leading.block];
    const present = new Set<number>();
    for (let index = 0; index < current.message.content.length; index++) {
      const call = current.message.content[index];
      if (!call || call.type !== "toolCall") continue;
      present.add(index);
      const nativeTool = this.context.viewSession.getToolByName(call.name);
      const name = nativeTool?.name ?? call.name;
      const partial = getStreamingPartialJson(call);
      const args = partial ? decodeStreamedToolArgs(partial, { rawInput: call.customWireName !== undefined, fullArgs: call.arguments, streamingStringKeys: streamingStringKeysForTool(name, call.customWireName !== undefined) }) : call.arguments;
      const reply = this.context.viewSession.hasBuiltInTool(name) && isReplyWrite(name, args) === true;
      const read = name === "read" && readArgsCollapseIntoGroup(args);
      const kind = reply ? "reply" : read ? "read" : "tool";
      let card = this.#cards.get(index);
      if (card && (card.id !== call.id || card.kind !== kind)) {
        card.component.seal();
        this.container.remove(card.component.block);
        this.#cards.delete(index);
        card = undefined;
      }
      if (!card) {
        const component = read ? this.#presenter.presentReadGroup() : this.#presenter.presentToolCall({
          name, args, tool: nativeTool, id: call.id, cwd: this.context.viewSession.sessionManager.getCwd(),
        });
        card = { id: call.id, kind, component };
        this.#cards.set(index, card);
      }
      card.component.updateArgs(args, call.id);
      const execution = tools.find(tool => tool.toolCallId === call.id);
      if (execution) {
        card.component.setArgsComplete(call.id);
        card.component.setExecutionStarted(call.id);
        const result = execution.ended ? execution.result : execution.partialResult;
        if (result) card.component.updateResult({ ...result, isError: execution.isError === true || result.isError }, !execution.ended, call.id);
      }
      ordered.push(card.component.block);
      const prose = timeline.afterToolCalls.get(call.id);
      if (prose && assistantHasVisibleContent(prose)) {
        let segment = this.#segments.get(index);
        if (!segment) {
          segment = this.#presenter.presentAssistant(undefined, { contentOffset: timeline.contentOffsets.get(call.id) });
          this.#segments.set(index, segment);
        }
        segment.transient.set(true);
        segment.message.set(prose);
        ordered.push(segment.block);
      } else {
        const segment = this.#segments.get(index);
        if (segment) this.container.remove(segment.block);
        this.#segments.delete(index);
      }
    }
    for (const [index, card] of this.#cards) if (!present.has(index)) {
      card.component.seal();
      this.container.remove(card.component.block);
      this.#cards.delete(index);
    }
    for (const [index, segment] of this.#segments) if (!present.has(index)) {
      this.container.remove(segment.block);
      this.#segments.delete(index);
    }
    this.#appendReplies(tools, ordered, durableReplies);
    this.#mount(ordered);
  }

  #appendReplies(tools: readonly LiveTool[], ordered: TranscriptBlock[], durableReplies: ReadonlyMap<string, readonly string[]>): void {
    const present = new Set<string>();
    for (const tool of tools) {
      const frame = tool.ended ? tool.result : tool.partialResult;
      if (!frame) continue;
      const replies = toolResultReplies(frame.details);
      for (let index = 0; index < replies.length; index++) {
        const text = replies[index]!;
        if (durableReplies.get(tool.toolCallId)?.[index] === text) continue;
        const key = `${tool.toolCallId}:${index}`;
        present.add(key);
        let view = this.#replies.get(key);
        if (!view) { view = this.#presenter.presentAssistant(); this.#replies.set(key, view); }
        view.message.set(replyDisplayMessage(text));
        view.transient.set(!tool.ended);
        view.finalized.set(tool.ended);
        ordered.push(view.block);
      }
    }
    for (const [key, view] of this.#replies) if (!present.has(key)) {
      this.container.remove(view.block);
      this.#replies.delete(key);
    }
  }

  #mount(ordered: TranscriptBlock[]): void {
    this.container.retain(new Set(ordered));
    const previous = this.#ordered.peek();
    if (ordered.length !== previous.length || ordered.some((block, index) => block !== previous[index])) this.#ordered.set(ordered);
  }

  reset(): void {
    this.#reveal.stop();
    for (const card of this.#cards.values()) card.component.seal();
    this.#ordered.set([]);
    this.container.clear();
    this.#cards.clear();
    this.#segments.clear();
    this.#replies.clear();
    this.#leading = undefined;
    this.#streamId = "";
  }
}

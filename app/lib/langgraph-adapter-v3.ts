import { UIMessageChunk } from "ai";
import { StreamCallbacks } from "./stream-callbacks";

export type LangGraphStreamChunk = string | Uint8Array | LangGraphEvent;

type LangGraphEvent = {
  event: string;
  data?: unknown;
};

type LangGraphMessage = {
  id?: string;
  type?: string;
  content?: unknown;
  status?: string;
  name?: string;
  tool_call_id?: string;
  tool_call_chunks?: LangGraphToolCallChunk[];
  tool_calls?: LangGraphToolCallDescriptor[];
  additional_kwargs?: {
    tool_calls?: LangGraphToolCallDescriptor[];
    [key: string]: unknown;
  };
};

type LangGraphToolCallChunk = {
  id?: string;
  name?: string;
  args?: string;
  index?: number;
};

type LangGraphToolCallDescriptor = {
  id?: string;
  index?: number;
  name?: string;
  args?: unknown;
  function?: {
    name?: string;
    arguments?: string;
  };
};

type LangGraphAdapterOptions = {
  sendStart?: boolean;
  sendFinish?: boolean;
  /**
   * Placeholder flag to enable reasoning emission when LangGraph exposes
   * dedicated reasoning events.
   */
  sendReasoning?: boolean;
};

/**
 * Converts LangGraph event streams into AI SDK UI Message Streams.
 *
 * Supported inputs:
 * - Parsed LangGraph events (`{ event, data }`)
 * - Raw string chunks (e.g. the output of `Response.body.getReader()`)
 * - Raw `Uint8Array` chunks (SSE/text encoder payloads)
 */
export function toLangGraphUIMessageStream(
  stream: ReadableStream<LangGraphStreamChunk>,
  callbacks?: StreamCallbacks,
  options?: LangGraphAdapterOptions
): ReadableStream<UIMessageChunk> {
  const { sendStart = false, sendFinish = false } = options ?? {};
  const state = new LangGraphStreamState();

  return stream
    .pipeThrough(createLangGraphEventNormalizer())
    .pipeThrough(
      new TransformStream<LangGraphEvent, UIMessageChunk>({
        start(controller) {
          if (sendStart) {
            controller.enqueue({ type: "start" });
          }
        },
        transform(event, controller) {
          if (event.event !== "messages") {
            return;
          }

          if (!Array.isArray(event.data)) {
            return;
          }

          for (const rawMessage of event.data as LangGraphMessage[]) {
            processLangGraphMessage(rawMessage, state, controller);
          }
        },
        flush(controller) {
          state.closeOpenTextBlock(controller);

          if (sendFinish) {
            controller.enqueue({
              type: "finish",
              finishReason: "stop",
            });
          }
        },
      })
    )
    .pipeThrough(createLangGraphCallbackTransformer(callbacks));
}

function processLangGraphMessage(
  message: LangGraphMessage,
  state: LangGraphStreamState,
  controller: TransformStreamDefaultController<UIMessageChunk>
) {
  const messageType = message.type ?? "ai";

  if (messageType === "ai" || messageType === "assistant") {
    handleToolCallChunks(message.tool_call_chunks, state, controller);
    handleToolCallDescriptors(message, state, controller);
    emitTextContent(message.content, state, controller);
    return;
  }

  if (messageType === "tool" || messageType === "tool_result") {
    emitToolResult(message, controller);
    return;
  }

  // Other message types (reasoning, files, etc.) can be added in the future.
}

function handleToolCallChunks(
  chunks: LangGraphToolCallChunk[] | undefined,
  state: LangGraphStreamState,
  controller: TransformStreamDefaultController<UIMessageChunk>
) {
  if (!Array.isArray(chunks) || chunks.length === 0) {
    return;
  }

  for (const chunk of chunks) {
    const toolState = state.getOrCreateToolCallState({
      id: chunk.id,
      index: chunk.index,
      name: chunk.name,
      streaming: true,
    });

    if (!toolState.started) {
      controller.enqueue({
        type: "tool-input-start",
        toolCallId: toolState.toolCallId,
        toolName: toolState.toolName ?? "tool",
      });
      toolState.started = true;
    }

    if (chunk.args) {
      controller.enqueue({
        type: "tool-input-delta",
        toolCallId: toolState.toolCallId,
        inputTextDelta: chunk.args,
      });
      toolState.argumentsBuffer += chunk.args;
    }

    tryEmitToolInputFromBuffer(controller, state, toolState);
  }
}

function handleToolCallDescriptors(
  message: LangGraphMessage,
  state: LangGraphStreamState,
  controller: TransformStreamDefaultController<UIMessageChunk>
) {
  const descriptors: LangGraphToolCallDescriptor[] = [
    ...(message.tool_calls ?? []),
    ...((message.additional_kwargs?.tool_calls as
      | LangGraphToolCallDescriptor[]
      | undefined) ?? []),
  ];

  if (descriptors.length === 0) {
    return;
  }

  for (const descriptor of descriptors) {
    const toolState = state.getOrCreateToolCallState({
      id: descriptor.id,
      index: descriptor.index,
      name: descriptor.name ?? descriptor.function?.name,
      streaming: toolStateIsStreaming(state, descriptor),
    });

    if (!toolState.started) {
      controller.enqueue({
        type: "tool-input-start",
        toolCallId: toolState.toolCallId,
        toolName:
          toolState.toolName ??
          descriptor.name ??
          descriptor.function?.name ??
          "tool",
      });
      toolState.started = true;
    }

    if (toolState.streaming) {
      continue;
    }

    const resolvedInput =
      descriptor.args ?? safeJSONParse(descriptor.function?.arguments ?? "");

    if (resolvedInput === undefined || toolState.inputEmitted) {
      continue;
    }

    controller.enqueue({
      type: "tool-input-available",
      toolCallId: toolState.toolCallId,
      toolName:
        toolState.toolName ??
        descriptor.name ??
        descriptor.function?.name ??
        "tool",
      input: resolvedInput,
    });
    state.finishToolCall(toolState.toolCallId);
  }
}

function toolStateIsStreaming(
  state: LangGraphStreamState,
  descriptor: LangGraphToolCallDescriptor
) {
  if (descriptor.id) {
    return state.isStreamingToolCall(descriptor.id);
  }

  if (descriptor.index !== undefined) {
    const toolState = state.getToolCallStateByIndex(descriptor.index);
    return toolState?.streaming ?? false;
  }

  return false;
}

function emitTextContent(
  content: unknown,
  state: LangGraphStreamState,
  controller: TransformStreamDefaultController<UIMessageChunk>
) {
  if (content == null) {
    return;
  }

  if (typeof content === "string" && content.length > 0) {
    state.pushTextDelta(content, controller);
    return;
  }

  if (Array.isArray(content)) {
    for (const item of content) {
      if (typeof item === "string" && item.length > 0) {
        state.pushTextDelta(item, controller);
      } else if (item && typeof item === "object" && "text" in item) {
        const text = (item as { text?: string }).text;
        if (typeof text === "string" && text.length > 0) {
          state.pushTextDelta(text, controller);
        }
      }
    }
  }
}

function emitToolResult(
  message: LangGraphMessage,
  controller: TransformStreamDefaultController<UIMessageChunk>
) {
  const toolCallId = message.tool_call_id ?? message.id;
  if (!toolCallId) {
    return;
  }

  controller.enqueue({
    type: "tool-output-available",
    toolCallId,
    output: parseMaybeJson(message.content),
  });
}

class LangGraphStreamState {
  private textIdCounter = 0;
  private activeTextId: string | null = null;

  private toolCallCounter = 0;
  private toolCallStates = new Map<string, LangGraphToolCallState>();
  private toolCallIndexLookup = new Map<number, string>();

  pushTextDelta(
    delta: string,
    controller: TransformStreamDefaultController<UIMessageChunk>
  ) {
    if (!delta) return;

    const textId = this.ensureTextBlock(controller);
    controller.enqueue({
      type: "text-delta",
      id: textId,
      delta,
    });
  }

  closeOpenTextBlock(
    controller: TransformStreamDefaultController<UIMessageChunk>
  ) {
    if (!this.activeTextId) {
      return;
    }

    controller.enqueue({
      type: "text-end",
      id: this.activeTextId,
    });
    this.activeTextId = null;
  }

  getOrCreateToolCallState(params: {
    id?: string;
    index?: number;
    name?: string;
    streaming?: boolean;
  }): LangGraphToolCallState {
    if (
      params.id &&
      params.index !== undefined &&
      this.toolCallIndexLookup.has(params.index)
    ) {
      const existingId = this.toolCallIndexLookup.get(params.index)!;
      if (existingId !== params.id) {
        this.renameToolCall(existingId, params.id);
      }
    }

    const resolvedId =
      params.id ??
      (params.index !== undefined
        ? this.toolCallIndexLookup.get(params.index)
        : undefined) ??
      `tool-call-${++this.toolCallCounter}`;

    let state = this.toolCallStates.get(resolvedId);

    if (!state) {
      state = {
        toolCallId: resolvedId,
        index: params.index,
        toolName: params.name,
        streaming: Boolean(params.streaming),
        started: false,
        argumentsBuffer: "",
        inputEmitted: false,
      };
      this.toolCallStates.set(resolvedId, state);
    } else {
      if (params.name && !state.toolName) {
        state.toolName = params.name;
      }
      if (params.index !== undefined) {
        state.index = params.index;
      }
      if (params.streaming) {
        state.streaming = true;
      }
    }

    if (params.index !== undefined) {
      this.toolCallIndexLookup.set(params.index, resolvedId);
    }

    return state;
  }

  finishToolCall(toolCallId: string) {
    const state = this.toolCallStates.get(toolCallId);
    if (!state) {
      return;
    }

    state.inputEmitted = true;

    if (state.index !== undefined) {
      this.toolCallIndexLookup.delete(state.index);
    }

    this.toolCallStates.delete(toolCallId);
  }

  isStreamingToolCall(toolCallId: string): boolean {
    return Boolean(this.toolCallStates.get(toolCallId)?.streaming);
  }

  getToolCallStateByIndex(index: number) {
    const toolCallId = this.toolCallIndexLookup.get(index);
    if (!toolCallId) {
      return undefined;
    }
    return this.toolCallStates.get(toolCallId);
  }

  private renameToolCall(oldId: string, newId: string) {
    if (oldId === newId) {
      return;
    }

    const existing = this.toolCallStates.get(oldId);
    if (!existing) {
      return;
    }

    this.toolCallStates.delete(oldId);
    existing.toolCallId = newId;
    this.toolCallStates.set(newId, existing);

    if (existing.index !== undefined) {
      this.toolCallIndexLookup.set(existing.index, newId);
    }
  }

  private ensureTextBlock(
    controller: TransformStreamDefaultController<UIMessageChunk>
  ) {
    if (!this.activeTextId) {
      this.textIdCounter += 1;
      this.activeTextId = `text-${this.textIdCounter}`;
      controller.enqueue({
        type: "text-start",
        id: this.activeTextId,
      });
    }

    return this.activeTextId;
  }
}

type LangGraphToolCallState = {
  toolCallId: string;
  index?: number;
  toolName?: string;
  streaming: boolean;
  started: boolean;
  argumentsBuffer: string;
  inputEmitted: boolean;
};

function tryEmitToolInputFromBuffer(
  controller: TransformStreamDefaultController<UIMessageChunk>,
  state: LangGraphStreamState,
  toolState: LangGraphToolCallState
) {
  if (!toolState.argumentsBuffer || toolState.inputEmitted) {
    return;
  }

  const parsed = safeJSONParse(toolState.argumentsBuffer);
  if (parsed === undefined) {
    return;
  }

  controller.enqueue({
    type: "tool-input-available",
    toolCallId: toolState.toolCallId,
    toolName: toolState.toolName ?? "tool",
    input: parsed,
  });
  state.finishToolCall(toolState.toolCallId);
}

function parseMaybeJson(value: unknown): unknown {
  if (typeof value !== "string") {
    return value;
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return value;
  }

  const parsed = safeJSONParse(trimmed);
  return parsed ?? value;
}

function safeJSONParse<T>(value: string): T | undefined {
  const trimmed = value?.trim();
  if (!trimmed) {
    return undefined;
  }

  try {
    return JSON.parse(trimmed) as T;
  } catch {
    return undefined;
  }
}

function createLangGraphEventNormalizer() {
  const decoder = new TextDecoder();
  let binaryBuffer = "";

  return new TransformStream<LangGraphStreamChunk, LangGraphEvent>({
    transform(chunk, controller) {
      if (typeof chunk === "string") {
        emitEventsFromString(chunk, controller);
        return;
      }

      if (chunk instanceof Uint8Array) {
        binaryBuffer += decoder.decode(chunk, { stream: true });
        drainBinaryBuffer(controller);
        return;
      }

      controller.enqueue(chunk);
    },
    flush(controller) {
      binaryBuffer += decoder.decode();
      if (binaryBuffer.trim()) {
        emitEventsFromString(binaryBuffer, controller);
      }
    },
  });

  function drainBinaryBuffer(
    controller: TransformStreamDefaultController<LangGraphEvent>
  ) {
    let newlineIndex = binaryBuffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const line = binaryBuffer.slice(0, newlineIndex);
      binaryBuffer = binaryBuffer.slice(newlineIndex + 1);
      emitEventsFromString(line, controller);
      newlineIndex = binaryBuffer.indexOf("\n");
    }
  }
}

function emitEventsFromString(
  raw: string,
  controller: TransformStreamDefaultController<LangGraphEvent>
) {
  for (const event of parseLangGraphPayload(raw)) {
    if (event) {
      controller.enqueue(event);
    }
  }
}

function parseLangGraphPayload(raw: string): LangGraphEvent[] {
  const candidates = splitIntoJsonCandidates(raw);
  const events: LangGraphEvent[] = [];

  for (const candidate of candidates) {
    const parsed = safeJSONParse<LangGraphEvent>(candidate);
    if (parsed && typeof parsed.event === "string") {
      events.push(parsed);
    }
  }

  return events;
}

function splitIntoJsonCandidates(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      if (line.startsWith("data:")) {
        return line.slice(5).trim();
      }

      const braceIndex = line.indexOf("{");
      if (braceIndex >= 0) {
        return line.slice(braceIndex);
      }

      return line;
    })
    .filter(Boolean);
}

function createLangGraphCallbackTransformer(callbacks?: StreamCallbacks) {
  let aggregatedText = "";

  return new TransformStream<UIMessageChunk, UIMessageChunk>({
    async start() {
      if (callbacks?.onStart) {
        await callbacks.onStart();
      }
    },
    async transform(chunk, controller) {
      if (chunk.type === "text-delta" && typeof chunk.delta === "string") {
        aggregatedText += chunk.delta;

        if (callbacks?.onToken) {
          await callbacks.onToken(chunk.delta);
        }
        if (callbacks?.onText) {
          await callbacks.onText(chunk.delta);
        }
      }

      controller.enqueue(chunk);
    },
    async flush() {
      if (callbacks?.onFinal) {
        await callbacks.onFinal(aggregatedText);
      }
    },
  });
}

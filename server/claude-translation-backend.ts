import type { SDKMessage, SDKUserMessage, Options } from "@anthropic-ai/claude-agent-sdk";
import type { TranslationBackend, TranslationBackendRequest } from "./translation-backend";

interface ClaudeQuery extends AsyncIterable<SDKMessage> {
  close?(): void;
}

/** Each request runs in a tool-free query owned by one open provider session. */
export function createClaudeHiddenTranslationBackend(options: {
  queryFactory(params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }): ClaudeQuery;
  optionsFactory(): Options;
}): TranslationBackend {
  const lifetime = new AbortController();

  async function run(request: TranslationBackendRequest): Promise<string> {
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (request.signal.aborted || lifetime.signal.aborted) throw new Error("Claude translation canceled");
    request.signal.addEventListener("abort", abort, { once: true });
    lifetime.signal.addEventListener("abort", abort, { once: true });
    let query: ClaudeQuery | undefined;
    try {
      const base = options.optionsFactory();
      query = options.queryFactory({
        prompt: { async *[Symbol.asyncIterator]() { yield toUserMessage(request.messages); } },
        options: {
          ...base,
          systemPrompt: request.messages.find((message) => message.role === "system")?.content,
          abortController: controller,
          persistSession: false,
          maxTurns: 1,
          tools: [],
          skills: [],
          strictMcpConfig: true,
          settingSources: ["user"],
          settings: { ...(typeof base.settings === "object" ? base.settings : {}), disableAllHooks: true },
          permissionMode: "dontAsk",
        },
      });
      let text = "";
      for await (const message of query) {
        if (controller.signal.aborted) throw new Error("Claude translation canceled");
        if (isUnsafeMessage(message)) throw new Error("Claude translation session emitted a tool or permission event");
        if (message.type === "result") {
          if (message.subtype !== "success" || message.is_error) throw new Error("Claude translation failed");
          // The SDK normally repeats the assistant text in its terminal result.
          const translated = (message.result || text).trim();
          if (!translated) throw new Error("Claude translation returned no text");
          if (!text) request.onDelta?.(translated);
          return translated;
        }
        const delta = messageText(message);
        if (delta) { text += delta; request.onDelta?.(delta); }
      }
      throw new Error("Claude translation ended without a result");
    } finally {
      request.signal.removeEventListener("abort", abort);
      lifetime.signal.removeEventListener("abort", abort);
      query?.close?.();
    }
  }

  return {
    kind: "claude",
    complete: run,
    stream: run,
    close: async () => lifetime.abort(),
  };
}

function isUnsafeMessage(message: SDKMessage): boolean {
  const value = message as unknown as { type?: unknown; message?: { content?: unknown } };
  if (value.type === "permission_request" || value.type === "tool_use" || value.type === "tool_result") return true;
  const content = value.message?.content;
  return Array.isArray(content) && content.some((block) =>
    typeof block === "object" && block !== null && ["tool_use", "tool_result", "server_tool_use"].includes(String((block as { type?: unknown }).type)),
  );
}

function toUserMessage(messages: readonly { role: string; content: string }[]): SDKUserMessage {
  const text = messages.filter((message) => message.role !== "system")
    .map((message) => `${message.role}:\n${message.content}`).join("\n\n");
  return { type: "user", message: { role: "user", content: text }, parent_tool_use_id: null, session_id: "translation" } as SDKUserMessage;
}

function messageText(message: SDKMessage): string {
  const value = message as unknown as { type?: string; result?: unknown; message?: { content?: unknown } };
  if (value.type !== "assistant") return "";
  const content = value.message?.content;
  if (!Array.isArray(content)) return "";
  return content.filter((block): block is { type: "text"; text: string } =>
    typeof block === "object" && block !== null && (block as { type?: unknown }).type === "text" && typeof (block as { text?: unknown }).text === "string",
  ).map((block) => block.text).join("");
}

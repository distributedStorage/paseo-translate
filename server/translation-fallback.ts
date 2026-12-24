import { TRANSLATION_ROUTE_FAILED } from "../shared/translation-retry";
import {
  createLlmClient, isTranslationCanceled, LlmRequestCanceledError, EndpointUnavailable, StreamRefusedError,
  type ChatMessage, type LlmClient, type LlmEndpointConfig, type LlmRequestOptions,
} from "./llm-client";

type Backup = Pick<LlmEndpointConfig, "baseUrl" | "apiKey" | "model" | "protocol">;

/** One pass over the configured endpoints. Never replay partial output or inherit credentials. */
export function createTranslationClient(
  primary: LlmEndpointConfig,
  backups: readonly Backup[] | undefined,
  options: { fetchFn?: typeof fetch },
): LlmClient {
  if (!backups?.length) return createLlmClient(primary, options);
  const endpoints = [primary, ...backups];
  async function run(
    messages: readonly ChatMessage[],
    request?: LlmRequestOptions,
    onDelta?: (delta: string) => void,
  ): Promise<string> {
    const deadline = Math.min(request?.deadline ?? Infinity, Date.now() + 2 * primary.timeoutMs);
    let emitted = false;
    for (const [index, endpoint] of endpoints.entries()) {
      if (request?.signal?.aborted) throw new LlmRequestCanceledError();
      // Preserve a healthy primary's normal timeout regardless of list length.
      if (deadline <= Date.now()) break;
      const timeoutMs = index === 0 ? primary.timeoutMs
        : Math.max(1, Math.min(primary.timeoutMs, Math.floor((deadline - Date.now()) / (endpoints.length - index))));
      const client = createLlmClient({ ...endpoint, timeoutMs }, options);
      const attempt = { ...request, deadline };
      try {
        if (!onDelta) return await client.complete(messages, attempt);
        try {
          return await client.stream(messages, (delta) => {
            if (delta && !request?.buffered) emitted = true;
            onDelta(delta);
          }, attempt);
        } catch (error) {
          if (!(error instanceof StreamRefusedError) || emitted) throw error;
          // Retry just this endpoint without streaming, never the whole list.
          return await client.complete(messages, attempt);
        }
      } catch (error) {
        if (request?.signal?.aborted || isTranslationCanceled(error)) throw new LlmRequestCanceledError();
        if (emitted) {
          const failure = new Error(TRANSLATION_ROUTE_FAILED + " (stream interrupted)");
          if (error instanceof EndpointUnavailable) failure.name = "TranslationStreamInterrupted";
          throw failure;
        }
        // Misconfigured backups do not block the next configured service.
        // A primary authentication error remains visible to the operator.
        if (index > 0 && index + 1 < endpoints.length && error instanceof Error &&
            /^Translation endpoint returned HTTP (401|404)$/.test(error.message)) continue;
        if (!(error instanceof EndpointUnavailable)) throw error;
        if (index === endpoints.length - 1) {
          throw new Error(TRANSLATION_ROUTE_FAILED + " (" + error.reason + ")");
        }
      }
    }
    throw new Error(TRANSLATION_ROUTE_FAILED + " (timeout)");
  }
  return {
    complete: (messages, request) => run(messages, request),
    stream: (messages, onDelta, request) => run(messages, request, onDelta),
  };
}

import { TRANSLATION_ROUTE_FAILED } from "../shared/translation-retry";
import {
  createLlmClient, isTranslationCanceled, LlmRequestCanceledError, EndpointUnavailable,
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
    const deadline = Date.now() + primary.timeoutMs;
    let emitted = false;
    for (const [index, endpoint] of endpoints.entries()) {
      if (request?.signal?.aborted) throw new LlmRequestCanceledError();
      // Reserve time for later providers. Active streams keep their normal idle timeout.
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const timeoutMs = Math.max(1, Math.floor(remaining / (endpoints.length - index)));
      const client = createLlmClient({ ...endpoint, timeoutMs, streamIdleMs: primary.timeoutMs }, options);
      try {
        if (!onDelta) return await client.complete(messages, request);
        return await client.stream(messages, (delta) => {
          if (delta) emitted = true;
          onDelta(delta);
        }, request);
      } catch (error) {
        if (request?.signal?.aborted || isTranslationCanceled(error)) throw new LlmRequestCanceledError();
        if (emitted) throw new Error(TRANSLATION_ROUTE_FAILED + " (stream interrupted)");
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

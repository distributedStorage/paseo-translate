import { TRANSLATION_ROUTE_FAILED } from "../shared/translation-retry";
import {
  createLlmClient, isTransportFailure, isTranslationCanceled, LlmRequestCanceledError, EndpointUnavailable, StreamRefusedError,
  type ChatMessage, type LlmClient, type LlmEndpointConfig, type LlmRequestOptions,
} from "./llm-client";

import { translateNmt, type TranslationSource } from "./google-nmt";
import { wrapTranslationBatch } from "./translate-batch";
import type { TranslateSettingsValues } from "../shared/translate";

type Backup = NonNullable<TranslateSettingsValues["fallbackEndpoints"]>[number];

/** One pass over the configured endpoints. Never replay partial output or inherit credentials. */
export function createTranslationClient(
  primary: LlmEndpointConfig,
  backups: readonly Backup[] | undefined,
  options: { fetchFn?: typeof fetch; source?: TranslationSource; onSuccess?: (backup?: Backup) => void },
): LlmClient {
  if (!backups?.length) return createLlmClient(primary, options);
  function exhausted(reason: string): Error {
    const error = new Error(TRANSLATION_ROUTE_FAILED + " (" + reason + ")");
    error.name = "TranslationRouteExhausted";
    return error;
  }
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
      const attempt = { ...request, deadline: Math.min(deadline, Date.now() + timeoutMs) };
      const success = (text: string) => {
        options.onSuccess?.(index === 0 ? undefined : endpoint);
        return text;
      };
      try {
        if (endpoint.protocol === "google-nmt") {
          const source = request?.translationSource ?? options.source;
          if (!source) continue;
          const rows = await translateNmt(source, endpoint.apiKey, attempt.deadline, request?.signal, options.fetchFn);
          const result = source.nonce ? wrapTranslationBatch(rows, source.nonce) : rows[0];
          if (!request?.buffered) onDelta?.(result);
          return success(result);
        }
        const client = createLlmClient({ ...endpoint, protocol: endpoint.protocol, timeoutMs, allowLegacyEof: false }, options);
        if (!onDelta) return success(await client.complete(messages, attempt));
        try {
          return success(await client.stream(messages, (delta) => {
            if (delta && !request?.buffered) emitted = true;
            onDelta(delta);
          }, attempt));
        } catch (error) {
          if (!(error instanceof StreamRefusedError) || emitted) throw error;
          // Retry just this endpoint without streaming, never the whole list.
          return success(await client.complete(messages, attempt));
        }
      } catch (error) {
        if (request?.signal?.aborted || isTranslationCanceled(error)) throw new LlmRequestCanceledError();
        if (emitted) {
          const failure = new Error(TRANSLATION_ROUTE_FAILED + " (stream interrupted)");
          if (isTransportFailure(error)) failure.name = "TranslationStreamInterrupted";
          throw failure;
        }
        // Misconfigured backups do not block the next configured service.
        // A primary authentication error remains visible to the operator.
        if (index > 0 && index + 1 < endpoints.length && error instanceof Error &&
            /^Translation endpoint returned HTTP (401|404)$/.test(error.message)) continue;
        if (!(error instanceof EndpointUnavailable)) throw error;
        if (index === endpoints.length - 1) {
          throw exhausted(error.reason);
        }
      }
    }
    throw exhausted("timeout");
  }
  return {
    complete: (messages, request) => run(messages, request),
    stream: (messages, onDelta, request) => run(messages, request, onDelta),
  };
}

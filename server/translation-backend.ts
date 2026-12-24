import { completeStreamFirst, LlmRequestCanceledError, type ChatMessage, type LlmClient } from "./llm-client";
import { withTimeout } from "./with-timeout";

export interface TranslationBackendRequest {
  messages: readonly ChatMessage[];
  client: LlmClient;
  signal: AbortSignal;
  onDelta?: (delta: string) => void;
}

export interface TranslationBackend {
  readonly kind: "http" | "acp" | "claude" | "codex";
  complete(request: TranslationBackendRequest): Promise<string>;
  stream(request: TranslationBackendRequest): Promise<string>;
  close(): Promise<void>;
}

export interface TranslationBackendFactory {
  create(sessionKey: string): Promise<TranslationBackend> | TranslationBackend;
}

/** Provider-neutral fallback used when no hidden provider session is available. */
export function createHttpTranslationBackend(): TranslationBackend {
  return {
    kind: "http",
    complete: ({ client, messages, signal }) => client.complete([...messages], { signal }),
    stream: ({ client, messages, signal, onDelta }) =>
      completeStreamFirst(client, [...messages], onDelta ?? (() => undefined), { signal }),
    close: async () => undefined,
  };
}

/** Reserve a third of the prompt deadline for HTTP if the hidden query stalls. */
export async function completeWithHiddenBackend(
  backend: TranslationBackend,
  request: TranslationBackendRequest,
  timeoutMs: number,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  async function attempt(ms: number, run: (signal: AbortSignal) => Promise<string>) {
    if (request.signal.aborted) throw new LlmRequestCanceledError();
    if (ms <= 0) throw new Error("Translation timed out");
    const controller = new AbortController();
    const abort = () => controller.abort();
    request.signal.addEventListener("abort", abort, { once: true });
    try {
      return await withTimeout(run(controller.signal), ms, "Translation timed out");
    } finally {
      request.signal.removeEventListener("abort", abort);
      controller.abort();
    }
  }

  try {
    return await attempt(Math.ceil(timeoutMs * 2 / 3), (signal) => backend.complete({ ...request, signal }));
  } catch {
    return attempt(deadline - Date.now(), (signal) => request.client.complete(request.messages, { signal }));
  }
}

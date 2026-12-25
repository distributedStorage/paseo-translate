import type { TestInput, TestResult } from "../shared/endpoint-test";
import { translationRequestMessage, translationSystemPrompt, wrapTranslationInput } from "../shared/translate";
import { translateGoogle } from "./google-nmt";
import { createLlmClient, EndpointUnavailable } from "./llm-client";

// One non-streaming request. Measure on the daemon, outside the session,
// translation cache, hidden providers and fallback chain.
export async function testEndpoint(input: TestInput, fetchFn: typeof fetch = fetch): Promise<TestResult> {
  const { endpoint, pair, sample, fastMode, reasoningEffort } = input;
  const timeoutMs = Math.min(input.timeoutMs, 20_000);
  let status: number | undefined;
  const start = performance.now();
  const send: typeof fetch = async (url, init) => {
    const response = await fetchFn(url, init);
    status = response.status;
    return response;
  };
  try {
    const text = endpoint.protocol === "google-nmt"
      ? (await translateGoogle({ pair, texts: [sample] }, endpoint, Date.now() + timeoutMs, undefined, send))[0]
      : await createLlmClient({ ...endpoint, protocol: endpoint.protocol, timeoutMs, fastMode, reasoningEffort },
        { fetchFn: send }).complete([
          { role: "system", content: translationSystemPrompt(pair) },
          { role: "user", content: translationRequestMessage(wrapTranslationInput(sample), pair) },
        ]);
    // Google may locally preserve a code-only sample without a network request.
    if (!status || typeof text !== "string" || !text.trim()) return { error: "invalid" };
    return { ms: Math.round(performance.now() - start) };
  } catch (error) {
    // Never return a response body, URL, key, or raw error across the RPC.
    if (error instanceof EndpointUnavailable && error.reason === "timeout") return { error: "timeout" };
    if (error instanceof EndpointUnavailable && error.kind === "quota") return { error: "quota" };
    if (status === 401 || status === 403) return { error: "access", status };
    if (status === 408 || status === 504) return { error: "timeout", status };
    if (status && status >= 300) return { error: status >= 500 ? "service" : "request", status };
    return { error: status ? "invalid" : "network" };
  }
}

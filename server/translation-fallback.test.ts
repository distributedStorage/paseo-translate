import { expect, it, vi } from "vitest";
import { translateSettings } from "../shared/translate";
import { classifyTranslationError, routeExhausted } from "../shared/translation-retry";
import { completeStreamFirst, isTranslationCanceled } from "./llm-client";
import { createTranslationClient } from "./translation-fallback";
import { createTranslator } from "./translate";
import { createHttpTranslationBackend } from "./translation-backend";
import { createTranslationContextManager } from "./translation-context";

const primary = {
  baseUrl: "https://primary.example/v1", apiKey: "first", model: "model-a",
  protocol: "responses" as const, timeoutMs: 3000, fastMode: true,
  reasoningEffort: "none", promptCacheKey: "session",
};
const backup = {
  baseUrl: "https://backup.example/v1beta/openai", apiKey: "second", model: "model-b",
  protocol: "chat-completions" as const,
};
const ok = () => Response.json({ choices: [{ message: { content: "translated" } }] });
const messages = [{ role: "user" as const, content: "source" }];

it.each([402, 408, 429, 500, 503, 504, 400])("routes HTTP %i once with independent credentials", async status => {
  const fetchFn = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ error: { code: "insufficient_quota" } }, { status }))
    .mockResolvedValueOnce(ok());
  const client = createTranslationClient(primary, [backup], { fetchFn });
  expect(await client.complete(messages)).toBe("translated");
  expect(fetchFn).toHaveBeenCalledTimes(2);
  const [url, init] = fetchFn.mock.calls[1]!;
  expect(url).toBe(backup.baseUrl + "/chat/completions");
  expect(init?.headers).toMatchObject({ authorization: "Bearer second" });
  expect(JSON.parse(String(init?.body))).toEqual({ messages, model: backup.model, stream: false });
});

it.each([400, 401, 403, 404, 413])("does not forward a permanent HTTP %i error", async status => {
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response("", { status }));
  await expect(createTranslationClient(primary, [backup], { fetchFn }).complete(messages)).rejects.toThrow("HTTP");
  expect(fetchFn).toHaveBeenCalledTimes(1);
});

it("respects priority through network failures and stops at the first success", async () => {
  const fetchFn = vi.fn<typeof fetch>().mockRejectedValueOnce(new TypeError("fetch failed"))
    .mockResolvedValueOnce(new Response("", { status: 503 })).mockResolvedValueOnce(ok());
  const client = createTranslationClient(primary, [backup, { ...backup, baseUrl: "https://third.example" }, backup], { fetchFn });
  expect(await completeStreamFirst(client, messages)).toBe("translated");
  expect(fetchFn.mock.calls.map(([url]) => url)).toEqual([
    primary.baseUrl + "/responses", backup.baseUrl + "/chat/completions", "https://third.example/chat/completions",
  ]);
});

it("reserves time for a backup if the primary hangs", async () => {
  const fetchFn = vi.fn<typeof fetch>().mockImplementationOnce(async (_, init) =>
    new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("timeout")))))
    .mockResolvedValueOnce(ok());
  expect(await createTranslationClient({ ...primary, timeoutMs: 200 }, [backup], { fetchFn }).complete(messages))
    .toBe("translated");
});

it("never retries a canceled call", async () => {
  const controller = new AbortController();
  const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () => {
    controller.abort();
    throw new Error("canceled");
  });
  const client = createTranslationClient(primary, [backup], { fetchFn });
  expect(await completeStreamFirst(client, messages, undefined, { signal: controller.signal }).catch(isTranslationCanceled)).toBe(true);
  expect(fetchFn).toHaveBeenCalledTimes(1);
});

it("does not replay an interrupted stream after delivering output", async () => {
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response(
    'data: {"type":"response.output_text.delta","delta":"hello"}\n\n',
    { headers: { "content-type": "text/event-stream" } },
  ));
  const client = createTranslationClient(primary, [backup], { fetchFn });
  const delta = vi.fn(() => { throw new Error("consumer failed"); });
  await expect(completeStreamFirst(client, messages, delta)).rejects.toThrow("stream interrupted");
  expect(delta).toHaveBeenCalledWith("hello");
  expect(fetchFn).toHaveBeenCalledTimes(1);
});

it("does not repeat an exhausted HTTP chain through the session backend or the renderer", async () => {
  const loadConfig = async () => translateSettings.schema.parse({
    endpointBaseUrl: primary.baseUrl, endpointModel: primary.model, fallbackEndpoints: [backup],
    userLanguage: "zh-CN", agentLanguage: "en", translationContextEnabled: true,
  });
  const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () => new Response("secret", { status: 503 }));
  const translator = createTranslator({
    loadConfig, fetchFn, allowFallback: key => key === "claude",
    context: createTranslationContextManager({ loadConfig, sweepIntervalMs: 0 }),
    backendFactory: { create: createHttpTranslationBackend },
  });
  const error = await translator.translateStream("hello world", "agent-to-user", () => {}, { contextKey: "claude" })
    .catch((err: Error) => err);
  expect(routeExhausted(error)).toBe(true);
  expect(classifyTranslationError(error)).toBe("retryable");
  expect(String(error)).not.toContain("secret");
  expect(fetchFn).toHaveBeenCalledTimes(2);
  fetchFn.mockClear();
  await expect(translator.translate("你好", "user-to-agent", { contextKey: "other" })).rejects.toThrow("503");
  expect(fetchFn).toHaveBeenCalledTimes(1);
});

it.each(["http://remote.example", "https://user:pass@host", "https://host?key=value", "https://host/#secret"])(
  "rejects unsafe backup URLs: %s", baseUrl => {
    expect(translateSettings.schema.safeParse({ fallbackEndpoints: [{ ...backup, baseUrl }] }).success).toBe(false);
  },
);

it("checks the host provider for historical sessions after reload", async () => {
  const { createTranslationScope } = await import("./translation-scope");
  const scope = createTranslationScope();
  const context = { paseo: { agents: { ref: (id: string) => ({
    refresh: async () => {
      if (id === "unknown") throw new Error("offline");
      return { agent: { provider: id === "history" ? "translate-claude" : "translate-codex" } };
    },
  }) } } } as unknown as Parameters<typeof scope.resolve>[1];
  for (const id of ["history", "other", "unknown"]) await scope.resolve(id, context);
  expect(scope.allowFallback("history")).toBe(true);
  expect(scope.allowFallback("other")).toBe(false);
  expect(scope.allowFallback("unknown")).toBe(false);
});

it.each(["disconnect", "stall"])("keeps a backup available before the first translated token: %s", async mode => {
  const fetchFn = vi.fn<typeof fetch>().mockImplementationOnce(async (_, init) => new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"type":"response.created"}\n\n'));
        if (mode === "disconnect") controller.error(new TypeError("terminated"));
        else init?.signal?.addEventListener("abort", () => controller.error(new DOMException("timeout", "AbortError")));
      },
    }) as unknown as ConstructorParameters<typeof Response>[0], { headers: { "content-type": "text/event-stream" } },
  )).mockResolvedValueOnce(ok());
  const client = createTranslationClient({ ...primary, timeoutMs: 500 }, [backup], { fetchFn });
  expect(await completeStreamFirst(client, messages)).toBe("translated");
  expect(fetchFn.mock.calls[1]?.[0]).toBe(backup.baseUrl + "/chat/completions");
});

it("compacts Claude context through the backup when primary quota runs out", async () => {
  const settings = translateSettings.schema.parse({ endpointBaseUrl: primary.baseUrl, endpointModel: primary.model,
    translationContextEnabled: true, fallbackEndpoints: [backup] });
  let now = 1000;
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response("", { status: 429 })).mockResolvedValueOnce(ok());
  const context = createTranslationContextManager({
    loadConfig: async () => ({ ...settings, translationContextIdleMinutes: 1, translationContextMaxChars: 5 }),
    fetchFn, allowFallback: key => key === "claude", now: () => now, sweepIntervalMs: 0,
  });
  context.record("claude", "user-to-agent", "hello", "你好");
  now += 61000;
  await context.sweep();
  expect(fetchFn.mock.calls[1]?.[0]).toBe(backup.baseUrl + "/chat/completions");
  expect(context.snapshot("claude", "user-to-agent", { hardCapChars: 100 }).memory).toBe("translated");
});

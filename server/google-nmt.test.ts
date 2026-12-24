import { expect, it, vi } from "vitest";
import { GOOGLE_NMT_URL, isNmtPair, translateSettings } from "../shared/translate";
import { translateNmt } from "./google-nmt";
import { createTranslator } from "./translate";
import { createTranslationContextManager } from "./translation-context";
import { createMemoryTranslationCacheStore } from "./translation-cache-store";

const pair = { source: "en", target: "zh-CN" };
const backup = { baseUrl: GOOGLE_NMT_URL, protocol: "google-nmt" as const, model: "nmt", apiKey: "google" };
const answer = (texts: string[]) => Response.json({ data: { translations: texts.map(translatedText => ({ translatedText })) } });
const run = (texts: string[], fetchFn: typeof fetch) =>
  translateNmt({ texts, pair }, backup.apiKey, Date.now() + 3000, undefined, fetchFn);

it("protects local literals, whitespace and fenced code, accepting reordered identifiers", async () => {
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(answer(["在 __PT0_1__ 中运行 __PT0_0__"]));
  const text = "  - Run `npm test` in /repo  \r\n```ts\nconst value = false;\n```";
  expect(await run([text], fetchFn)).toEqual(["  - 在 /repo 中运行 `npm test`  \r\n```ts\nconst value = false;\n```"]);
  const [url, init] = fetchFn.mock.calls[0]!;
  expect(url).toBe(GOOGLE_NMT_URL);
  expect(init?.headers).toEqual({ "content-type": "application/json", "x-goog-api-key": "google" });
  expect(init?.redirect).toBe("manual");
  expect(JSON.parse(String(init?.body))).toEqual({ ...pair, q: ["Run __PT0_0__ in __PT0_1__"], format: "text", model: "nmt" });
});

it("round trips source tokens and preserves links", async () => {
  const text = "See __PT0_0__ and [test](https://example.com) --flag";
  expect(await run([text], async (_, init) => answer(JSON.parse(String(init?.body)).q))).toEqual([text]);
});

it.each(["missing", "__PT0_0__ __PT0_0__", "__PT0_0__ __PT0_2__", "", "extra\nline"])(
  "refuses damaged content %s", async value => {
    await expect(run(["Read `input`"], async () => answer([value]))).rejects.toThrow("structure");
  });

it("bounds chunks and fails the entire result if a later chunk is incomplete", async () => {
  const fetchFn = vi.fn<typeof fetch>().mockImplementationOnce(async (_, init) => {
    const { q } = JSON.parse(String(init?.body));
    expect(q).toHaveLength(128);
    return answer(q);
  }).mockResolvedValueOnce(answer([]));
  await expect(run(Array(129).fill("short"), fetchFn)).rejects.toThrow("structure");
  expect(fetchFn).toHaveBeenCalledTimes(2);
});

it("enforces byte limits before any billable call", async () => {
  const fetchFn = vi.fn<typeof fetch>();
  await expect(run(["test", "文".repeat(32000)], fetchFn)).rejects.toThrow("limit");
  expect(fetchFn).not.toHaveBeenCalled();
});

it("restricts protocols and language pairs", () => {
  expect(isNmtPair("English", "中文")).toBe(true);
  for (const language of ["zh-Hant","zh-TW","EN","invalid"]) expect(isNmtPair("en", language)).toBe(false);
  for (const change of [{ baseUrl: "https://other.example" }, { model: "other" }, { apiKey: "" }]) {
    expect(translateSettings.schema.safeParse({fallbackEndpoints:[{...backup,...change}]}).success).toBe(false);
  }
});

it("isolates NMT results by producing endpoint, survives reordering and skips compaction history", async () => {
  const settings = translateSettings.schema.parse({userLanguage:"zh-CN",agentLanguage:"en",translationContextEnabled:true,
    endpointBaseUrl:"https://primary.example",endpointModel:"m",endpointApiKey:"primary",fallbackEndpoints:[backup]});
  const loadConfig = async () => settings;
  const context = createTranslationContextManager({loadConfig, sweepIntervalMs:0});
  const cacheStore = createMemoryTranslationCacheStore();
  const fetchFn = vi.fn<typeof fetch>().mockImplementation(async url =>
    url === GOOGLE_NMT_URL ? answer(["Test it"]) : new Response("",{status:402}));
  const make = (allow:boolean) => createTranslator({loadConfig, fetchFn, cacheStore, context, allowFallback:()=>allow});
  const tr = make(true);
  const opts = {contextKey:"agent"};
  const input = "请测试";
  expect(await tr.translate(input, "user-to-agent",opts)).toBe("Test it");
  expect(context.snapshot("agent","user-to-agent",{hardCapChars:1000}).turns).toEqual([]);
  await tr.rememberPromptDisplay([{original:input,translated:"Test it"}],opts);
  expect(await make(false).restorePromptDisplay(input,opts)).toBeUndefined();
  expect(make(false).restoreOriginalFragment("Test it")).toBeUndefined();
  expect(tr.restoreOriginalFragment("Test it","agent")).toBe(input);
  settings.fallbackEndpoints!.unshift({...backup,protocol:"chat-completions",baseUrl:"https://other.example"});
  expect(await tr.translate(input,"user-to-agent",opts)).toBe("Test it");
  expect(fetchFn).toHaveBeenCalledTimes(2);
  settings.fallbackEndpoints!.pop();
  expect(await tr.getCachedTranslation(input,"user-to-agent",opts)).toBeUndefined();
});

it("sends raw batch items only and caches every item in the NMT namespace", async () => {
  const settings = translateSettings.schema.parse({userLanguage:"zh-CN",agentLanguage:"en",translationContextEnabled:false,
    endpointBaseUrl:"https://primary.example",endpointModel:"m",fallbackEndpoints:[backup]});
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response("",{status:429})).mockResolvedValueOnce(answer(["一","二"]));
  const tr = createTranslator({loadConfig:async()=>settings,fetchFn,allowFallback:()=>true});
  expect(await tr.translateMany(["one","two"],"agent-to-user")).toEqual(["一","二"]);
  expect(JSON.parse(String(fetchFn.mock.calls[1]?.[1]?.body)).q).toEqual(["one","two"]);
  settings.fallbackEndpoints = [];
  for(const text of ["one","two"]) expect(await tr.getCachedTranslation(text,"agent-to-user")).toBeUndefined();
});

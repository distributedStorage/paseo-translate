import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { fallbackEndpoint, googleLanguagePair, translateSettings } from "./translate";

// A probe accepts exactly one destination. Never pass the entire settings draft.
const settings = translateSettings.schema.shape;
export const endpointTestRpc = defineRpc({
  name: "translate.endpoint.test",
  input: z.object({
    endpoint: fallbackEndpoint,
    pair: z.object({ source: settings.userLanguage, target: settings.agentLanguage }),
    sample: z.string().trim().min(1).max(160).regex(/^[^\r\n]+$/),
    timeoutMs: settings.translationTimeoutMs,
    fastMode: settings.endpointFastMode,
    reasoningEffort: settings.translationReasoningEffort,
  }).refine(({ endpoint, pair }) => endpoint.protocol === "google-nmt"
    ? !!googleLanguagePair(pair) : pair.source !== pair.target),
  output: z.union([
    z.object({ ms: z.number().nonnegative() }),
    z.object({ error: z.enum(["access", "quota", "timeout", "network", "request", "invalid", "service"]),
      status: z.number().optional() }),
  ]),
});
export type TestInput = z.output<typeof endpointTestRpc.input>;
export type TestResult = z.output<typeof endpointTestRpc.output>;

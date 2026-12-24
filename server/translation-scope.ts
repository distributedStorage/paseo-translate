import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { TRANSLATE_CLAUDE_PROVIDER_ID } from "../shared/translate";

/** Display RPCs also run on historical agents with no live provider session. */
export function createTranslationScope() {
  const providers = new Map<string, boolean>();
  function record(id: string, provider: string) {
    providers.set(id, provider === TRANSLATE_CLAUDE_PROVIDER_ID);
    if (providers.size > 512) providers.delete(providers.keys().next().value!);
  }
  return {
    record,
    allowFallback: (id?: string) => !!id && providers.get(id) === true,
    async resolve(id: string | undefined, context: PluginHandlerContext) {
      if (!id || providers.has(id)) return;
      try {
        const source = await context.paseo.agents.ref(id).refresh();
        if (source) record(id, source.agent.provider);
      } catch {
        // A missing or inaccessible agent keeps the primary endpoint only.
      }
    },
  };
}

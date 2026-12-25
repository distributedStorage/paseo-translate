import { useLayoutEffect, useRef, useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { endpointTestRpc, type TestResult } from "../shared/endpoint-test";
import { endpointLabel } from "./endpoint-order";
import type { Draft } from "./settings-screen";
import type { useTranslate } from "./i18n";

const samples: Record<string, string> = {
  en: "Please check the test results.", zh: "请检查测试结果。", ja: "テスト結果を確認してください。",
  de: "Bitte prüfe die Testergebnisse.", fr: "Vérifiez les résultats du test.",
  es: "Revisa los resultados de la prueba.", ko: "테스트 결과를 확인하세요.",
  ru: "Проверьте результаты теста.", pt: "Verifique os resultados do teste.", ar: "تحقق من نتائج الاختبار.",
};

type Result = { rank: number; label: string; result: TestResult | "skipped" };

export function useEndpointTest(draft: Draft | null, revision: string | undefined,
  theme: PluginSurfaceProps["theme"], t: ReturnType<typeof useTranslate>["t"]) {
  const probe = useRpc(endpointTestRpc);
  const [open, setOpen] = useState(false);
  const [hover, setHover] = useState(false);
  const [sample, setSample] = useState<string>();
  const [pending, setPending] = useState("");
  const [results, setResults] = useState<Result[]>([]);
  const run = useRef(0);
  const busy = useRef(false);
  // A draft edit, reload or unmount invalidates the current result and any
  // queued requests. The already dispatched request may still be billed.
  useLayoutEffect(() => {
    setResults([]);
    setPending("");
    setOpen(false);
    setSample(undefined);
    return () => { run.current++; busy.current = false; };
  }, [draft, revision]);

  const { colors } = theme;
  const muted = { color: colors.foregroundMuted, fontSize: 13 };
  const ink = { color: colors.foreground };
  const chip = { paddingHorizontal: 10, paddingVertical: 7, borderWidth: 1,
    borderColor: colors.border, borderRadius: 9, backgroundColor: colors.surface1 };
  const trigger = (
    <Pressable accessibilityRole="button" accessibilityLabel={t("testButton")} accessibilityHint={t("testHint")} accessibilityState={{ expanded: open }}
      onPointerEnter={() => setHover(true)} onPointerLeave={() => setHover(false)}
      onHoverIn={() => setHover(true)} onHoverOut={() => setHover(false)}
      onFocus={() => setHover(true)} onBlur={() => setHover(false)}
      onPress={() => { setHover(false); setOpen(!open); }}
      disabled={!!pending} style={{ ...chip, flexDirection: "row", alignItems: "center", gap: 5 }}>
      <Text style={ink}>⚡︎</Text>
      <Text style={ink}>{t("testButton")}</Text>
      <Text style={muted}>{open ? "▴" : "▾"}</Text>
    </Pressable>
  );

  function menu(active: Draft, index: number) {
    if (!open) return hover && !pending ? <Text style={{ ...muted, textAlign: "right" }}>{t("testHint")}</Text> : null;
    const pair = { source: active.userLanguage.trim(), target: active.agentLanguage.trim() };
    const lang = pair.source.toLowerCase().split(/[-_]/)[0];
    const text = sample ?? samples[lang] ?? "";
    const jobs = active.endpointOrder.map((row, rank) => {
      const label = endpointLabel(row, active.endpointBaseUrl, t("newEndpoint"));
      const endpoint = row ?? { baseUrl: active.endpointBaseUrl, model: active.endpointModel,
        apiKey: active.endpointApiKey, protocol: active.endpointProtocol };
      const parsed = endpointTestRpc.input.safeParse({
        endpoint, pair, sample: text, timeoutMs: Number(active.timeoutText),
        fastMode: !row && active.endpointFastMode, reasoningEffort: row ? "default" : active.reasoningEffort,
      });
      return { label, rank, input: parsed.success ? parsed.data : null };
    });
    const valid = jobs.filter(job => job.input).length;

    async function start(batch: typeof jobs) {
      if (busy.current) return;
      busy.current = true;
      const id = ++run.current;
      setOpen(false);
      setResults([]);
      for (const { label, rank, input } of batch) {
        if (id !== run.current) return;
        let result: Result["result"] = "skipped";
        if (input) {
          setPending(label);
          try { result = await probe(input); }
          catch { result = { error: "network" }; }
        }
        if (id !== run.current) return;
        setResults(previous => [...previous, { label, rank, result }]);
      }
      setPending("");
      busy.current = false;
    }
    const action = (title: string, batch: typeof jobs, disabled: boolean) => (
      <Pressable accessibilityRole="button" disabled={disabled} onPress={() => void start(batch)}
        style={{ ...chip, opacity: disabled ? 0.45 : 1 }}>
        <Text style={ink}>{title}</Text>
      </Pressable>
    );
    return (
      <View style={{ ...chip, gap: 10, padding: 12 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <Text style={muted}>{pair.source} → {pair.target}</Text>
          <TextInput value={text} onChangeText={setSample} maxLength={160} placeholder={t("testSample")}
            accessibilityLabel={t("testSample")} placeholderTextColor={colors.foregroundMuted}
            style={{ ...ink, backgroundColor: colors.surface2, borderRadius: 7, padding: 8, flexGrow: 1, maxWidth: "100%" }} />
          {action(t("testCurrent"), [jobs[index]], !jobs[index].input)}
          {jobs.length > 1 && action(t("testAll", { n: valid }), jobs, !valid)}
        </View>
        <Text style={muted}>{t("testCost")}</Text>
      </View>
    );
  }

  const times = results.flatMap(({ result }) => result !== "skipped" && "ms" in result ? [result.ms] : []);
  const strip = (pending || results.length > 0) ? (
    <View accessibilityLiveRegion="polite" style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 12 }}>
      <Text style={muted}>{t("testTime")}</Text>
      {results.map(({ rank, label, result }) => {
        const skipped = result === "skipped";
        const ok = !skipped && "ms" in result;
        const best = ok && !pending && times.length > 1 && result.ms === Math.min(...times);
        const detail = skipped ? t("testSkipped") : ok ? result.ms + " ms"
          : t(result.error) + (result.status ? " (" + result.status + ")" : "");
        return <Text key={rank} style={{ color: best ? colors.statusSuccess : skipped ? colors.foregroundMuted
          : ok ? colors.foreground : colors.statusDanger }}>{rank + 1} {label} · {detail}</Text>;
      })}
      {pending ? <Text style={muted}>{pending}…</Text> : null}
      <Pressable accessibilityRole="button" accessibilityLabel={pending ? t("testStop") : t("testClose")}
        style={{ marginLeft: "auto", padding: 6 }}
        onPress={() => { run.current++; busy.current = false; setPending(""); setResults([]); }}>
        <Text style={muted}>{pending ? t("testStop") : "✕"}</Text>
      </Pressable>
    </View>
  ) : null;
  return { trigger, menu, strip };
}

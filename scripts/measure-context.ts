import { readFileSync, statSync } from "node:fs";
import type { ModelCostTier } from "@earendil-works/pi-ai";
import { ANTHROPIC_MODELS } from "@earendil-works/pi-ai/providers/anthropic.models";
import { GOOGLE_MODELS } from "@earendil-works/pi-ai/providers/google.models";
import { OPENAI_MODELS } from "@earendil-works/pi-ai/providers/openai.models";
import { OPENAI_CODEX_MODELS } from "@earendil-works/pi-ai/providers/openai-codex.models";
import { measureContext } from "../src/core/context-measure.ts";

const usage = "Usage: npm run measure:context -- --session <jsonl> [--session <jsonl> ...] [--since <ISO>] [--until <ISO>] [--json]";
const catalog = new Map(Object.values({ anthropic: ANTHROPIC_MODELS, google: GOOGLE_MODELS, openai: OPENAI_MODELS, codex: OPENAI_CODEX_MODELS })
  .flatMap(models => Object.values(models).map(m => [JSON.stringify([m.provider, m.id]), m.cost.tiers?.map((tier: ModelCostTier) => tier.inputTokensAbove) ?? []] as const)));

function args(argv: string[]) {
  const files: string[] = [];
  let since: number | undefined, until: number | undefined, json = false;
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (key === "--json") { json = true; continue; }
    if (key !== "--session" && key !== "--since" && key !== "--until") throw new Error("Unknown argument.");
    const value = argv[++i];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for ${key}.`);
    if (key === "--session") { files.push(value); continue; }
    const ms = Date.parse(value);
    if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/u.test(value) || !Number.isFinite(ms)) {
      throw new Error(`${key} must be an ISO date-time with a timezone.`);
    }
    if (key === "--since" && since === undefined) since = ms;
    else if (key === "--until" && until === undefined) until = ms;
    else throw new Error(`Repeated ${key}.`);
  }
  if (!files.length) throw new Error("Supply at least one --session file.");
  if (since !== undefined && until !== undefined && since >= until) throw new Error("--since must precede --until (exclusive).");
  return { files, since, until, json };
}

function* readSessions(files: string[]) {
  for (const [i, path] of files.entries()) {
    try {
      if (!statSync(path).isFile()) throw new Error("Not a regular file.");
      yield readFileSync(path, "utf8").split(/\r?\n/u);
    } catch {
      throw new Error(`Could not read --session file ${i + 1}.`);
    }
  }
}

function print(report: ReturnType<typeof measureContext>) {
  const { characters, approximateTokensAtFourCharacters: approximate, overall, detailFetch, assumptions } = report;
  console.log("pi-marimo offline context attribution (not billed usage or subscription allowance)\n");
  console.log("Scenario              Emitted chars    Request-read chars    Approx. emitted tokens    Approx. read tokens    Linear API-equiv. USD");
  for (const [name, key] of [["Historical", "original"], ["Zero detail fetched", "zeroDetail"], ["All omitted fetched", "allDetail"]] as const) {
    console.log(`${name.padEnd(21)} ${String(characters.emitted[key]).padStart(13)} ${String(characters.requestReads[key]).padStart(21)} ${String(approximate.emitted[key]).padStart(25)} ${String(approximate.requestReads[key]).padStart(21)} ${overall.linearApiPriceEquivalentUsd[key].toFixed(6).padStart(23)}`);
  }
  const counters = ({ input, cacheRead, cacheWrite, output }: typeof overall.recordedUsage) => `${input} input / ${cacheRead} cache read / ${cacheWrite} cache write / ${output} output`;
  console.log(`\n${overall.assistantResponses} unique assistant responses; ${overall.requestsAttributed} with attributed reads, ${overall.withLinearPrice} with recorded rates.`);
  console.log(`Recorded tokens: ${counters(overall.recordedUsage)}.`);
  console.log(`Recorded API-equivalent USD by category: ${counters(overall.recordedUsageCostUsd)}.`);
  for (const { provider, model, totals } of report.models) {
    console.log(`  ${provider}/${model}: ${totals.assistantResponses} responses; ${counters(totals.recordedUsage)} tokens; ${totals.requestReads.original}/${totals.requestReads.zeroDetail}/${totals.requestReads.allDetail} historical/zero-detail/all-detail character-reads.`);
  }
  console.log(`\nAll-detail: ${detailFetch.modeledFetchToolCalls} modeled detail fetches, ${detailFetch.omittedRetainedCodePoints} omitted retained code points, ${detailFetch.modeledFetchEmittedCharacters} added characters with calls and page headers.`);
  console.log("\nPricing tier threshold scenarios (not included in USD estimates):");
  if (!report.pricingTierScenarios.length) console.log("  No catalog thresholds matched attributed requests with recorded input usage.");
  for (const t of report.pricingTierScenarios) {
    console.log(`  ${t.provider}/${t.model} >${t.inputTokensAbove}: ${t.originalAbove}/${t.requestsObserved} historical above; ${t.zeroDetailCrossDown}/${t.zeroDetailCrossUp} zero-detail and ${t.allDetailCrossDown}/${t.allDetailCrossUp} all-detail crossings down/up.`);
  }
  console.log(`\nSkipped or unsupported: ${JSON.stringify(report.skipped)}`);
  for (const note of Object.values(assumptions)) console.log(`- ${note}`);
}

try {
  if (process.argv.length === 3 && process.argv[2] === "--help") console.log(usage);
  else {
    const { files, since, until, json } = args(process.argv.slice(2));
    const report = measureContext(readSessions(files), { since, until, pricingThresholds: (p, m) => catalog.get(JSON.stringify([p, m])) ?? [] });
    if (json) console.log(JSON.stringify(report, null, 2)); else print(report);
  }
} catch (error) {
  console.error(`${error instanceof Error ? error.message : "Context measurement failed."}\n${usage}`);
  process.exitCode = 1;
}

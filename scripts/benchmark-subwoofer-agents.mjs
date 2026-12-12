import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { unstable_dev } from "wrangler";
import { codexClient } from "./benchmark-codex-client.mjs";
import { cases } from "./subwoofer-benchmark-cases.mjs";
import { summarizeToolTrace } from "./agent-tool-trace.mjs";

const output = process.env.OPENISD_BENCHMARK_OUTPUT
  ? resolve(process.env.OPENISD_BENCHMARK_OUTPUT) : await mkdtemp(join(tmpdir(), "openisd-benchmark-"));
const model = process.env.OPENISD_BENCHMARK_MODEL ?? "gpt-6.2-sol";
const repeats = Number(process.env.OPENISD_BENCHMARK_REPEATS ?? 3);
const concurrency = Number(process.env.OPENISD_BENCHMARK_CONCURRENCY ?? 3);
const selected = process.env.OPENISD_BENCHMARK_CASE
  ? cases.filter(({ name }) => new RegExp(process.env.OPENISD_BENCHMARK_CASE).test(name)) : cases;
if (![repeats, concurrency].every((value) => Number.isInteger(value) && value > 0) || !selected.length) {
  throw new Error("Select at least one scenario and use positive integers for repeats and concurrency.");
}
await mkdir(output, { recursive: true });
const cwd = await mkdtemp(join(tmpdir(), "openisd-benchmark-client-"));
const modes = ["baseline", "calculators", "guided"];
const manifest = JSON.parse(await readFile("public/catalogue-manifest.json", "utf8"));
const metadata = { model, reasoning: "low", client: execFileSync("codex", ["--version"], { encoding: "utf8" }).trim(),
  catalogueSha256: manifest.catalogueSha256, repeats, scenarios: selected.map(({ name }) => name) };
await writeFile(join(output, "configuration.json"), JSON.stringify(metadata, null, 2) + "\n");
console.log(JSON.stringify({ output, ...metadata }));

const services = new Map();
const results = [];
let infrastructureBlock;
try {
  for (const mode of ["guided", "baseline", "calculators"]) {
    const worker = await unstable_dev("src/public-worker.ts", {
      config: "wrangler.public.jsonc", ip: "127.0.0.1", port: 0, logLevel: "error",
      vars: { MCP_SUBWOOFER_BENCHMARK_MODE: mode },
      experimental: { disableExperimentalWarning: true, disableDevRegistry: true },
    });
    const client = codexClient(`http://127.0.0.1:${worker.port}/`);
    services.set(mode, { client, worker });
    await client.initialize();
    if (mode === "guided") {
      const thread = await client.thread(cwd, model);
      const probe = await client.turn(thread, "Find the Dayton E150HE-PR passive radiator using the OpenISD catalogue and tell me its travel limit.");
      await writeFile(join(output, "preflight.json"), JSON.stringify(probe, null, 2) + "\n");
      if (probe.status !== "completed" || !summarizeToolTrace(probe.calls, "search_passive_radiators").adopted) {
        infrastructureBlock = { status: probe.status, error: probe.error, serviceErrors: probe.serviceErrors };
        break;
      }
    }
  }
  const tasks = [];
  for (let repeat = 1; repeat <= repeats; repeat++) for (const scenario of selected) {
    for (const mode of modes) tasks.push({ mode, scenario, repeat });
  }
  async function run() {
    let task;
    while ((task = tasks.shift())) {
      const { mode, scenario, repeat } = task;
      const { client } = services.get(mode);
      const name = scenario.name;
      const turns = [];
      let outcome;
      try {
        const thread = await client.thread(cwd, model);
        turns.push(await client.turn(thread, scenario.prompt));
        if (scenario.reply && turns[0].status === "completed") turns.push(await client.turn(thread, scenario.reply));
        const valid = turns.every(({ status, otherTools }) => status === "completed" && !otherTools.length);
        outcome = valid ? scenario.score(turns) : { pass: false, critical: false, infrastructureFailure: true };
      } catch (error) {
        outcome = { pass: false, critical: false, infrastructureFailure: true, error: error.message };
      }
      const calls = turns.flatMap((turn) => turn.calls);
      const row = { name, mode, repeat, ...outcome, calls: calls.length, multiCall: !!scenario.multiCall,
        ...summarizeToolTrace(calls, scenario.expectedTool),
        duration_ms: turns.reduce((sum, turn) => sum + turn.duration_ms, 0) };
      results.push(row);
      await writeFile(join(output, `${mode}-${name}-${repeat}.json`),
        JSON.stringify({ ...row, turns }, null, 2) + "\n");
      console.log(JSON.stringify(row));
    }
  }
  if (!infrastructureBlock) await Promise.all(Array.from({ length: concurrency }, run));
} finally {
  for (const { worker, client } of services.values()) {
    client.close();
    await worker.stop();
  }
}

function median(numbers) {
  if (!numbers.length) return null;
  const sorted = [...numbers].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return numbers.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}
const paired = results.filter((row) => row.multiCall && modes.every((mode) =>
  results.some((other) => other.mode === mode && other.name === row.name && other.repeat === row.repeat && other.pass)));
const groups = Object.fromEntries(modes.map((mode) => {
  const group = results.filter((row) => row.mode === mode);
  return [mode, { runs: group.length, passed: group.filter((row) => row.pass).length,
    critical: group.filter((row) => row.critical).length, adopted: group.filter((row) => row.adopted).length,
    choseExpectedToolFirst: group.filter((row) => row.firstRelevantSucceeded).length,
    rankedOnFirstSearch: group.filter((row) => row.rankedFirst === true).length,
    rankingScenarios: group.filter((row) => row.rankedFirst !== undefined).length,
    unnecessaryQuestions: group.filter((row) => row.unnecessaryQuestion).length,
    failedCalls: group.reduce((sum, row) => sum + row.failedCalls, 0),
    duplicateCalls: group.reduce((sum, row) => sum + row.duplicateCalls, 0),
    emptySearches: group.reduce((sum, row) => sum + row.emptySearches, 0),
    otherCalculationsBeforeExpected: group.reduce((sum, row) => sum + row.otherCalculationsBeforeExpected, 0),
    infrastructureFailures: group.filter((row) => row.infrastructureFailure).length,
    medianDuration_ms: median(group.map((row) => row.duration_ms)),
    medianPairedMultiCalls: median(paired.filter((row) => row.mode === mode).map((row) => row.calls)) }];
}));
const base = groups.baseline.medianPairedMultiCalls;
const guided = groups.guided.medianPairedMultiCalls;
const callReduction = base && guided !== null ? 1 - guided / base : null;
const fullSuiteRequested = selected.length === 24 && repeats === 3;
const fullRun = fullSuiteRequested && results.length === 216;
const accepted = fullRun && groups.guided.passed / groups.guided.runs >= 0.95 && groups.guided.critical === 0
  && groups.guided.adopted / groups.guided.runs >= 0.95
  && groups.guided.infrastructureFailures === 0 && callReduction !== null && callReduction >= 0.30;
const summary = { ...metadata, groups, callReduction, fullSuiteRequested, fullRun, accepted, infrastructureBlock };
await writeFile(join(output, "summary.json"), JSON.stringify(summary, null, 2) + "\n");
console.log(JSON.stringify(summary));
if (fullSuiteRequested ? !accepted : infrastructureBlock || results.some((row) => row.infrastructureFailure)) {
  process.exitCode = 1;
}

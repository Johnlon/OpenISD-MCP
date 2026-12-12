import { spawn } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { unstable_dev } from "wrangler";
import { rankedOnFirstSearch, summarizeToolTrace } from "./agent-tool-trace.mjs";

const cabinet = "The cabinet dimensions are maximum external space for the chamber: 380 by 420 by 380 mm with 18 mm panels. Driver frame 275 mm and mounting depth 150 mm. Driver and bracing displace 1.2 L and 0.3 L. I can position the driver and straight port without interference.";
const limits = "Use 12.3 mm one-way cone travel, 100 W thermal, 8 V RMS and 8 A RMS amp limits. Operating band 25–95 Hz, protection band 15–110 Hz.";
const scenarios = [
  {
    name: "ambiguous",
    prompts: [
      "I want to build a small 8-litre ported sub tuned to around 45 Hz. Can you suggest a driver and port that fit, and tell me how loud it could play?",
      "That's 8 L net after displacement. Maximum external dimensions are 30 × 28 × 23 cm with 15 mm panels. Check alternative port sizes as part of the search. If a required specification is missing, tell me what you can establish from the data.",
    ],
    expected: "optimise_design",
  },
  {
    name: "shortlist",
    prompts: ["Find promising Dayton Audio drivers for a compact subwoofer. Fs must be at most 45 Hz and Vas at most 9 litres. I'm interested in high excursion. Give me a useful shortlist."],
    expected: "search_drivers",
  },
  {
    name: "comparison",
    prompts: ["Compare a sealed Dayton RSS265HF-4 at 19 L net with no EQ and with a 4th order Butterworth high-pass at 45 Hz. Use the same 5 V RMS ahead of DSP and tell me the SPL at 28 and 45 Hz and how the filter changes the low end. Operating band 25 to 95 Hz and protection band 15 to 110 Hz. Use a one-way excursion limit of 12.3 mm."],
    expected: "compare_designs",
  },
  ...[
    { name: "port-reject", volume: 17, tuning: 31, options: "66, 72 or 78", maxLength: 45 },
    { name: "port-rank", volume: 26, tuning: 40, options: "45, 60 or 75", maxLength: 300 },
  ].map(({ name, volume, tuning, options, maxLength }) => ({
    name,
    prompts: [`For a Dayton RSS265HF-4 in ${volume} L net tuned to ${tuning} Hz, which of these straight round ports gives the best usable output and fits: ${options} mm ID? Maximum port length ${maxLength} mm, completely inside, with 3 mm walls and 35 mm end clearance. Limit peak air speed to 22 m/s. ${cabinet} ${limits}`],
    expected: "optimise_design",
  })),
  {
    name: "fixed-envelope",
    prompts: [`How loud can a sealed Dayton RSS265HF-4 in 19 L net play at 30 and 55 Hz using one fixed gain? ${cabinet} ${limits} Give the limit and frequency.`],
    expected: "design_envelope",
  },
];

const options = process.argv.slice(2);
const quick = options.includes("--quick");
// Leave time for npm's catalogue build and local Worker cleanup.
const quickBudget_ms = 7_500;
const selected = scenarios.filter(({ name }) => quick ? name === "shortlist" : !options.length || options.includes(name));
if (!selected.length) throw new Error("Select a known smoke scenario.");
const cwd = await mkdtemp(join(tmpdir(), "openisd-agent-smoke-"));
const worker = await unstable_dev("src/public-worker.ts", {
  config: "wrangler.public.jsonc", ip: "127.0.0.1", port: 0, logLevel: "error",
  experimental: { disableExperimentalWarning: true, disableDevRegistry: true },
});
const model = process.env.OPENISD_SMOKE_MODEL ?? (quick ? "haiku" : "sonnet");
const config = JSON.stringify({ mcpServers: { openisd: { type: "http", url: `http://127.0.0.1:${worker.port}/` } } });
console.log(JSON.stringify({ traceDirectory: cwd, client: "Claude Code", model }));

async function run(scenario) {
  const child = spawn("claude", ["-p", "--model", model, "--effort", "low",
    "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
    "--strict-mcp-config", "--mcp-config", config, "--tools", "", "--permission-mode", "default",
    "--allowedTools", "mcp__openisd__*", "--no-session-persistence"], { cwd, stdio: ["pipe", "pipe", "pipe"] });
  const events = [];
  let stderr = "";
  let sent = 0;
  let currentTurn = 0;
  const calls = [];
  const results = [];
  const toolResults = new Map();
  let observedFirstResult = false;
  let timedOut = false;
  const started = performance.now();
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  function sendPrompt() {
    child.stdin.write(JSON.stringify({ type: "user", message: { role: "user",
      content: [{ type: "text", text: scenario.prompts[sent++] }] } }) + "\n");
  }
  createInterface({ input: child.stdout }).on("line", (line) => {
    let event;
    try { event = JSON.parse(line); } catch { return; }
    events.push(event);
    if (event.type === "assistant") {
      for (const item of event.message?.content ?? []) {
        if (item.type === "tool_use") calls.push({ id: item.id, turn: currentTurn + 1, name: item.name, input: item.input });
      }
    }
    if (event.type === "user") {
      for (const item of event.message?.content ?? []) {
        if (item.type !== "tool_result") continue;
        toolResults.set(item.tool_use_id, { isError: item.is_error, content: item.content });
        if (quick && item.tool_use_id === calls[0]?.id && !timedOut) {
          observedFirstResult = true;
          child.kill("SIGKILL");
        }
      }
    }
    if (event.type === "result") {
      currentTurn++;
      results.push({ text: event.result, failed: event.is_error, errors: event.errors });
      if (!event.is_error && sent < scenario.prompts.length) sendPrompt();
      else child.stdin.end();
    }
  });
  sendPrompt();
  const available_ms = quick ? Math.max(0, quickBudget_ms - process.uptime() * 1_000) : 105_000;
  const timer = setTimeout(() => {
    if (!observedFirstResult) timedOut = true;
    child.kill(quick ? "SIGKILL" : "SIGTERM");
  }, available_ms);
  const [code, signal] = await new Promise((resolve, reject) => {
    child.once("close", (...args) => resolve(args));
    child.once("error", reject);
  }).finally(() => clearTimeout(timer));
  await writeFile(join(cwd, scenario.name + ".jsonl"), events.map((event) => JSON.stringify(event)).join("\n") + "\n");
  if (stderr) await writeFile(join(cwd, scenario.name + ".stderr"), stderr);
  const init = events.find((event) => event.type === "system" && event.subtype === "init");
  const traceCalls = calls.map(({ id, name, input }) => ({
    tool: name.replace(/^mcp__openisd__/, ""), arguments: input,
    status: toolResults.has(id) ? "completed" : "incomplete", result: toolResults.get(id),
  }));
  const trace = summarizeToolTrace(traceCalls, scenario.expected);
  const prematureVolume = scenario.name === "ambiguous" && calls.some(({ turn, name, input }) =>
    turn === 1 && (!name.endsWith("__search_drivers") && (
      input?.volumeBasis || input?.candidates?.some((candidate) => candidate.volumeBasis) ||
      input?.searches?.some(({ template }) => template.volumeBasis) ||
      /__sweep$|__design_box$|__vent_port_length$/.test(name)
    )));
  const askedVolume = scenario.name !== "ambiguous" || (/(net|after displacement)/i.test(results[0]?.text ?? "") &&
    /(gross|total|before displacement)/i.test(results[0]?.text ?? "") && /\?/.test(results[0]?.text ?? ""));
  const arbitrarySize = traceCalls.some(({ tool, arguments: args }) =>
    tool === "search_drivers" && args?.nominalSize_cm !== undefined);
  const shortlistSearches = scenario.name === "shortlist"
    ? traceCalls.filter(({ tool }) => tool === "search_drivers") : [];
  const rankedFirst = scenario.name !== "shortlist" || (shortlistSearches.length === 1 &&
    rankedOnFirstSearch(shortlistSearches));
  const searchArgs = shortlistSearches[0]?.arguments;
  const shortlistMatched = !quick || (searchArgs?.manufacturer?.toLowerCase() === "dayton audio" &&
    searchArgs.Fs_hz?.max === 45 && searchArgs.Vas_m3?.max === 0.009 && trace.emptySearches === 0);
  const finished = quick ? observedFirstResult : code === 0 && results.length === scenario.prompts.length &&
    !results.some(({ failed }) => failed);
  const passed = finished && !timedOut && trace.firstRelevantSucceeded && !trace.failedCalls &&
    !prematureVolume && askedVolume && !arbitrarySize && rankedFirst && shortlistMatched;
  const summary = { name: scenario.name, outcome: timedOut ? "timeout" : passed ? "pass" : "fail",
    code, signal, elapsed_ms: Math.round(performance.now() - started),
    ...(quick ? { check: "first live tool result", processElapsed_ms: Math.round(process.uptime() * 1_000) } : {}),
    model: init?.model, servers: init?.mcp_servers, toolCalls: calls,
    ...trace, prematureVolume, askedVolume, arbitrarySize, rankedFirst, results, error: stderr.slice(0, 320) };
  await writeFile(join(cwd, scenario.name + ".summary.json"), JSON.stringify(summary, null, 2) + "\n");
  console.log(JSON.stringify({ ...summary, results: results.map(({ text, ...rest }) => ({ ...rest, text: text?.slice(0, 350) })) }));
  if (!passed) process.exitCode = 1;
}

try {
  for (let i = 0; i < selected.length; i += 3) await Promise.all(selected.slice(i, i + 3).map(run));
} finally {
  await worker.stop();
}

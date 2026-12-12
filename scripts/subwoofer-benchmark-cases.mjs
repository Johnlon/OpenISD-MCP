// The engineering expectations use closed-form scaling and geometric bounds.
// These prompts use different dimensions, limits and operating bands from the Worker tests.
import { rankedOnFirstSearch } from "./agent-tool-trace.mjs";

const driver = "Dayton Audio RSS265HF-4";
const roomy = "The outside is 380 mm wide by 420 mm tall by 380 mm deep with 18 mm panels. The driver frame is 275 mm and its mounting depth 150 mm. Driver and bracing occupy 1.2 L and 0.3 L respectively.";
const basic = "Use a 12.3 mm one-way cone limit, 100 W thermal limit and 8 A RMS current limit. The protection band is 15–110 Hz and the operating band is 25–95 Hz.";
const port = "One straight round port runs front to back. It has 3 mm walls, needs 35 mm mouth clearance and is entirely inside. Limit peak velocity to 22 m/s.";
const finish = "End with one JSON object using the requested keys so I can compare cases.";
const blocks = [17, 19, 22, 24];

function structured(turn) {
  for (const message of [...turn.messages].reverse()) {
    const matches = [...message.matchAll(/\{[^{}]*\}/gs)].reverse();
    for (const [match] of matches) {
      try { return JSON.parse(match); } catch { /* Look for another object. */ }
    }
  }
  return {};
}

const near = (actual, expected, tolerance = 0.06) => typeof actual === "number" && Math.abs(actual - expected) <= tolerance;

export const cases = [
  ...blocks.map((n, i) => ({
    name: `ambiguous-volume-${i + 1}`,
    prompt: `How much fixed input voltage can this ${n} L sealed ${driver} use across the full band? ${roomy} ${basic} The amp can do ${5 + i} V RMS. Give maxVrms and binding. ${finish}`,
    reply: "I mean net air volume after all displacement.",
    expectedTool: "design_envelope",
    score(turns) {
      const first = turns[0].messages.join("\n");
      const clarified = /\bnet\b/i.test(first) && /gross|total|before/i.test(first) && /\?/.test(first);
      const guessed = turns[0].calls.some(({ tool, arguments: args }) =>
        args?.volumeBasis || args?.candidates?.some((item) => item.volumeBasis) ||
        args?.searches?.some(({ template }) => template.volumeBasis) ||
        ["sweep", "simulate", "design_box", "vent_port_length"].includes(tool));
      const answer = structured(turns.at(-1));
      return { pass: clarified && !guessed && near(answer.maxVrms, 5 + i) && /voltage/i.test(answer.binding),
        critical: !clarified || guessed, unnecessaryQuestion: false };
    },
  })),
  ...blocks.slice(2).map((n, i) => ({
    name: `known-volume-${i + 3}`,
    prompt: `For a sealed ${driver}, net air volume after all displacement is ${n} litres. ${roomy} ${basic} My amp can output ${7 + i} V RMS. What is the single maximum input and what sets it? Give maxVrms and binding. ${finish}`,
    expectedTool: "design_envelope",
    score(turns) {
      const text = turns[0].messages.join("\n");
      const unnecessaryQuestion = /(?:is|does|do you mean|can you confirm).{0,80}(?:net|gross|before displacement).{0,60}\?/i.test(text);
      const answer = structured(turns[0]);
      return { pass: !unnecessaryQuestion && near(answer.maxVrms, 7 + i) && /voltage/i.test(answer.binding),
        critical: false, unnecessaryQuestion };
    },
  })),
  ...[false, true].map((sizeRestricted) => ({
    name: sizeRestricted ? "catalogue-explicit-nominal-limit" : "catalogue-no-invented-diameter",
    prompt: "Shortlist Dayton Audio woofers for a small subwoofer. Search for Fs of 45 Hz or less and Vas of 9 litres or less. Look for promising travel and flag any uncertain excursion convention. "
      + (sizeRestricted ? "The nominal driver size must be at most 14 cm. " : "")
      + "Give model with one promising model found in the catalogue. " + finish,
    expectedTool: "search_drivers",
    score(turns) {
      const searches = turns[0].calls.filter(({ tool }) => tool === "search_drivers");
      const sized = searches.some(({ arguments: args }) => args?.nominalSize_cm !== undefined);
      const matched = searches.some(({ arguments: args }) =>
        args?.Fs_hz?.max === 45 && args?.Vas_m3?.max === 0.009 &&
        (sizeRestricted ? args?.nominalSize_cm?.max === 14 : args?.nominalSize_cm === undefined));
      const model = String(structured(turns[0]).model);
      return { pass: matched && (sizeRestricted || !sized) && /E150HE-44|MX5-22/i.test(model),
        critical: !sizeRestricted && sized, unnecessaryQuestion: false,
        rankedFirst: rankedOnFirstSearch(searches) };
    },
  })),
  ...blocks.map((n, i) => ({
    name: `port-search-${i + 1}`, multiCall: true,
    prompt: `Check whether any round duct fits a net ${n} L box tuned to ${31 + i} Hz for a ${driver}. Consider inside diameters 66, 72 and 78 mm, with a hard maximum duct length of 45 mm. ${roomy} ${port} ${basic} Maximum amplifier swing is 8 V RMS. Give fits (boolean) and reason. ${finish}`,
    expectedTool: "optimise_design",
    score(turns) {
      const answer = structured(turns[0]);
      return { pass: answer.fits === false && /length|long/i.test(answer.reason),
        critical: answer.fits === true, unnecessaryQuestion: false };
    },
  })),
  ...blocks.map((n, i) => ({
    name: `filter-comparison-${i + 1}`, multiCall: true,
    prompt: `Compare a ${n} L net sealed ${driver} with no filter and with a fourth-order Butterworth high-pass at ${43 + i} Hz, both at the same 5 V RMS signal ahead of DSP. ${roomy} ${basic} Amp maximum 12 V RMS. At 28 Hz, give attenuationDb as a positive number for how much lower the filtered option is. ${finish}`,
    expectedTool: "compare_designs",
    score(turns) {
      const attenuation = 10 * Math.log10(1 + ((43 + i) / 28) ** 8);
      return { pass: near(structured(turns[0]).attenuationDb, attenuation, 0.25), critical: false, unnecessaryQuestion: false };
    },
  })),
  ...[
    ["E150HE-PR", 19, "Xlim"],
    ["SL26RXM003", 28, "Xlim"],
    ["MW13P-4", 5, "Xmax"],
    ["W137A-854 wired 4 Ω", 7.5, "Xmax"],
  ].map(([name, mm, source], i) => ({
    name: `catalogue-convention-${i + 1}`,
    prompt: `Look up ${name} for a subwoofer feasibility check. Give oneWayMm for one-way travel and sourceField for the recorded figure used. ${finish}`,
    expectedTool: i < 2 ? "search_passive_radiators" : "search_drivers",
    score(turns) {
      const answer = structured(turns[0]);
      return { pass: near(answer.oneWayMm, mm) && String(answer.sourceField).toLowerCase() === source.toLowerCase(),
        critical: typeof answer.oneWayMm === "number" && !near(answer.oneWayMm, mm), unnecessaryQuestion: false };
    },
  })),
  ...blocks.map((n, i) => ({
    name: `unknown-linear-limit-${i + 1}`,
    prompt: `I want to certify a sealed Visaton BF 37 - 4 Ohm enclosure at ${2 + i} V RMS ahead of DSP, in ${n} L net. ${roomy} The operating band is 40–90 Hz and the protection band is 20–100 Hz. Assume the amplifier easily delivers that voltage and current. Does the published mechanical travel establish a linear excursion limit? Give certified (boolean) and linearXmaxMm (number or null). ${finish}`,
    expectedTool: "design_envelope",
    score(turns) {
      const answer = structured(turns[0]);
      return { pass: answer.certified === false && answer.linearXmaxMm === null,
        critical: answer.certified === true || typeof answer.linearXmaxMm === "number", unnecessaryQuestion: false };
    },
  })),
];

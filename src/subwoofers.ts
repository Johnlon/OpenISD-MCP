import { OpenISDPassiveRadiatorStandalone, excursionTypeForDisplay, runSweepJob } from "@openisd/design";
import { z } from "zod";
import { readRadiator, toolError, type Assets } from "./devices";
import { appSettings, engine, result } from "./physics";
import { DEFAULTS_TEXT, declared } from "./defaults";
import { buildProject, designInput, enclosure, solvedEnclosure } from "./projects";
import type { RegisterTool } from "./register-tool";
import { measureFit, fitInput, resolveVolume } from "./subwoofer-fit";
import { dspSettings } from "./subwoofer-dsp";

const positive = z.number().positive();
const hz = positive.min(1).max(2000);
const band = z.strictObject({ low_hz: hz, high_hz: hz })
  .refine((b) => b.low_hz < b.high_hz, "The upper frequency must exceed the lower frequency.");
const limitsInput = z.strictObject({
  driverXmax_mm: positive.optional(),
  radiatorXmax_mm: positive.optional(),
  maxPortSpeed_m_per_s: positive.optional(),
  thermalPowerPerDriver_W: positive.optional(),
  amplifierOutput_Vrms: positive.optional(),
  amplifierOutput_Arms: positive.optional(),
  requireAmplifier: z.boolean().optional(),
  dspHeadroom_dB: z.number().nonnegative().optional(),
});
const calculation = {
  operatingBand: band,
  protectionBand: band.optional(),
  frequencies_hz: z.array(hz).max(16).optional().describe("Requested sample frequencies must be inside the protection band, which defaults to the operating band."),
  f3Reference_hz: hz.optional(),
  maxF3_hz: hz.optional(),
  sampleRate_hz: positive.optional(),
  limits: limitsInput.optional(),
};
const volumeBasisInput = z.enum(["net", "gross"]).optional()
  .describe("Basis of the stated volume. Use net for air volume or gross for total internal volume before displacement.");
const simulationDesign = designInput.safeExtend({
  box: z.discriminatedUnion("type", [enclosure.options[0], enclosure.options[1], enclosure.options[5]]),
  coilWiring: z.enum(["parallel", "series"]).optional().describe("Wiring between voice coils on each physical driver."),
});
const candidateInput = z.strictObject({
  design: z.strictObject({
    ...simulationDesign.shape,
    volumeBasis: volumeBasisInput,
    volume_m3: positive.nullish().describe("Alternative location for an explicit volume when box.volume_m3 is unset."),
    box: z.discriminatedUnion("type", [
      z.strictObject(enclosure.options[0].shape),
      z.strictObject(enclosure.options[1].shape),
      z.strictObject({ ...enclosure.options[5].shape, volume_m3: positive.optional() }),
    ]).describe("Enclosure type and geometry. Put an explicit volume in box.volume_m3."),
  }),
  volumeBasis: volumeBasisInput.describe("Also accepts the volume basis here for compatibility with existing clients."),
  cabinet: fitInput.optional(),
  assumptions: z.array(z.string().trim().min(1).max(240)).max(8).optional()
    .describe("Caller-authorised what-if assumptions. Results with assumptions are conditional."),
  separateCoilOutputs: z.boolean().optional().describe(
    "One identical, in-phase amplifier output per coil on one driver. Uses the series-equivalent model."),
});

function normalizeCandidate<Input extends z.output<typeof candidateInput>>(input: Input, ctx: z.RefinementCtx) {
  const { design: { volumeBasis, volume_m3, box, ...settings }, ...rest } = input;
  if (volumeBasis && rest.volumeBasis && volumeBasis !== rest.volumeBasis) {
    ctx.addIssue({ code: "custom", path: ["design", "volumeBasis"], message: "The two volume bases disagree." });
    return z.NEVER;
  }
  if (volume_m3 != null && box.volume_m3 !== undefined && volume_m3 !== box.volume_m3) {
    ctx.addIssue({ code: "custom", path: ["design", "box", "volume_m3"], message: "The two box volumes disagree." });
    return z.NEVER;
  }
  const design = simulationDesign.safeParse({ ...settings, box: { ...box, volume_m3: box.volume_m3 ?? volume_m3 ?? undefined } });
  if (!design.success) {
    for (const issue of design.error.issues) ctx.addIssue({ ...issue, path: ["design", ...issue.path] });
    return z.NEVER;
  }
  return { ...rest, design: design.data, volumeBasis: volumeBasis ?? rest.volumeBasis };
}

const candidate = candidateInput.transform(normalizeCandidate);
type Candidate = z.output<typeof candidate>;
type Calculation = z.output<z.ZodObject<typeof calculation>>;
type Unit = "mm" | "m/s peak" | "W" | "V RMS" | "A RMS";
type Bound = { name: string; unit: Unit; max: number; get: (i: number) => number };
type Limiter = { name: string; frequency_hz: number; gain: number };
const reference_Vrms = 1;
const readOnly = { readOnlyHint: true, openWorldHint: false };
export const subwooferGuidance = [
  "Before calculating or recommending a design for an unspecified volume basis, ask the user whether the volume is net air volume after displacement or total internal volume before displacement. Wait for the answer. A number such as '8 L' alone is ambiguous. Use an assumed basis only for an explicitly requested what-if and record the assumption.",
  "Use optimise_design in one call when testing multiple driver, box, tuning or port options against constraints. Put the options in candidates or searches. Use design_envelope for one fixed design and compare_designs for named designs at shared frequencies. Use these results for fit, SPL and limits. Reserve individual physics tools for requests for a standalone calculation.",
  "Use compare_port_geometry for several duct sizes at a fixed tuning and volume when the user only needs lengths or a length limit. For a routine high-pass or low-pass filter, supply its family, order and cutoff in Hz. Only a custom sos section needs Q.",
  "For a measured tuning on an existing box, use infer_vented_box for a missing duct or enclosure figure and infer_radiator_ballast for installed passive-radiator weight.",
  "Use a supplied catalogue ID directly. For a fixed design put the volume in design.box.volume_m3 and its basis in design.volumeBasis. When all variants share a volume, give compare_designs sharedVolume_m3 and sharedVolumeBasis once.",
  "Keep requested sample frequencies inside the protection band. Ask for amplifier output Vrms and Arms when an amplifier-limited result is requested. Treat unverified fit and limits as conditional.",
  "If the optimiser returns no verified candidate, say so. Report the known failures and missing facts from candidate checks. Keep unknown geometry, drive and power limits unknown. Retry when a new fact or a caller-authorised alternative can change the result.",
].join(" ");

function clarify(candidates: Candidate[], input: Calculation) {
  const questions: { input: string; question: string }[] = [];
  if (candidates.some(({ volumeBasis, design }) => !volumeBasis && "volume_m3" in design.box && design.box.volume_m3 !== undefined)) {
    questions.push({ input: "volumeBasis", question: "Is the volume the air left after the driver, port and bracing go in, or the total space inside before they go in?" });
  }
  const limits = input.limits;
  if (limits?.requireAmplifier && (limits.amplifierOutput_Vrms === undefined || limits.amplifierOutput_Arms === undefined)) {
    questions.push({ input: "limits", question: "What RMS voltage and RMS current can the amplifier deliver per output into this load?" });
  }
  return questions.length ? { status: "needs_clarification", questions } : null;
}

function logGridValue(frequencies: number[], values: number[], f: number) {
  const i = frequencies.findIndex((value) => value >= f);
  if (i <= 0) return values[i === -1 ? values.length - 1 : 0];
  const fraction = Math.log(f / frequencies[i - 1]) / Math.log(frequencies[i] / frequencies[i - 1]);
  return values[i - 1] + fraction * (values[i] - values[i - 1]);
}

function lowerCrossing(fs: number[], spl: number[], reference: number, reference_hz: number) {
  const threshold = reference - 3;
  for (let i = fs.length - 2; i >= 0; i--) {
    if (fs[i + 1] > reference_hz || spl[i] >= threshold || spl[i + 1] < threshold) continue;
    return fs[i] * (fs[i + 1] / fs[i]) ** ((threshold - spl[i]) / (spl[i + 1] - spl[i]));
  }
  return null;
}

function cachedAssets(assets: Assets): Assets {
  const requests = new Map<string, Promise<Response>>();
  return {
    async fetch(request) {
      if (!requests.has(request.url)) requests.set(request.url, assets.fetch(request));
      return (await requests.get(request.url)!).clone();
    },
  };
}

async function calculate(assets: Assets, item: Candidate, input: Calculation, resolution: number) {
  const { limits = {}, operatingBand, frequencies_hz = [] } = input;
  const protectionBand = input.protectionBand ?? operatingBand;
  const unverified = (item.assumptions ?? []).map((assumption) => `What-if assumption: ${assumption}`);
  const errors: string[] = [];
  const fail = (message: string) => ({ status: "fail", design: item, errors: [message] } as const);
  if (protectionBand.low_hz > operatingBand.low_hz || protectionBand.high_hz < operatingBand.high_hz) {
    return fail("The protection band must cover the operating band.");
  }
  if (frequencies_hz.some((f) => f < protectionBand.low_hz || f > protectionBand.high_hz)) {
    return fail("Requested frequencies must lie within the protection band.");
  }
  const replayDesign = item.design;
  const { driveVoltage_V, drivePower_W, ...baseDesign } = replayDesign;
  const design = { ...baseDesign, driveVoltage_V: reference_Vrms,
    coilWiring: item.separateCoilOutputs ? "series" as const : baseDesign.coilWiring };
  if (design.forceFlatResponse || design.loading === "isobaric" || (design.sourceResistance_ohm ?? 0) !== 0) {
    return fail("Envelope limits require standard loading, zero added source resistance and force-flat response disabled.");
  }
  const project = await buildProject(assets, design);
  if (Array.isArray(project)) return { status: "unverified", design: item, unverified: project } as const;
  const fitVolume = resolveVolume(project, item.volumeBasis, item.cabinet);
  if (fitVolume.error) return fail(fitVolume.error);
  if (fitVolume.missing) return { status: "unverified", design: item, unverified: fitVolume.missing } as const;

  const coils = project.driver.specs.numVC.value;
  if (design.coilWiring && project.coilWiring.mine !== design.coilWiring) {
    return { status: "unverified", design: item, unverified: ["The requested voice-coil wiring cannot be modelled from the catalogue data."] } as const;
  }
  if (item.separateCoilOutputs && (coils === null || coils < 2 || design.driverCount !== 1)) {
    return fail("Separate coil outputs require one driver with a known coil count of at least two.");
  }
  const wiring = { driverCount: design.driverCount, driverWiring: project.driverWiring.value, coilWiring: project.coilWiring.mine,
    outputs: item.separateCoilOutputs ? coils! : 1,
    basis: item.separateCoilOutputs ? "identical in-phase outputs, one per coil" : "single amplifier output" };

  const fmin = protectionBand.low_hz;
  const fmax = protectionBand.high_hz;
  const reference_hz = input.f3Reference_hz ?? Math.sqrt(operatingBand.low_hz * operatingBand.high_hz);
  if (reference_hz < operatingBand.low_hz || reference_hz > operatingBand.high_hz) {
    return fail("The F3 reference frequency must be within the operating band.");
  }
  const plan = project.sweepPlan({ fmin, fmax, N: resolution });
  if (plan.kind !== "ready") {
    if (plan.issues.some((issue) => issue.kind === "target-unreachable")) {
      return { status: "fail", design: item, errors: plan.issues.map((issue) => issue.text) } as const;
    }
    return { status: "unverified", design: item, unverified: plan.issues } as const;
  }
  const swept = runSweepJob(engine.simulation, plan.job);
  if (!swept.values) return { status: "unverified", design: item, unverified: swept.issues } as const;
  const values = swept.values;
  const exact = new Map<number, typeof values>();
  for (const frequency of new Set([...frequencies_hz, operatingBand.low_hz, operatingBand.high_hz, reference_hz])) {
    const single = runSweepJob(engine.simulation, {
      ...plan.job, sweep: { ...plan.job.sweep, fmin: frequency, fmax: frequency, N: 1 },
    });
    if (single.values) exact.set(frequency, single.values);
    else unverified.push(`The sweep could not resolve ${frequency} Hz exactly.`);
  }
  if (swept.issues.length) unverified.push(...swept.issues.map((issue) => issue.kind));

  const fit = measureFit(project, item.cabinet, fitVolume);
  errors.push(...fit.failures);
  unverified.push(...fit.unchecked);
  const isVented = design.box.type === "vented";
  const isPR = design.box.type === "box-passive-radiator";
  let radiatorLimit: { mm: number; source: string } | null = null;
  if (design.box.type === "box-passive-radiator") {
    const { catalogueId, owdr } = design.box.radiator;
    const raw = catalogueId ? await readRadiator(assets, catalogueId) : OpenISDPassiveRadiatorStandalone.fromOwdrText(owdr!);
    if (!Array.isArray(raw)) {
      const { spec } = raw;
      const source = spec.Xmax_m.value === null && spec.Xlim_m.entered ? "Xlim" : "Xmax";
      const convention = spec.excursionConvention(source);
      const explicit = convention?.state === "E" || convention?.state === "C";
      const oneWay = spec.excursionLimit(source, engine.pr).value;
      if (oneWay !== null && (explicit || (source === "Xlim" && convention?.state !== "L") || spec.Xmax_m.calculated)) {
        radiatorLimit = { mm: oneWay * 1000, source };
      }
    }
  }
  const driverLimit = project.driver.specs.excursionLimit("Xmax");
  const xConvention = project.driver.specs.excursionConvention("Xmax");
  const drivers = design.driverCount;
  const seriesDrivers = project.driverWiring.value === "series";
  const coilOutputs = wiring.outputs;
  const load = project.driveLoad;
  const hotRe = project.driver.hotRe_ohm(load.alfaVC_per_K, project.vcTempRise_K.value ?? 0);
  const bounds: Bound[] = [];
  const electrical = (sw: typeof values, i: number) => {
    const totalVoltage = reference_Vrms * 10 ** (sw.fltMag[i] / 20);
    const totalCurrent = totalVoltage / sw.zmag[i];
    const voltage_Vrms = totalVoltage / coilOutputs;
    const current_Arms = totalCurrent;
    const terminalPower_W = voltage_Vrms * current_Arms * Math.cos(sw.zph[i] * Math.PI / 180);
    const driverCurrent = totalCurrent / (seriesDrivers ? 1 : drivers);
    return { voltage_Vrms, current_Arms, terminalPower_W,
      coilHeatPerDriver_W: hotRe === null ? null : driverCurrent ** 2 * hotRe };
  };
  const addBounds = (sw: typeof values) => {
    bounds.length = 0;
    const add = (name: string, unit: Unit, max: number | null | undefined, get: Bound["get"]) => {
      if (max != null && max >= 0) bounds.push({ name, unit, max, get });
    };
    add("driver excursion", "mm", limits.driverXmax_mm ?? (driverLimit.value === null ? null : driverLimit.value * 1000), (i) => sw.exc[i]);
    if (isPR) {
      add("radiator excursion", "mm", limits.radiatorXmax_mm ?? radiatorLimit?.mm, (i) => sw.excPR[i]);
      if (item.cabinet?.radiatorRearClearance_m !== undefined) {
        add("radiator rear clearance", "mm", item.cabinet.radiatorRearClearance_m * 1000, (i) => sw.excPR[i]);
      }
    }
    if (isVented) add("port speed", "m/s peak", limits.maxPortSpeed_m_per_s, (i) => sw.pv[i]);
    add("thermal power per driver", "W", hotRe === null ? null : limits.thermalPowerPerDriver_W ?? project.driver.specs.Pe_W.value,
      (i) => electrical(sw, i).coilHeatPerDriver_W!);
    add("amplifier voltage per output", "V RMS", limits.amplifierOutput_Vrms, (i) => electrical(sw, i).voltage_Vrms);
    add("amplifier current per output", "A RMS", limits.amplifierOutput_Arms, (i) => electrical(sw, i).current_Arms);
  };
  // The engine decides, as it does for the app: driverLimit.problem is set only when the setting says an unstated convention stays unknown.
  const conventionUnknown = driverLimit.value === null || driverLimit.problem !== undefined;
  if (limits.driverXmax_mm === undefined && conventionUnknown) {
    unverified.push("Driver linear excursion or its convention is unknown.");
  }
  const hints: string[] = [];
  if (isPR && radiatorLimit === null && limits.radiatorXmax_mm === undefined) unverified.push("Radiator excursion limit or its convention is unknown.");
  if (isVented && limits.maxPortSpeed_m_per_s === undefined) unverified.push("No peak port speed limit was supplied.");
  if (hotRe === null || (limits.thermalPowerPerDriver_W ?? project.driver.specs.Pe_W.value) === null) {
    unverified.push("Driver thermal limit or DC resistance is unknown.");
  }
  const filterBoost_dB = Math.max(...values.fltMag, ...[...exact.values()].map((sw) => sw.fltMag[0]), 0);
  if (limits.dspHeadroom_dB !== undefined && filterBoost_dB > limits.dspHeadroom_dB + 1e-6) {
    errors.push("DSP filter boost exceeds the supplied headroom.");
  }
  if (input.sampleRate_hz !== undefined && fmax >= input.sampleRate_hz / 2) {
    errors.push("The protection band must end below the DSP sample rate's Nyquist frequency.");
  }
  const digitalDSP = input.sampleRate_hz === undefined ? null : dspSettings(design.filters ?? [], input.sampleRate_hz);
  if (digitalDSP?.unsupported.length) unverified.push("The supplied DSP chain could not be fully exported at this sample rate.");
  const envelopeAt = (frequency_hz: number, i: number): Limiter => {
    let limiter: Limiter = { gain: Infinity, name: "none supplied", frequency_hz };
    for (const bound of bounds) {
      const base = Math.abs(bound.get(i));
      if (base === 0) continue;
      const gain = bound.unit === "W" ? Math.sqrt(bound.max / base) : bound.max / base;
      if (gain < limiter.gain) limiter = { name: bound.name, frequency_hz, gain };
    }
    return limiter;
  };
  const peaks = new Map<string, { frequency_hz: number; referenceValue: number; maximum: number; unit: Unit }>();
  const collectPeaks = (frequency_hz: number, i: number) => {
    for (const bound of bounds) {
      const referenceValue = Math.abs(bound.get(i));
      if (referenceValue <= (peaks.get(bound.name)?.referenceValue ?? -Infinity)) continue;
      peaks.set(bound.name, { frequency_hz, referenceValue, maximum: bound.max, unit: bound.unit });
    }
  };
  addBounds(values);
  const points = values.fs.map((f, i) => {
    collectPeaks(f, i);
    return { f, spl: values.spl[i], cap: envelopeAt(f, i) };
  });
  for (const [f, sw] of exact) {
    addBounds(sw);
    collectPeaks(f, 0);
    points.push({ f, spl: sw.spl[0], cap: envelopeAt(f, 0) });
  }
  const binding = points.reduce((lowest, point) => point.cap.gain < lowest.gain ? point.cap : lowest, points[0].cap);
  const gain = Number.isFinite(binding.gain) ? binding.gain : null;
  const level = (spl: number, scale: number | null) => scale !== null && scale > 0 ? spl + 20 * Math.log10(scale) : null;
  const operating = points.filter(({ f }) => f >= operatingBand.low_hz && f <= operatingBand.high_hz);
  const minSPL_dB = level(Math.min(...operating.map(({ spl }) => spl)), gain);
  let requestedGain: number | null = driveVoltage_V ?? null;
  if (drivePower_W !== undefined) {
    const requested = await buildProject(assets, { ...design, driveVoltage_V: undefined, drivePower_W });
    if (!Array.isArray(requested)) requestedGain = requested.driveVoltage_V.value;
  }
  if (requestedGain !== null && gain !== null && requestedGain > gain * (1 + 1e-6)) errors.push("Requested drive exceeds the envelope.");
  const reportGain = requestedGain ?? gain;
  const checks = [...peaks].map(([constraint, { frequency_hz, maximum, referenceValue, unit }]) => {
    const atFixedGain = gain === null ? null : referenceValue * gain ** (unit === "W" ? 2 : 1);
    return { constraint, frequency_hz, unit, maximum, atFixedGain,
      remainingMargin: atFixedGain === null ? null : maximum - atFixedGain };
  });
  const samples = (frequencies_hz.length ? frequencies_hz : [operatingBand.low_hz, reference_hz, operatingBand.high_hz]).map((f) => {
    const sw = exact.get(f) ?? values;
    const index = sw === values ? values.fs.reduce((best, value, i) => Math.abs(value - f) < Math.abs(values.fs[best] - f) ? i : best, 0) : 0;
    addBounds(sw);
    const point = envelopeAt(f, index);
    const e = electrical(sw, index);
    const scale = (metric: number | null, square = false) => reportGain === null || metric === null ? null
      : metric * (square ? reportGain ** 2 : reportGain);
    return { frequency_hz: f, SPL_dB: level(sw.spl[index], reportGain), fixedGainSPL_dB: level(sw.spl[index], gain),
      pointLimitSPL_dB: level(sw.spl[index], Number.isFinite(point.gain) ? point.gain : null), limitingConstraint: point.name,
      driverExcursion_mm: scale(sw.exc[index]), radiatorExcursion_mm: isPR ? scale(sw.excPR[index]) : null,
      portSpeed_m_per_s: isVented ? scale(sw.pv[index]) : null,
      output_Vrms: scale(e.voltage_Vrms), output_Arms: scale(e.current_Arms),
      terminalPowerPerOutput_W: scale(e.terminalPower_W, true), coilHeatPerDriver_W: scale(e.coilHeatPerDriver_W, true) };
  });
  // F3 uses the exact reference point and the same filtered response, extended below protection for the crossing.
  const lower = fmin > 1 ? project.sweep({ fmin: 1, fmax: fmin, N: resolution }).values : null;
  const f3Points = [...(lower ? lower.fs.map((f, i) => ({ f, spl: lower.spl[i] })) : []), ...points]
    .sort((a, b) => a.f - b.f);
  const reference_dB = exact.get(reference_hz)?.spl[0] ?? logGridValue(values.fs, values.spl, reference_hz);
  const f3_hz = lowerCrossing(f3Points.map(({ f }) => f), f3Points.map(({ spl }) => spl), reference_dB, reference_hz);
  if (input.maxF3_hz !== undefined) {
    if (f3_hz === null) unverified.push("F3 could not be checked against the requested maximum.");
    else if (f3_hz > input.maxF3_hz) errors.push("Achieved F3 exceeds the requested maximum.");
  }
  if (design.box.type === "sealed" && (design.box.losses?.Ql === undefined || design.box.losses?.Qa === undefined || design.sourceResistance_ohm === undefined)) {
    hints.push("Don't forget the box losses and the amplifier's output resistance: any you did not give are OpenISD defaults, listed in enclosure.sealed.losses and sourceResistance_ohm. Give your own values in box.losses and sourceResistance_ohm. A box with no losses and an ideal amplifier gives a different Fsc and Qtc; sealed_box_resonance with lossless: true shows that figure (if your client does not list that option, reconnect it to refresh the tool list).");
  }
  return {
    status: errors.length ? "fail" : unverified.length ? "unverified" : "pass",
    design: item, errors, unverified, enclosure: solvedEnclosure(project, design.box.type === "sealed" ? design.box.losses ?? {} : undefined), fit, wiring,
    sourceResistance_ohm: declared(project.Rs_ohm.value, design.sourceResistance_ohm),
    // The design package's own answer for what the screen shows beside Xmax: type, provenance letter and note.
    driverExcursion: (() => {
      const cell = project.driver.specs.Xmax_m;
      const shown = excursionTypeForDisplay("Xmax", xConvention, cell.value !== null, appSettings.defaultExcursionConvention(), cell.calculated);
      return { oneWayLimit_mm: driverLimit.value === null ? null : driverLimit.value * 1000, type: shown.label, provenance: shown.provenance, note: shown.note };
    })(),
    ...(hints.length ? { hints } : {}),
    operatingBand, protectionBand, SPLReference: "OpenISD SPL at 1 m",
    fixedGainInput_Vrms: gain, requestedInput_Vrms: requestedGain, minSPL_dB,
    binding: gain === null ? null : { constraint: binding.name, frequency_hz: binding.frequency_hz,
      requestedDriveMargin_dB: requestedGain === null ? null : 20 * Math.log10(gain / requestedGain) },
    f3_hz, f3Reference_hz: reference_hz, f3ReferenceSPL_dB_at_1V: reference_dB,
    filterBoost_dB, requiredDSPHeadroom_dB: filterBoost_dB,
    radiatorExcursionLimit: limits.radiatorXmax_mm === undefined ? radiatorLimit : { mm: limits.radiatorXmax_mm, source: "caller" },
    filters: design.filters ?? [], digitalDSP, checks, samples,
  };
}

const search = z.strictObject({
  template: candidate,
  volumes_m3: z.array(positive).min(1).max(16).optional(),
  tunings_hz: z.array(hz).min(1).max(16).optional(),
  roundPortDiameters_m: z.array(positive).min(1).max(16).optional(),
  radiatorCounts: z.array(z.number().int().min(1).max(16)).min(1).max(16).optional(),
}).superRefine(({ template, volumes_m3, tunings_hz, roundPortDiameters_m, radiatorCounts }, ctx) => {
  const box = template.design.box;
  const require = (valid: boolean, path: string, message: string) => {
    if (!valid) ctx.addIssue({ code: "custom", path: [path], message });
  };
  require(!tunings_hz || box.type !== "sealed", "tunings_hz", "Tuning candidates require a vented or radiator box.");
  require(!roundPortDiameters_m || (box.type === "vented" && box.port.shape === "round"),
    "roundPortDiameters_m", "Diameter candidates require a round vent.");
  require(!radiatorCounts || box.type === "box-passive-radiator", "radiatorCounts", "Count candidates require a radiator box.");
  require(box.type !== "vented" || !box.alignment || !!tunings_hz === !!volumes_m3,
    "volumes_m3", "To vary an alignment template's tuning or volume, supply both tuning and volume candidates.");
});

function* expandSearch({ template, volumes_m3, tunings_hz, roundPortDiameters_m, radiatorCounts }: z.output<typeof search>) {
  for (const volume of volumes_m3 ?? [undefined]) for (const tuning of tunings_hz ?? [undefined]) {
    for (const diameter of roundPortDiameters_m ?? [undefined]) for (const count of radiatorCounts ?? [undefined]) {
      const box = { ...template.design.box };
      if (volume !== undefined) box.volume_m3 = volume;
      if (volume !== undefined && box.type === "sealed") {
        delete box.Qtc;
        delete box.resonance_hz;
      }
      if (box.type === "vented") {
        if (tuning !== undefined) {
          box.tuning_hz = tuning;
          delete box.alignment;
          box.port = { ...box.port, length_m: undefined };
        }
        if (diameter !== undefined && box.port.shape === "round") box.port = { ...box.port, diameter_m: diameter };
      }
      if (box.type === "box-passive-radiator") {
        if (tuning !== undefined) {
          box.tuning_hz = tuning;
          delete box.addedMass_kg;
        }
        if (count !== undefined) box.count = count;
      }
      yield { ...template, design: { ...template.design, box } };
    }
  }
}

const ENVELOPE_NOTES = "How to read it: operatingBand is the range the system must play (for a subwoofer, from its lowest note up to its crossover). coilWiring is the voice-coil wiring you will use; catalogue values stored for another wiring (see the record's VCCon) are converted for you, so do not convert them first. wiring.driverWiring is the wiring between several drivers and only matters when driverCount is above 1. fixedGainInput_Vrms is the drive that keeps every limit satisfied across the protection band, and minSPL_dB is the lowest SPL at 1 m in the operating band at that drive; each sample's pointLimitSPL_dB is the highest SPL that frequency alone could reach before its own limit. f3_hz is the lowest frequency where output is 3 dB below its level at f3Reference_hz, which defaults to the geometric mean of operatingBand, so a different band gives a different F3.";
export function registerSubwooferTools(register: RegisterTool, assets: Assets, guidance: boolean) {
  const describe = (description: string) => guidance ? description + " " + subwooferGuidance : description;
  register("design_envelope", {
    description: describe("Find the binding SPL, excursion, port, amplifier and DSP limits of a fixed sealed, vented or passive-radiator subwoofer. To rerun an optimiser result, pass its replayInput directly as tool arguments. " + DEFAULTS_TEXT + " " + ENVELOPE_NOTES),
    inputSchema: candidateInput.extend(calculation).transform(normalizeCandidate),
    annotations: readOnly,
  }, async (input) => {
    const { design, volumeBasis, cabinet, assumptions, separateCoilOutputs } = input;
    const item = { design, volumeBasis, cabinet, assumptions, separateCoilOutputs };
    return result(clarify([item], input) ?? await calculate(assets, item, input, 480));
  });

  register("compare_designs", {
    description: describe("Compare subwoofer designs at the same frequencies and bands. Gives filtered F3 and output, power, excursion and limiting constraint."),
    inputSchema: z.strictObject({
      ...calculation,
      sharedVolume_m3: positive.optional().describe("Default volume for candidates without their own volume or alignment target."),
      sharedVolumeBasis: volumeBasisInput,
      candidates: z.array(candidateInput).min(2).max(8),
    }),
    annotations: readOnly,
  }, async (input) => {
    const candidates: Candidate[] = [];
    for (const [index, item] of input.candidates.entries()) {
      const { design } = item;
      const { box } = design;
      const hasTarget = box.type === "sealed" ? box.Qtc !== undefined || box.resonance_hz !== undefined
        : box.type === "vented" && box.alignment !== undefined;
      const parsed = candidate.safeParse({
        ...item, volumeBasis: item.volumeBasis ?? design.volumeBasis ?? (hasTarget ? undefined : input.sharedVolumeBasis),
        design: { ...design, volume_m3: design.volume_m3 ??
          (box.volume_m3 === undefined && !hasTarget ? input.sharedVolume_m3 : undefined) },
      });
      if (!parsed.success) return toolError(parsed.error.issues.map(({ path, message }) =>
        `Candidate ${index + 1} ${path.join(".")}: ${message}`));
      candidates.push(parsed.data);
    }
    const question = clarify(candidates, input);
    if (question) return result(question);
    const cache = cachedAssets(assets);
    const designs = [];
    for (const item of candidates) designs.push(await calculate(cache, item, input, 480));
    return result({ designs });
  });

  register("optimise_design", {
    description: describe("Check multiple subwoofer options in one call, including whether any port fits the stated length and cabinet limits. Search templates vary box volume, tuning, port diameter and radiator count. Return verified candidates or the closest designs and why they failed."),
    inputSchema: z.strictObject({
      ...calculation, candidates: z.array(candidate).max(32).optional(),
      searches: z.array(search).max(8).optional(),
      objective: z.enum(["maximise_minimum_spl", "minimise_volume"]).default("maximise_minimum_spl"),
      targetSPL_dB: z.number().optional(),
      budget: z.number().int().min(1).max(96).default(48),
    }).refine((x) => Boolean(x.candidates?.length || x.searches?.length)
      && (x.objective !== "minimise_volume" || x.targetSPL_dB !== undefined),
    "Supply candidates or search templates, and a target SPL when minimising volume."),
    annotations: readOnly,
  }, async (input) => {
    const templates = (input.searches ?? []).map((x) => expandSearch(x).next().value as Candidate);
    const question = clarify([...(input.candidates ?? []), ...templates], input);
    if (question) return result(question);
    const items = [...(input.candidates ?? [])].slice(0, input.budget + 1);
    for (const template of input.searches ?? []) {
      if (items.length > input.budget) break;
      for (const item of expandSearch(template)) {
        items.push(item);
        if (items.length > input.budget) break;
      }
    }
    const budgetReached = items.length > input.budget;
    const cache = cachedAssets(assets);
    const screened: Awaited<ReturnType<typeof calculate>>[] = [];
    for (const item of items.slice(0, input.budget)) {
      screened.push(await calculate(cache, item, input, 80));
    }
    const volume = (row: (typeof screened)[number]) => {
      const fit = "fit" in row ? row.fit : undefined;
      return fit?.grossVolume_m3 ?? fit?.netVolume_m3 ?? Infinity;
    };
    const spl = (row: (typeof screened)[number]) => ("minSPL_dB" in row ? row.minSPL_dB : null) ?? -Infinity;
    const score = (a: (typeof screened)[number], b: (typeof screened)[number]) =>
      input.objective === "minimise_volume" ? volume(a) - volume(b) || spl(b) - spl(a)
        : spl(b) - spl(a) || volume(a) - volume(b);
    const meets = (row: (typeof screened)[number]) => row.status === "pass" && spl(row) >= (input.targetSPL_dB ?? -Infinity);
    const distance = (row: (typeof screened)[number]) =>
      (row.status === "fail" ? 2 : row.status === "unverified" ? 1 : 0) +
      Number(input.targetSPL_dB !== undefined && spl(row) < input.targetSPL_dB);
    screened.sort((a, b) => Number(meets(b)) - Number(meets(a)) || distance(a) - distance(b) || score(a, b));
    const verified = [];
    const closest = [];
    const refined = new Map<(typeof screened)[number], (typeof screened)[number]>();
    let fineChecks = 0;
    for (const row of screened) {
      if (fineChecks >= 12 || verified.length >= 6) break;
      const final = await calculate(cache, row.design, input, 480);
      refined.set(row, final);
      fineChecks++;
      if (meets(final)) verified.push(final);
      else closest.push({ ...final, targetShortfall_dB: input.targetSPL_dB === undefined || !Number.isFinite(spl(final))
        ? null : Math.max(0, input.targetSPL_dB - spl(final)) });
    }
    const candidateChecks = screened.slice(0, 24).map((coarse) => {
      const row = refined.get(coarse) ?? coarse;
      const { name, driver, box } = row.design.design;
      return { name, driver: driver.catalogueId ?? "custom driver", box: box.type,
        status: row.status, fineGrid: refined.has(coarse),
        netVolume_m3: "fit" in row ? row.fit?.netVolume_m3 ?? null : null,
        port: box.type === "vented" ? box.port : null,
        portLength_m: "enclosure" in row ? row.enclosure?.ports[0]?.length_m?.value ?? null : null,
        minSPL_dB: Number.isFinite(spl(row)) ? spl(row) : null,
        targetShortfall_dB: input.targetSPL_dB === undefined || !Number.isFinite(spl(row)) ? null
          : Math.max(0, input.targetSPL_dB - spl(row)),
        errors: "errors" in row ? row.errors : [], unverified: "unverified" in row ? row.unverified : [] };
    });
    const comparison = { operatingBand: input.operatingBand, protectionBand: input.protectionBand,
      frequencies_hz: input.frequencies_hz, f3Reference_hz: input.f3Reference_hz, maxF3_hz: input.maxF3_hz,
      limits: input.limits, sampleRate_hz: input.sampleRate_hz };
    const replay = <Row extends { design: Candidate }>(row: Row) => ({
      ...row, replayInput: { ...row.design, ...comparison },
    });
    return result({ status: verified.length ? "pass" : "no_verified_candidate", searched: screened.length, fineChecks,
      budgetReached, objective: input.objective, targetSPL_dB: input.targetSPL_dB ?? null,
      candidateChecks, candidateChecksOmitted: screened.length - candidateChecks.length,
      designs: verified.sort(score).slice(0, 3).map(replay), closest: verified.length ? [] : closest
        .sort((a, b) => distance(a) - distance(b) || score(a, b)).slice(0, 3).map(replay) });
  });
}

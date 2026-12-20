import type { RegisterTool } from "./register-tool";
import { createEngine, FixedAir } from "@openisd/design/engine";
import { createAppSettingsRepo, createMemoryStorage, createStorageBackup } from "@openisd/persistence";
import { z } from "zod";
import { BOX_LOSS_DEFAULTS, DEFAULTS_TEXT, SOURCE_RESISTANCE_DEFAULT_OHM, declared } from "./defaults";

/** The app's own settings code over an empty store: what a user who never changed an option has.
 *  Every default (vented limits, air, the Xmax convention) comes from the app, not from this file. */
const settingsStore = createMemoryStorage();
export const appSettings = createAppSettingsRepo(
  settingsStore, createStorageBackup(settingsStore, Date.now), () => undefined, () => undefined, () => undefined,
);

export const engine = createEngine(appSettings);

export function defaultAir() {
  const open = { kind: "open" } as const;
  const { values: { c, rho } } = engine.environment.solveAir({
    tempK: open, humidityPct: open, pressurePa: open, c: open, rho: open,
  });
  return new FixedAir({ c, rho });
}
const readOnly = { readOnlyHint: true, openWorldHint: false };
const positive = z.number().positive();

const driver = {
  Fs_hz: positive.describe("Driver resonance in free air, in Hz."),
  Vas_m3: positive.describe("Equivalent compliance volume presented to this box, in m³."),
  Qts: positive.describe("Driver total Q as driven. Account for any series resistance first."),
};

const losses = z.strictObject({
  Ql: positive.optional().describe(`Box leakage Q. Default ${BOX_LOSS_DEFAULTS.Ql}.`),
  Qa: positive.optional().describe(`Box absorption Q. Default ${BOX_LOSS_DEFAULTS.Qa}.`),
}).optional().describe(`Box losses for the lossy OpenISD model, the same model the project tools use. ${DEFAULTS_TEXT}`);
const sourceLoading = {
  Qes: positive.optional().describe("Driver electrical Q. Supply with Qms and Re_ohm to have the source resistance applied to Qts, as design_envelope does."),
  Qms: positive.optional().describe("Driver mechanical Q. Supply with Qes and Re_ohm."),
  Re_ohm: positive.optional().describe("Driver DC resistance for the wiring in use. Supply with Qes and Qms."),
  sourceResistance_ohm: z.number().nonnegative().optional().describe(`Amplifier source resistance. Default ${SOURCE_RESISTANCE_DEFAULT_OHM} Ω. Applied only when Qes, Qms and Re_ohm are all supplied; otherwise Qts is used as given.`),
};

type SourceLoading = { Qes?: number; Qms?: number; Re_ohm?: number; sourceResistance_ohm?: number };

/** Qts as the box sees it. With Qes, Qms and Re the source resistance is applied, as the project tools do; otherwise
 *  the supplied Qts is used unchanged. Says which happened. */
function drivenQts(Qts: number, s: SourceLoading) {
  const count = [s.Qes, s.Qms, s.Re_ohm].filter((v) => v !== undefined).length;
  if (count > 0 && count < 3) return "Supply Qes, Qms and Re_ohm together, or none of them.";
  if (count === 0) {
    return { Qts, declared: { value: Qts, source: "given", sourceResistance: "not applied: Qts used as given because Qes, Qms and Re_ohm were not supplied" } };
  }
  const Rs = s.sourceResistance_ohm ?? SOURCE_RESISTANCE_DEFAULT_OHM;
  const loaded = engine.driver.sourceLoadedQts(s.Qms!, s.Qes!, s.Re_ohm!, Rs, Qts);
  return { Qts: loaded, declared: { value: loaded, source: "calculated from Qes, Qms, Re_ohm and source resistance", entered: Qts,
    sourceResistance_ohm: declared(Rs, s.sourceResistance_ohm) } };
}

function inputError(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

const lossless = z.boolean().optional().describe("Set true for the textbook lossless formula (no leakage or absorption). Default false: the lossy OpenISD model with the default or given losses.");

function appliedLosses(losses: { Ql?: number; Qa?: number } | undefined) {
  const Ql = losses?.Ql ?? BOX_LOSS_DEFAULTS.Ql;
  const Qa = losses?.Qa ?? BOX_LOSS_DEFAULTS.Qa;
  return { Ql, Qa, declared: { Ql: declared(Ql, losses?.Ql), Qa: declared(Qa, losses?.Qa) } };
}

const port = {
  Vb_m3: positive.describe("Net internal box volume in m³."),
  area_m2: positive.describe("Cross-sectional area of one port in m²."),
  portCount: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).describe("Number of identical ports."),
  speedOfSound_m_per_s: positive.describe("Speed of sound in the design air, in m/s."),
  airDensity_kg_per_m3: positive.describe("Density of the design air, in kg/m³."),
  endCorrection: z.number().nonnegative().default(0.732).describe("Total end correction as a multiple of one port's equivalent diameter. Defaults to 0.732."),
};

export const portSection = z.discriminatedUnion("shape", [
  z.strictObject({ shape: z.literal("round"), diameter_m: positive }),
  z.strictObject({ shape: z.literal("slotted"), width_m: positive, height_m: positive }),
  z.strictObject({ shape: z.literal("area"), area_m2: positive }),
]).describe("Internal cross section of one port.");

export function portArea(section: z.output<typeof portSection>) {
  return engine.vent.crossSectionArea_m2(section);
}

function portLength(Vb_m3: number, Fb_hz: number, area_m2: number, portCount: number, air: FixedAir, endCorrection: number) {
  const length_m = engine.vent.lengthForTuning(Vb_m3, Fb_hz, area_m2, portCount, air, endCorrection);
  const firstPortResonance_hz = engine.vent.firstResonance_hz(length_m, air);
  if (!Number.isFinite(length_m) || (firstPortResonance_hz !== null && !Number.isFinite(firstPortResonance_hz))) return null;
  return { length_m, reachable: length_m > 0, endCorrection, firstPortResonance_hz };
}

export function result(data: Record<string, unknown>) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data) }], structuredContent: data };
}

function numericError() {
  return {
    isError: true,
    content: [{ type: "text" as const, text: "These inputs did not yield a finite physical result in the supported numeric range." }],
  };
}

type Port = z.output<z.ZodObject<typeof port>>;

function designAir(input: Port) {
  return new FixedAir({ c: input.speedOfSound_m_per_s, rho: input.airDensity_kg_per_m3 });
}

/** What each of the two sealed-box resonance figures is, stated beside it in every sealed result. */
export const RESONANCE_WITH_LOSSES = "Frequency and Q of the box's natural response with these losses, as WinISD and the OpenISD app show them. An equaliser such as a Linkwitz Transform has to match this response. The frequency rises as the leak figure Ql falls, and Ql is an assumption until the built box is measured.";
export const RESONANCE_WITH_NO_LOSSES = "The textbook figures Fs·√(1+Vas/Vb) and Qts·√(1+Vas/Vb): a box with no leak and no absorption. A box that leaks less than the Ql used lies between the two figures.";

export function registerPhysicsTools(registerTool: RegisterTool, guided = false) {
  registerTool("sealed_box_resonance", {
    description: "Calculate sealed-box system resonance Fsc and total Qtc for a stated net box volume. The result gives both figures, with the box losses and with none, and says what each means. Uses the same lossy model and default losses as design_envelope. Qts must already include any series resistance. " + DEFAULTS_TEXT,
    inputSchema: z.strictObject({ ...driver, ...sourceLoading, Vb_m3: positive, losses, lossless }),
    annotations: readOnly,
  }, ({ Fs_hz, Vas_m3, Qts: enteredQts, Vb_m3, losses, lossless, ...source }) => {
    const driven = drivenQts(enteredQts, source);
    if (typeof driven === "string") return inputError(driven);
    const Qts = driven.Qts;
    const applied = appliedLosses(losses);
    const params = { Fs: Fs_hz, Vas: Vas_m3, Qts, Vb: Vb_m3, Ql: applied.Ql, Qa: applied.Qa };
    const { Fsc, Qtc } = lossless ? engine.sealed.losslessResonance(params) : engine.sealed.resonance(params);
    if (!Number.isFinite(Fsc) || !Number.isFinite(Qtc) || Fsc <= 0 || Qtc <= 0) return numericError();
    const hints: string[] = [];
    if (!lossless && (applied.declared.Ql.source === "default" || applied.declared.Qa.source === "default")) {
      const bare = engine.sealed.losslessResonance(params);
      hints.push(`Don't forget the box losses: you gave none, so the defaults Ql ${applied.Ql} and Qa ${applied.Qa} were used. With no losses the same box gives Fsc ${bare.Fsc} Hz and Qtc ${bare.Qtc} (pass lossless: true; if your client does not list that option, reconnect it to refresh the tool list). Pass your own Ql and Qa for your box.`);
    }
    if (typeof driven.declared.sourceResistance === "string") {
      hints.push("Don't forget the amplifier's output resistance: it was not applied, because Qes, Qms and Re_ohm were not given. design_envelope applies it (default 0.1 Ω); pass them to get the same Qtc here.");
    }
    const withLosses = engine.sealed.resonance(params);
    const withNoLosses = engine.sealed.losslessResonance(params);
    return result({
      Fsc_hz: Fsc, Qtc, model: lossless ? "lossless" : "lossy",
      resonance: {
        withLosses: { Fsc_hz: withLosses.Fsc, Qtc: withLosses.Qtc, losses: { Ql: applied.Ql, Qa: applied.Qa }, meaning: RESONANCE_WITH_LOSSES },
        withNoLosses: { Fsc_hz: withNoLosses.Fsc, Qtc: withNoLosses.Qtc, meaning: RESONANCE_WITH_NO_LOSSES },
      },
      ...(hints.length ? { hints } : {}),
      used: { Fs_hz, Vas_m3, Qts: driven.declared, Vb_m3, losses: lossless ? "none: lossless formula" : applied.declared },
    });
  });

  registerTool("sealed_volume_for_qtc", {
    description: "Find net sealed-box volume for a target Qtc. The lossy model returns the smaller volume when two qualify within the OpenISD solver's search range. " + DEFAULTS_TEXT,
    inputSchema: z.strictObject({ ...driver, ...sourceLoading, targetQtc: positive, losses, lossless }),
    annotations: readOnly,
  }, ({ Fs_hz, Vas_m3, Qts: enteredQts, targetQtc, losses, lossless, ...source }) => {
    const driven = drivenQts(enteredQts, source);
    if (typeof driven === "string") return inputError(driven);
    const Qts = driven.Qts;
    const applied = appliedLosses(losses);
    const volume = lossless
      ? engine.sealed.volumeForQtc(Qts, Vas_m3, targetQtc)
      : engine.sealed.volumeForLossyQtc({ Fs: Fs_hz, Vas: Vas_m3, Qts, Ql: applied.Ql, Qa: applied.Qa }, targetQtc);
    const model = lossless ? "lossless" : "lossy";
    const used = { Fs_hz, Vas_m3, Qts: driven.declared, targetQtc, losses: lossless ? "none: lossless formula" : applied.declared };
    if (volume === null) {
      const reason = lossless
        ? "For a finite lossless sealed box, target Qtc must exceed driver Qts."
        : "The OpenISD solver found no volume in its lossy search range for this target.";
      return result({ Vb_m3: null, found: false, model, reason, used });
    }
    if (!Number.isFinite(volume) || volume <= 0) return numericError();
    return result({ Vb_m3: volume, found: true, model, used });
  });

  registerTool("vent_port_length", {
    description: "Calculate physical length per port for one specified tuning. Zero or negative length means the target cannot be reached with a positive-length port."
      + (guided ? " Use compare_port_geometry for several duct sizes against a length limit. For driver-dependent output and port speed constraints, call optimise_design." : ""),
    inputSchema: z.strictObject({ ...port, Fb_hz: positive.describe("Target tuning frequency in Hz.") }),
    annotations: readOnly,
  }, (input) => {
    const { Vb_m3, Fb_hz, area_m2, portCount, endCorrection } = input;
    const air = designAir(input);
    const calculated = portLength(Vb_m3, Fb_hz, area_m2, portCount, air, endCorrection);
    return calculated ? result(calculated) : numericError();
  });

  registerTool("compare_port_geometry", {
    description: "Compare several duct sizes at one box volume and tuning in a single call. No driver is needed. Returns physical length per duct, resonance and whether it meets the stated length limit. Use optimise_design for port speed, output or broader fit checks.",
    inputSchema: z.strictObject({
      Vb_m3: port.Vb_m3,
      Fb_hz: positive.describe("Target enclosure tuning in Hz."),
      maxLength_m: positive.optional().describe("Maximum physical length per duct after allowing for clearances."),
      speedOfSound_m_per_s: port.speedOfSound_m_per_s.optional(),
      airDensity_kg_per_m3: port.airDensity_kg_per_m3.optional(),
      options: z.array(z.strictObject({
        label: z.string().trim().min(1).max(80).optional(),
        section: portSection,
        portCount: port.portCount.default(1),
        endCorrection: port.endCorrection,
      })).min(1).max(16),
    }),
    annotations: readOnly,
  }, ({ Vb_m3, Fb_hz, maxLength_m, speedOfSound_m_per_s, airDensity_kg_per_m3, options }) => {
    const reference = defaultAir();
    const air = new FixedAir({ c: speedOfSound_m_per_s ?? reference.c(), rho: airDensity_kg_per_m3 ?? reference.rho() });
    const comparisons = [];
    for (const { label, section, portCount, endCorrection } of options) {
      const area_m2 = portArea(section);
      const calculated = portLength(Vb_m3, Fb_hz, area_m2, portCount, air, endCorrection);
      if (!calculated || !Number.isFinite(area_m2) || area_m2 <= 0) return numericError();
      const fitsLength = maxLength_m === undefined ? null : calculated.reachable && calculated.length_m <= maxLength_m;
      comparisons.push({ label, section, area_m2, portCount, ...calculated, fitsLength });
    }
    return result({ Vb_m3, Fb_hz, maxLength_m: maxLength_m ?? null, speedOfSound_m_per_s: air.c(),
      airDensity_kg_per_m3: air.rho(), options: comparisons });
  });

  registerTool("vent_tuning_from_length", {
    description: "Calculate tuning from the positive physical length per port. Also return the first open-tube port resonance. If measured tuning is known and a duct or box figure is missing, use infer_vented_box.",
    inputSchema: z.strictObject({ ...port, length_m: positive.describe("Physical length of each port in metres.") }),
    annotations: readOnly,
  }, (input) => {
    const { Vb_m3, length_m, area_m2, portCount, endCorrection } = input;
    const air = designAir(input);
    const Fb_hz = engine.vent.tuningFromLength(Vb_m3, length_m, area_m2, portCount, air, endCorrection);
    const firstPortResonance_hz = engine.vent.firstResonance_hz(length_m, air);
    if (!Number.isFinite(Fb_hz) || Fb_hz <= 0 || !Number.isFinite(firstPortResonance_hz)) return numericError();
    return result({ Fb_hz, endCorrection, firstPortResonance_hz });
  });

  registerTool("vented_alignment", {
    description: "Calculate an OpenISD wizard vented alignment and return any factory plausibility warnings. Use Qts after accounting for series resistance. Ql affects BB4 only.",
    inputSchema: z.strictObject({
      alignment: z.enum(["bb4", "qb3", "c4", "ebs3", "ebs6"]),
      Fs_hz: driver.Fs_hz,
      Vas_m3: driver.Vas_m3,
      QtsLoaded: driver.Qts,
      Ql: positive.describe("Box leakage Q. Used by BB4."),
    }),
    annotations: readOnly,
  }, ({ alignment, Fs_hz, Vas_m3, QtsLoaded, Ql }) => {
    const design = engine.vented.alignment(alignment, Fs_hz, QtsLoaded, Vas_m3, Ql);
    if (!Number.isFinite(design.Vb) || !Number.isFinite(design.Fb) || design.Vb <= 0 || design.Fb <= 0) return numericError();
    return result({ alignment, Vb_m3: design.Vb, Fb_hz: design.Fb, warnings: engine.vented.plausibility(design) });
  });
}

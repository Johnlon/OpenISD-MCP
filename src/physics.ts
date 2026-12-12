import type { RegisterTool } from "./register-tool";
import { createEngine, FixedAir } from "@openisd/design/engine";
import { z } from "zod";

export const engine = createEngine();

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
  Ql: positive.describe("Box leakage Q."),
  Qa: positive.describe("Box absorption Q."),
}).optional().describe("Supply both loss factors to use the lossy OpenISD model. Omit for the lossless model.");

const port = {
  Vb_m3: positive.describe("Net internal box volume in m³."),
  area_m2: positive.describe("Cross-sectional area of one port in m²."),
  portCount: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).describe("Number of identical ports."),
  speedOfSound_m_per_s: positive.describe("Speed of sound in the design air, in m/s."),
  airDensity_kg_per_m3: positive.describe("Density of the design air, in kg/m³."),
  endCorrection: z.number().nonnegative().default(0.732).describe("Total end correction as a multiple of one port's equivalent diameter. Defaults to 0.732."),
};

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

export function registerPhysicsTools(registerTool: RegisterTool, guided = false) {
  registerTool("sealed_box_resonance", {
    description: "Calculate sealed-box system resonance Fsc and total Qtc for a stated net box volume.",
    inputSchema: z.strictObject({ ...driver, Vb_m3: positive, losses }),
    annotations: readOnly,
  }, ({ Fs_hz, Vas_m3, Qts, Vb_m3, losses }) => {
    const params = { Fs: Fs_hz, Vas: Vas_m3, Qts, Vb: Vb_m3, Ql: losses?.Ql ?? Infinity, Qa: losses?.Qa ?? Infinity };
    const { Fsc, Qtc } = losses ? engine.sealed.resonance(params) : engine.sealed.losslessResonance(params);
    if (!Number.isFinite(Fsc) || !Number.isFinite(Qtc) || Fsc <= 0 || Qtc <= 0) return numericError();
    return result({ Fsc_hz: Fsc, Qtc, model: losses ? "lossy" : "lossless" });
  });

  registerTool("sealed_volume_for_qtc", {
    description: "Find net sealed-box volume for a target Qtc. The lossy model returns the smaller volume when two qualify within the OpenISD solver's search range.",
    inputSchema: z.strictObject({ ...driver, targetQtc: positive, losses }),
    annotations: readOnly,
  }, ({ Fs_hz, Vas_m3, Qts, targetQtc, losses }) => {
    const volume = losses
      ? engine.sealed.volumeForLossyQtc({ Fs: Fs_hz, Vas: Vas_m3, Qts, ...losses }, targetQtc)
      : engine.sealed.volumeForQtc(Qts, Vas_m3, targetQtc);
    const model = losses ? "lossy" : "lossless";
    if (volume === null) {
      const reason = losses
        ? "The OpenISD solver found no volume in its lossy search range for this target."
        : "For a finite lossless sealed box, target Qtc must exceed driver Qts.";
      return result({ Vb_m3: null, found: false, model, reason });
    }
    if (!Number.isFinite(volume) || volume <= 0) return numericError();
    return result({ Vb_m3: volume, found: true, model });
  });

  registerTool("vent_port_length", {
    description: "Calculate physical length per port for one specified tuning. Zero or negative length means the target cannot be reached with a positive-length port."
      + (guided ? " When checking several ports or whether a port fits cabinet or output limits, call optimise_design for the complete check." : ""),
    inputSchema: z.strictObject({ ...port, Fb_hz: positive.describe("Target tuning frequency in Hz.") }),
    annotations: readOnly,
  }, (input) => {
    const { Vb_m3, Fb_hz, area_m2, portCount, endCorrection } = input;
    const air = designAir(input);
    const length_m = engine.vent.lengthForTuning(Vb_m3, Fb_hz, area_m2, portCount, air, endCorrection);
    const firstPortResonance_hz = engine.vent.firstResonance_hz(length_m, air);
    if (!Number.isFinite(length_m) || (firstPortResonance_hz !== null && !Number.isFinite(firstPortResonance_hz))) return numericError();
    return result({
      length_m,
      reachable: length_m > 0,
      endCorrection,
      firstPortResonance_hz,
    });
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

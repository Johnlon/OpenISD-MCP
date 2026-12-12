import { FixedAir } from "@openisd/design/engine";
import { z } from "zod";
import { toolError } from "./devices";
import { defaultAir, engine, result } from "./physics";
import { catalogueRadiatorMechanics } from "./radiator-finder";
import type { RegisterTool } from "./register-tool";

const positive = z.number().positive();
const count = z.number().int().min(1).max(64);
const readOnly = { readOnlyHint: true, openWorldHint: false };
const airInput = z.strictObject({
  speedOfSound_m_per_s: positive,
  density_kg_per_m3: positive,
}).optional().describe("Measured or specified air properties. Defaults to the OpenISD reference air.");

const measuredTuning = positive.optional().describe("Measured in-box tuning frequency, in Hz.");
const netVolume = positive.optional().describe("Net air volume in m³, after component and duct displacement.");
const section = z.discriminatedUnion("shape", [
  z.strictObject({ shape: z.literal("round"), diameter_m: positive }),
  z.strictObject({ shape: z.literal("slotted"), width_m: positive, height_m: positive }),
  z.strictObject({ shape: z.literal("area"), area_m2: positive }),
]).optional().describe("Internal cross section of one port.");

const portInput = z.strictObject({
  solveFor: z.enum(["net_volume", "port_area", "effective_length", "end_correction"]),
  measuredTuning_hz: measuredTuning,
  Vb_m3: netVolume,
  portCount: count.optional().describe("Number of identical ports."),
  physicalLength_m: positive.optional().describe("Measured centreline length of one duct in metres."),
  section,
  endCorrection: z.number().nonnegative().optional().describe(
    "Total end correction as a multiple of the equivalent round diameter. Defaults to 0.732 when the calculation needs it."),
  air: airInput,
});

const ballastInput = z.strictObject({
  measuredTuning_hz: measuredTuning,
  Vb_m3: netVolume,
  radiatorCount: count.optional().describe("Number of identical radiators with equal ballast."),
  radiator: z.discriminatedUnion("source", [
    z.strictObject({ source: z.literal("catalogue"), catalogueId: z.uuid() }),
    z.strictObject({
      source: z.literal("specs"),
      Sd_m2: positive,
      Mmd_kg: positive.describe("Unweighted moving mass per radiator as used by the OpenISD tuning model."),
      Cms_m_per_N: positive,
    }),
  ]).optional(),
  air: airInput,
});

const questions = {
  measuredTuning_hz: "What is the measured in-box tuning frequency in Hz?",
  Vb_m3: "What is the net air volume after all displacement?",
  portCount: "How many identical ducts does this enclosure have?",
  physicalLength_m: "What is the physical length along the centreline of one duct?",
  section: "What are the inside dimensions or cross-sectional area of one duct?",
  radiatorCount: "How many identical passive radiators are fitted?",
  radiator: "What is the radiator model or its unweighted moving mass, area and compliance?",
};

function askFor(fields: readonly (keyof typeof questions)[]) {
  return result({
    status: "needs_clarification",
    questions: fields.map((input) => ({ input, question: questions[input] })),
  });
}

function resolveAir(input: z.output<typeof airInput>) {
  const air = input ? new FixedAir({ c: input.speedOfSound_m_per_s, rho: input.density_kg_per_m3 }) : defaultAir();
  return { air, details: { speedOfSound_m_per_s: air.c(), density_kg_per_m3: air.rho(),
    source: input ? "supplied" : "OpenISD reference air" } };
}

function portArea(crossSection: NonNullable<z.output<typeof section>>) {
  switch (crossSection.shape) {
    case "round": return Math.PI * (crossSection.diameter_m / 2) ** 2;
    case "slotted": return crossSection.width_m * crossSection.height_m;
    case "area": return crossSection.area_m2;
  }
}

const portRequirements = {
  net_volume: ["physicalLength_m", "section"],
  port_area: ["Vb_m3", "physicalLength_m"],
  effective_length: ["Vb_m3", "section"],
  end_correction: ["Vb_m3", "physicalLength_m", "section"],
} as const;

function inferVentedBox(input: z.output<typeof portInput>) {
  const { solveFor, measuredTuning_hz, portCount, Vb_m3, physicalLength_m } = input;
  const missing = (["measuredTuning_hz", "portCount", ...portRequirements[solveFor]] as const)
    .filter((field) => input[field] === undefined);
  if (missing.length) return askFor(missing);

  const { air, details } = resolveAir(input.air);
  const tuning = measuredTuning_hz!;
  const count = portCount!;
  const endCorrection = input.endCorrection ?? 0.732;
  const base = { solveFor, measuredTuning_hz, portCount, air: details,
    model: "OpenISD uniform duct model for identical ports" };
  const invalid = () => result({ ...base, status: "inconsistent",
    reason: "The inputs did not yield a finite positive value for this port model." });

  if (solveFor === "port_area") {
    // Effective length grows with diameter; inertance gives a second constraint
    // proportional to diameter squared. Keep the positive root.
    const diameterScale = engine.vent.lengthForTuning(Vb_m3!, tuning, Math.PI / 4, count, air, 0);
    const halfCorrection = endCorrection / (2 * diameterScale);
    const equivalentDiameter_m = halfCorrection + Math.hypot(halfCorrection, Math.sqrt(physicalLength_m! / diameterScale));
    const area_m2 = Math.PI * (equivalentDiameter_m / 2) ** 2;
    return Number.isFinite(area_m2) && area_m2 > 0
      ? result({ ...base, status: "estimated", Vb_m3, physicalLength_m, area_m2, equivalentDiameter_m, endCorrection })
      : invalid();
  }

  const area_m2 = portArea(input.section!);
  if (!Number.isFinite(area_m2) || area_m2 <= 0) return invalid();
  if (solveFor === "net_volume") {
    // At fixed duct geometry the tuning varies with the inverse square root of volume.
    const atOneCubicMetre = engine.vent.tuningFromLength(1, physicalLength_m!, area_m2, count, air, endCorrection);
    const inferredVolume_m3 = (atOneCubicMetre / tuning) ** 2;
    return Number.isFinite(inferredVolume_m3) && inferredVolume_m3 > 0
      ? result({ ...base, status: "estimated", Vb_m3: inferredVolume_m3, physicalLength_m, area_m2, endCorrection })
      : invalid();
  }

  const effectiveLength_m = engine.vent.lengthForTuning(Vb_m3!, tuning, area_m2, count, air, 0);
  if (!Number.isFinite(effectiveLength_m) || effectiveLength_m <= 0) return invalid();
  if (solveFor === "effective_length") {
    return result({ ...base, status: "estimated", Vb_m3, area_m2, effectiveLength_m });
  }
  const equivalentDiameter_m = 2 * Math.sqrt(area_m2 / Math.PI);
  const inferredEndCorrection = (effectiveLength_m - physicalLength_m!) / equivalentDiameter_m;
  if (!Number.isFinite(inferredEndCorrection)) return invalid();
  const status = inferredEndCorrection >= 0 ? "estimated" : "inconsistent";
  return result({ ...base, status, Vb_m3, physicalLength_m, area_m2, effectiveLength_m,
    endCorrection: inferredEndCorrection,
    ...(status === "inconsistent" ? {
      reason: "The measurements imply an effective duct shorter than its physical length.",
    } : {}),
  });
}

function inferRadiatorBallast(input: z.output<typeof ballastInput>) {
  const missing = (["measuredTuning_hz", "Vb_m3", "radiatorCount", "radiator"] as const)
    .filter((field) => input[field] === undefined);
  if (missing.length) return askFor(missing);
  const { measuredTuning_hz, Vb_m3, radiatorCount } = input;
  const radiator = input.radiator!;
  const { air, details } = resolveAir(input.air);
  const specs = radiator.source === "catalogue" ? catalogueRadiatorMechanics(radiator.catalogueId, air) : radiator;
  if (!specs) return toolError(["Passive radiator ID is absent from the catalogue."]);
  const Mmd_kg = "Mmd_kg" in specs ? specs.Mmd_kg : specs.Mms_kg;
  const { Sd_m2, Cms_m_per_N } = specs;
  const known = engine.pr.isPositiveGeometry;
  if (!known(Mmd_kg) || !known(Sd_m2) || !known(Cms_m_per_N)) return result({
    status: "needs_clarification",
    questions: [{ input: "radiator", question: "The radiator record lacks sufficient mechanics. Can you supply its unweighted moving mass, area and compliance?" }],
  });

  const params = { Vb: Vb_m3!, prMmd: Mmd_kg, prSd: Sd_m2, prCms: Cms_m_per_N, prNum: radiatorCount!, prMadd: 0 };
  const noBallastTuning_hz = engine.pr.tuning(params, air);
  const inferredMovingMassPerRadiator_kg = engine.pr.massForFp(params, measuredTuning_hz!, air);
  if (![noBallastTuning_hz, inferredMovingMassPerRadiator_kg].every((value) => Number.isFinite(value) && value > 0)) {
    return result({ status: "inconsistent", reason: "The inputs did not yield finite tuning and moving mass." });
  }
  const massDifferencePerRadiator_kg = inferredMovingMassPerRadiator_kg - Mmd_kg;
  const addedMassPerRadiator_kg = massDifferencePerRadiator_kg >= 0 ? massDifferencePerRadiator_kg : null;
  return result({
    status: addedMassPerRadiator_kg === null ? "inconsistent" : "estimated",
    measuredTuning_hz, noBallastTuning_hz, Vb_m3, radiatorCount, air: details,
    ...(radiator.source === "catalogue" ? { catalogueId: radiator.catalogueId } : {}),
    bareMovingMassPerRadiator_kg: Mmd_kg, inferredMovingMassPerRadiator_kg,
    addedMassPerRadiator_kg,
    totalAddedMass_kg: addedMassPerRadiator_kg === null ? null : addedMassPerRadiator_kg * radiatorCount!,
    ...(addedMassPerRadiator_kg === null ? {
      reason: "The measured tuning is above the unweighted radiator tuning. Check the volume, radiator data and measurement.",
      massDifferencePerRadiator_kg,
    } : {}),
  });
}

export function registerInverseDesignTools(register: RegisterTool) {
  register("infer_vented_box", {
    description: "Reverse-engineer an existing ported box from its measured tuning. Find one missing quantity: net air volume, port area, effective length or end correction. Use vent_port_length for a new duct at a target tuning.",
    inputSchema: portInput,
    annotations: readOnly,
  }, inferVentedBox);

  register("infer_radiator_ballast", {
    description: "Estimate ballast already installed in an existing passive-radiator box from its measured tuning and net volume. Accepts a catalogue radiator or its bare mechanics. Returns added mass per radiator and in total.",
    inputSchema: ballastInput,
    annotations: readOnly,
  }, inferRadiatorBallast);
}

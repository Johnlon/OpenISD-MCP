import type { RegisterTool } from "./register-tool";
import type { ExcursionConventionEntryJson } from "@openisd/design";
import { FixedAir, type Air, type PrSpecValues } from "@openisd/design/engine";
import { NumberField } from "@openisd/design/fields";
import { z } from "zod";
import { passiveRadiators, passiveRadiatorFinderSpecs } from "./catalogue";
import { driverInput, readDriver, toolError, type Assets } from "./devices";
import { defaultAir, engine, result } from "./physics";

type CatalogueRadiator = (typeof passiveRadiators)[number];
type Entry = { state: string; value?: string | number } | null;
type FinderSpecs = Record<keyof PrSpecValues | "Xmax_m" | "Xmax_convention" | "Xlim_m" | "Xlim_convention", Entry>;

const specsById: Record<string, FinderSpecs> = passiveRadiatorFinderSpecs;
const positive = z.number().positive();
const radiatorCount = z.number().int().min(1).max(NumberField.PR_NUM.limits.max);

const finderInput = z.strictObject({
  driver: driverInput.optional().describe("Catalogue or custom driver."),
  driverVd_m3: positive.optional().describe("One-way displacement in m³ of one active driver. Use this instead of a driver reference."),
  driverCount: z.number().int().min(1).max(64).default(1),
  volume_m3: positive.describe("Net internal cabinet volume in m³."),
  targetTuning_hz: positive,
  maxRadiatorCount: radiatorCount.default(NumberField.PR_NUM.limits.max),
  maxAddedMassPerRadiator_kg: z.number().min(0).max(NumberField.PR_MADD_G.limits.max)
    .default(NumberField.PR_MADD_G.limits.max),
  query: z.string().trim().min(1).max(100).optional(),
  includeDiscontinued: z.boolean().default(false),
  requireKnownExcursionConvention: z.boolean().default(false),
  air: z.strictObject({ speedOfSound_m_per_s: positive, density_kg_per_m3: positive }).optional(),
  limit: z.number().int().min(1).max(25).default(10),
  offset: z.number().int().nonnegative().default(0),
}).refine((input) => (input.driver !== undefined) !== (input.driverVd_m3 !== undefined),
  "Supply one driver reference or its one-way displacement.");

type Criteria = z.output<typeof finderInput>;

function entered(entry: Entry): number | null {
  return entry?.state === "E" && typeof entry.value === "number" && entry.value > 0 ? entry.value : null;
}

function convention(entry: Entry): ExcursionConventionEntryJson | undefined {
  if (entry?.state === "L") return { state: "L" };
  if ((entry?.state === "E" || entry?.state === "C") && (entry.value === "one-way" || entry.value === "peak-to-peak")) {
    return { state: entry.state, value: entry.value };
  }
  return undefined;
}

function radiatorExcursion(specs: FinderSpecs) {
  // OpenISD adopts a stated Xlim as Xmax only when the catalogue has no entered Xmax.
  if (specs.Xmax_m?.state !== "E" && specs.Xlim_m?.state === "E") {
    return engine.pr.excursionLimit(entered(specs.Xlim_m), convention(specs.Xlim_convention), "Xlim");
  }
  return engine.pr.excursionLimit(entered(specs.Xmax_m), convention(specs.Xmax_convention), "Xmax");
}

function radiatorMechanics(specs: FinderSpecs, air: Air) {
  const solved = engine.pr.solveSpec({
    Fs_hz: entered(specs.Fs_hz), Qms: entered(specs.Qms), Vas_m3: entered(specs.Vas_m3),
    Sd_m2: entered(specs.Sd_m2), Mms_kg: entered(specs.Mms_kg), Cms_m_per_N: entered(specs.Cms_m_per_N),
    Rms_kg_per_s: entered(specs.Rms_kg_per_s),
  }, air);
  return { ...engine.driver.winisdRadiatorMechanics(solved, air), Sd_m2: solved.Sd_m2 };
}

export function catalogueRadiatorMechanics(catalogueId: string, air: Air) {
  const specs = specsById[catalogueId];
  return specs ? radiatorMechanics(specs, air) : null;
}

function evaluateRadiator(row: CatalogueRadiator, input: Criteria, driverVd_m3: number, air: Air) {
  const specs = specsById[row.uuid];
  const { value: oneWayExcursion_m, problem } = radiatorExcursion(specs);
  // Strict mode asks whether the record states the convention, whatever default the app settings apply to an unstated one.
  const usedConvention = specs.Xmax_m?.state !== "E" && specs.Xlim_m?.state === "E" ? specs.Xlim_convention : specs.Xmax_convention;
  const stated = usedConvention?.state === "E" || usedConvention?.state === "C" || usedConvention?.state === "L";
  if (input.requireKnownExcursionConvention && (problem || !stated)) return { excluded: "unknownExcursionConvention" } as const;
  const { Sd_m2, Mms_kg, Cms_m_per_N, Rms_kg_per_s } = radiatorMechanics(specs, air);
  const known = engine.pr.isPositiveGeometry;
  if (!known(Sd_m2) || !known(Mms_kg) || !known(Cms_m_per_N)) return { excluded: "missingMechanicalData" } as const;
  const displacement_m3 = engine.pr.displacement(Sd_m2, oneWayExcursion_m);
  const minimumCountForDisplacement = engine.pr.countForTwiceDisplacement(displacement_m3, driverVd_m3, input.driverCount);
  if (minimumCountForDisplacement === null || displacement_m3 === null) return { excluded: "missingExcursion" } as const;
  if (minimumCountForDisplacement > input.maxRadiatorCount) return { excluded: "insufficientDisplacement" } as const;

  for (let count = minimumCountForDisplacement; count <= input.maxRadiatorCount; count += 1) {
    const params = { Vb: input.volume_m3, prMmd: Mms_kg, prMadd: 0, prSd: Sd_m2, prCms: Cms_m_per_N, prNum: count };
    const noBallastTuning_hz = engine.pr.tuning(params, air);
    const addedMassPerRadiator_kg = engine.pr.addedMass_kg(engine.pr.massForFp(params, input.targetTuning_hz, air), Mms_kg);
    if (!Number.isFinite(addedMassPerRadiator_kg) || !Number.isFinite(noBallastTuning_hz)) {
      return { excluded: "unavailableTuning" } as const;
    }
    if (addedMassPerRadiator_kg < 0) continue;
    if (addedMassPerRadiator_kg > input.maxAddedMassPerRadiator_kg) return { excluded: "ballastLimit" } as const;
    return {
      match: {
        name: row.name, catalogueId: row.uuid, productPage: row.productPage, datasheet: row.datasheet,
        discontinued: row.discontinued, catalogueWarning: row.dq,
        count, minimumCountForDisplacement, oneWayExcursion_m, displacementPerRadiator_m3: displacement_m3,
        combinedDisplacement_m3: engine.cabinet.allOf(displacement_m3, count), noBallastTuning_hz,
        addedMassPerRadiator_kg, totalAddedMass_kg: engine.cabinet.allOf(addedMassPerRadiator_kg, count),
        dampingKnown: known(Rms_kg_per_s),
        excursionNote: problem ?? null,
      },
    } as const;
  }
  return { excluded: "requiresMassRemoval" } as const;
}

export function registerRadiatorFinder(registerTool: RegisterTool, assets: Assets) {
  registerTool("find_passive_radiators", {
    description: "Find OpenISD catalogue passive radiators for a driver, net box volume and target tuning. Screen for twice the driver array's one-way displacement and tuning with non-negative ballast. Rank by radiator count, then total ballast.",
    inputSchema: finderInput,
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async (input) => {
    const driver = input.driver ? await readDriver(assets, input.driver) : null;
    if (Array.isArray(driver)) return toolError(driver);
    const driverVd_m3 = input.driverVd_m3 ?? driver?.specs.Vd_m3.value ?? null;
    const requiredDisplacement_m3 = engine.pr.twiceDriverDisplacement(driverVd_m3, input.driverCount);
    if (driverVd_m3 === null || requiredDisplacement_m3 === null || !Number.isFinite(requiredDisplacement_m3)) {
      return toolError(["One-way driver displacement is unavailable. Supply driverVd_m3 or a driver with sufficient displacement data."]);
    }
    const air = input.air
      ? new FixedAir({ c: input.air.speedOfSound_m_per_s, rho: input.air.density_kg_per_m3 })
      : defaultAir();
    const terms = input.query?.toLowerCase().split(/\s+/) ?? [];
    const candidates = passiveRadiators.filter((row) =>
      (input.includeDiscontinued || !row.discontinued) &&
      terms.every((term) => row.name.toLowerCase().includes(term)));
    const matches = [];
    const excluded: Record<string, number> = {};
    for (const candidate of candidates) {
      const evaluation = evaluateRadiator(candidate, input, driverVd_m3, air);
      if (evaluation.match) {
        matches.push(evaluation.match);
      } else {
        excluded[evaluation.excluded] = (excluded[evaluation.excluded] ?? 0) + 1;
      }
    }
    matches.sort((a, b) =>
      a.count - b.count || a.totalAddedMass_kg - b.totalAddedMass_kg || a.name.localeCompare(b.name));
    return result({
      driverVd_m3, requiredDisplacement_m3, volume_m3: input.volume_m3, targetTuning_hz: input.targetTuning_hz,
      driverExcursionNote: driver?.specs.excursionLimit("Xmax").problem ?? null,
      air: { speedOfSound_m_per_s: air.c(), density_kg_per_m3: air.rho() },
      evaluated: candidates.length, excluded, total: matches.length,
      nextOffset: input.offset + input.limit < matches.length ? input.offset + input.limit : null,
      matches: matches.slice(input.offset, input.offset + input.limit),
    });
  });
}

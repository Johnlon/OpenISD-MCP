import type { RegisterTool } from "./register-tool";
import {
  OpenISDDriver, OpenISDPassiveRadiatorStandalone, VoiceCoilWiring, dqProblemSeverity, driverFigureErrors,
  excursionTypeForDisplay,
  type NumericDriverSpecFieldName, type Readable,
} from "@openisd/design";
import { z } from "zod";
import { catalogueEntry, isCatalogueDriver, oneWay, oneWayTravel, passiveRadiatorFinderSpecs, passiveRadiators } from "./catalogue";
import { defaultAir, engine, result } from "./physics";

export interface Assets {
  fetch(request: Request): Promise<Response>;
}

const id = z.uuid();
const value = z.number().optional();
export const nativeText = z.string().min(2).max(100_000);
export const driverInput = z.strictObject({
  catalogueId: id.optional().describe("UUID from search_drivers."),
  owdr: nativeText.optional().describe("Native OpenISD driver file text."),
}).refine(({ catalogueId, owdr }) => Boolean(catalogueId) !== Boolean(owdr), "Supply one catalogue ID or .owdr file.");

export function toolError(messages: string[]) {
  return { isError: true, content: [{ type: "text" as const, text: messages.join("\n") }] };
}

interface CatalogueDeviceRecord {
  specs: { woofer?: Record<string, unknown>; "passive-radiator"?: Record<string, unknown> };
}

type DeviceShard = Record<string, CatalogueDeviceRecord | undefined>;

async function deviceShard(assets: Assets, prefix: string): Promise<DeviceShard> {
  const response = await assets.fetch(new Request(`https://mcp.openisd.app/device-specs/${prefix}.json`));
  return response.ok ? await response.json() : {};
}

async function deviceRecord(assets: Assets, deviceId: string) {
  return (await deviceShard(assets, deviceId.slice(0, 2)))[deviceId];
}

export async function readDeviceRecords(assets: Assets, deviceIds: readonly string[]) {
  const shards = new Map<string, Promise<DeviceShard>>();
  return Promise.all(deviceIds.map(async (deviceId) => {
    const prefix = deviceId.slice(0, 2);
    let shard = shards.get(prefix);
    if (!shard) {
      shard = deviceShard(assets, prefix);
      shards.set(prefix, shard);
    }
    return (await shard)[deviceId];
  }));
}

export async function readDriver(assets: Assets, input: z.output<typeof driverInput>) {
  if (input.owdr !== undefined) return OpenISDDriver.fromOwdrText(input.owdr, engine);
  if (!input.catalogueId || !isCatalogueDriver(input.catalogueId)) return ["Driver ID is absent from the catalogue."];
  const record = await deviceRecord(assets, input.catalogueId);
  return record ? OpenISDDriver.fromConformingRecord(record, engine) : ["Driver specifications are unavailable."];
}

export async function readRadiator(assets: Assets, radiatorId: string) {
  if (!passiveRadiators.some((row) => row.uuid === radiatorId)) return ["Passive radiator ID is absent from the catalogue."];
  const record = await deviceRecord(assets, radiatorId);
  return record ? OpenISDPassiveRadiatorStandalone.fromConformingRecord(record) : ["Radiator specifications are unavailable."];
}

const customSpecs = z.strictObject({
  Fs_hz: value, Re_ohm: value, Znom_ohm: value, Le_H: value, fLe_hz: value, KLe_H_sqrtHz: value,
  Qes: value, Qms: value, Qts: value, Vas_m3: value, Sd_m2: value, BL_Tm: value, Mms_kg: value,
  Mmd_kg: value, Cms_m_per_N: value, Rms_kg_per_s: value, Xmax_m: value, Xlim_m: value, Pe_W: value,
  Hc_m: value, Hg_m: value, Dd_m: value, numVC: value, alfaVC_per_K: value,
});

const solverFields = z.enum([
  "Fs_hz", "Re_ohm", "Znom_ohm", "Le_H", "fLe_hz", "KLe_H_sqrtHz", "Qes", "Qms", "Qts",
  "Vas_m3", "Sd_m2", "Dd_m", "BL_Tm", "Mms_kg", "Mmd_kg", "Cms_m_per_N", "Rms_kg_per_s",
  "EBP_hz", "Xmax_m", "Xlim_m", "Vd_m3", "Hc_m", "Hg_m", "Pe_W", "no", "SPL_dB",
  "USPL_dB", "SPLmax_dB", "SPLmaxLF_dB", "Rme_kg_per_s", "Mpow_N_per_sqrtW",
  "Mcost_kg_per_s", "gamma_m_per_s2_A", "Gloss", "Vcd_m", "Depth_m", "MagDepth_m",
  "Magnet_m", "DVol_m3", "numVC",
] as const satisfies readonly NumericDriverSpecFieldName[]);
const reading = z.union([
  z.number(),
  z.strictObject({ value: z.number(), precision: z.number().nonnegative().optional() }),
  z.null(),
]);
const excursionConvention = z.enum(["one-way", "peak-to-peak"]);

const readOnly = { readOnlyHint: true, openWorldHint: false };

function isField(value: unknown): value is Readable<unknown> {
  return typeof value === "object" && value !== null && "provenance" in value && "dq" in value;
}

function fieldMarks(specs: object) {
  return Object.entries(specs).flatMap(([field, spec]) => {
    if (!isField(spec) || spec.dq.length === 0) return [];
    return [{
      field, value: spec.value, provenance: spec.provenance,
      issues: spec.dq.map((issue) => ({ ...issue, severity: dqProblemSeverity(issue) })),
    }];
  });
}

export function registerDeviceTools(registerTool: RegisterTool, assets: Assets) {
  registerTool("get_driver", {
    description: "Retrieve a full OpenISD woofer record with engine validation issues and native driver file text.",
    inputSchema: z.strictObject({ catalogueId: id }),
    annotations: readOnly,
  }, async ({ catalogueId }) => {
    const driver = await readDriver(assets, { catalogueId });
    return Array.isArray(driver) ? toolError(driver) : result({
      catalogue: catalogueEntry(catalogueId),
      driver: driver.cloneDriver(),
      issues: driver.issues(),
      owdr: driver.toOwdrText(),
    });
  });

  registerTool("solve_driver", {
    description: "Run the OpenISD Thiele–Small solver on entered values or edits to a catalogue or .owdr driver. Preserve entered values, derive missing values and return precision, provenance and solver issues. Use null to clear an entered value.",
    inputSchema: z.strictObject({
      ...driverInput.shape,
      specs: z.partialRecord(solverFields, reading).default({})
        .describe("SI values, optional precision half-widths, or null to clear a field."),
      targets: z.array(solverFields).min(1).max(40).optional()
        .describe("Fields to include in the result, including any that remain unknown."),
      measuredCoilWiring: z.enum(VoiceCoilWiring).nullable().optional(),
      Xmax_convention: excursionConvention.optional(),
      Xlim_convention: excursionConvention.optional(),
    }).refine((input) => !(input.catalogueId && input.owdr), "Choose at most one driver source.")
      .refine((input) => Boolean(input.catalogueId || input.owdr) || Object.keys(input.specs).length > 0,
        "Supply a driver source or at least one specification."),
    annotations: readOnly,
  }, async (input) => {
    const driver = input.catalogueId || input.owdr ? await readDriver(assets, input) : OpenISDDriver.empty(engine);
    if (Array.isArray(driver)) return toolError(driver);
    // Batch the entries, then let the domain solve once from the complete set.
    driver.setAutoCalculate(false);
    for (const name of solverFields.options) {
      const stated = input.specs[name];
      if (stated === undefined) continue;
      const field = driver.specField(name);
      if (stated === null) field.clear();
      else if (typeof stated === "number") field.set(stated);
      else field.set(stated.value, stated.precision);
    }
    const { measuredCoilWiring, Xmax_convention, Xlim_convention } = input;
    if (measuredCoilWiring === null) driver.specs.VCCon.clear();
    else if (measuredCoilWiring !== undefined) driver.specs.VCCon.set(measuredCoilWiring);
    if (Xmax_convention) driver.specs.setExcursionConvention("Xmax", Xmax_convention);
    if (Xlim_convention) driver.specs.setExcursionConvention("Xlim", Xlim_convention);
    driver.setAutoCalculate(true);
    const fields = (input.targets ?? solverFields.options).flatMap((name) => {
      const field = driver.specField(name);
      if (!input.targets && field.value === null) return [];
      return [[name, { value: field.value, provenance: field.provenance, precision: field.precision }]];
    });
    return result({
      fields: Object.fromEntries(fields),
      measuredCoilWiring: { value: driver.specs.VCCon.value, provenance: driver.specs.VCCon.provenance },
      terminalMotor: driver.specs.terminalMotor(),
      air: { speedOfSound_m_per_s: driver.specs.c_m_per_s.value, density_kg_per_m3: driver.specs.roo_kg_per_m3.value },
      issues: driver.issues().map((issue) => ({ ...issue, severity: dqProblemSeverity(issue) })),
      missingChartInputs: driver.chartFiguresToEnter(),
      owdr: driver.toOwdrText(),
    });
  });

  registerTool("solver_formulas", {
    description: "List the formulas OpenISD can use to solve a driver or a passive radiator, in the engine's route order, with the inputs of each formula.",
    inputSchema: z.strictObject({
      device: z.enum(["driver", "passive-radiator"]).default("driver"),
      target: z.string().trim().min(1).max(64).optional().describe("A solver field name such as Qts or Cms_m_per_N."),
    }),
    annotations: readOnly,
  }, ({ device, target }) => {
    const formulas = device === "driver" ? engine.driver.routeFormulas() : engine.pr.routeFormulas();
    return target === undefined
      ? result({ device, formulas })
      : result({ device, target, routes: Object.hasOwn(formulas, target) ? formulas[target] : [] });
  });

  registerTool("check_driver_dq", {
    description: "Run OpenISD's driver data-quality checks. Report contradictory specifications, missing chart inputs, invalid figures, unusual values, field provenance and how OpenISD classifies each issue.",
    inputSchema: driverInput,
    annotations: readOnly,
  }, async (input) => {
    const imported = input.owdr !== undefined ? OpenISDDriver.readOwdrText(input.owdr, engine) : undefined;
    if (Array.isArray(imported)) return toolError(imported);
    const driver = imported?.driver ?? await readDriver(assets, input);
    if (Array.isArray(driver)) return toolError(driver);
    return result({
      manufacturer: driver.brand.value,
      model: driver.model.value,
      catalogueWarning: input.catalogueId ? catalogueEntry(input.catalogueId)?.dq : null,
      warnings: driver.dataQualityWarnings(),
      inconsistentInputs: driver.inconsistentInputReasons(),
      invalidFigures: driverFigureErrors(driver, "editor"),
      missingChartInputs: driver.chartFiguresToEnter(),
      chartFieldIssues: driver.chartFieldIssues(),
      fields: fieldMarks(driver.specs),
      issues: driver.issues().map((issue) => ({ ...issue, severity: dqProblemSeverity(issue) })),
      importNotes: imported?.notes ?? [],
    });
  });

  registerTool("check_passive_radiator_dq", {
    description: "Check a catalogue or custom passive radiator with OpenISD's data-quality and consistency checks.",
    inputSchema: driverInput,
    annotations: readOnly,
  }, async ({ catalogueId, owdr }) => {
    const imported = owdr !== undefined ? OpenISDPassiveRadiatorStandalone.readOwdrText(owdr) : undefined;
    if (Array.isArray(imported)) return toolError(imported);
    const radiator = imported?.radiator ?? (catalogueId ? await readRadiator(assets, catalogueId) : ["Supply one passive radiator."]);
    if (Array.isArray(radiator)) return toolError(radiator);
    radiator.resolve(engine.pr, defaultAir());
    return result({
      manufacturer: radiator.brand.value,
      model: radiator.model.value,
      catalogueWarning: catalogueId ? passiveRadiators.find((row) => row.uuid === catalogueId)?.dq : null,
      fields: fieldMarks(radiator.spec),
      invalidFigures: radiator.spec.invalidFigures,
      excursionNotes: (["Xmax", "Xlim"] as const).flatMap((field) => {
        const { problem } = radiator.spec.excursionLimit(field, engine.pr);
        return problem === undefined ? [] : [{ field, message: problem }];
      }),
      importNotes: imported?.notes ?? [],
    });
  });

  registerTool("search_passive_radiators", {
    description: "Find catalogue passive radiators by name, maximum free-air resonance and minimum piston area. Returns complete specs. When Xmax is missing, an entered Xlim supplies the project Xmax, as in OpenISD.",
    inputSchema: z.strictObject({
      query: z.string().trim().min(1).max(100).optional(),
      maxFs_hz: z.number().positive().optional(),
      minSd_m2: z.number().positive().optional(),
      minOneWayXmax_m: z.number().positive().optional(),
      minOneWayVd_m3: z.number().positive().optional(),
      limit: z.number().int().min(1).max(25).default(10),
      offset: z.number().int().nonnegative().default(0),
    }),
    annotations: readOnly,
  }, async ({ query, maxFs_hz, minSd_m2, minOneWayXmax_m, minOneWayVd_m3, limit, offset }) => {
    const terms = query?.toLowerCase().split(/\s+/) ?? [];
    const index = passiveRadiatorFinderSpecs as Record<string, Record<string, { state: string; value?: unknown } | null>>;
    const normalised = (row: (typeof passiveRadiators)[number]) => {
      const spec = index[row.uuid];
      const xmax = spec?.Xmax_m?.value;
      const fallback = typeof xmax !== "number" && typeof spec?.Xlim_m?.value === "number";
      const value = fallback ? spec.Xlim_m!.value : xmax;
      const convention = fallback ? spec.Xlim_convention : spec?.Xmax_convention;
      return oneWayTravel(oneWay(typeof value === "number" ? value : null,
        typeof convention?.value === "string" ? convention.value : fallback && convention?.state !== "L" ? "one-way" : null),
      row.Sd_m2);
    };
    const matches = passiveRadiators.filter((row) => {
      const travel = normalised(row);
      return (
      terms.every((term) => row.name.toLowerCase().includes(term)) &&
      (maxFs_hz === undefined || (row.Fs_hz !== null && row.Fs_hz <= maxFs_hz)) &&
      (minSd_m2 === undefined || (row.Sd_m2 !== null && row.Sd_m2 >= minSd_m2)) &&
      (minOneWayXmax_m === undefined || (travel.oneWayXmax_m ?? -Infinity) >= minOneWayXmax_m) &&
      (minOneWayVd_m3 === undefined || (travel.oneWayVd_m3 ?? -Infinity) >= minOneWayVd_m3));
    });
    const page = matches.slice(offset, offset + limit);
    const records = await readDeviceRecords(assets, page.map((row) => row.uuid));
    const devices = [];
    for (const [index, row] of page.entries()) {
      const record = records[index];
      const storedSpecs = record?.specs["passive-radiator"];
      if (!storedSpecs) return toolError([`Radiator specifications are unavailable for ${row.name} (${row.uuid}).`]);
      const radiator = OpenISDPassiveRadiatorStandalone.fromConformingRecord(record);
      if (Array.isArray(radiator)) return toolError(radiator);

      const { spec } = radiator;
      const useXlim = spec.Xmax_m.value === null && spec.pickedXmax_m !== null;
      if (useXlim) spec.adoptDatasheetFigures();
      const convention = spec.excursionConvention("Xmax");
      const xmax = spec.Xmax_m.value;
      const type = excursionTypeForDisplay("Xmax", convention, xmax !== null, "one-way", spec.Xmax_m.calculated);
      const specs = useXlim ? {
        ...storedSpecs,
        Xmax_m: { state: "C", value: xmax, precision: spec.Xmax_m.precision ?? undefined },
        Xmax_convention: convention?.state === "N" || convention === undefined
          ? { state: "C", value: "one-way" }
          : convention,
      } : storedSpecs;
      devices.push({ ...row, specs, ...normalised(row), Xmax_m: xmax, Xmax_convention: type.value || null,
        ...(useXlim ? { Xmax_source: "Xlim" } : {}) });
    }
    return result({ total: matches.length, devices,
      nextOffset: offset + limit < matches.length ? offset + limit : null });
  });

  registerTool("add_driver", {
    description: "Create and validate a custom driver. Returns native .owdr file text to save or use in later tools, plus optional WinISD .wdr text. This creates a portable file in the caller, with no shared library writes.",
    inputSchema: z.strictObject({
      manufacturer: z.string().trim().max(80).default(""),
      model: z.string().trim().min(1).max(100),
      specs: customSpecs,
      Xmax_convention: z.enum(["one-way", "peak-to-peak"]).optional(),
      winisdExport: z.boolean().default(false),
    }),
    annotations: readOnly,
  }, ({ manufacturer, model, specs, Xmax_convention, winisdExport }) => {
    const driver = OpenISDDriver.empty(engine);
    driver.brand.set(manufacturer);
    driver.model.set(model);
    for (const name of customSpecs.keyof().options) {
      const stated = specs[name];
      if (stated !== undefined) driver.specs[name].set(stated);
    }
    if (Xmax_convention) driver.specs.setExcursionConvention("Xmax", Xmax_convention);
    const wdr = winisdExport ? driver.toWdrIniText() : undefined;
    return result({ owdr: driver.toOwdrText(), issues: driver.issues(), ...(wdr ? { wdr } : {}) });
  });
}

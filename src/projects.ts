import type { RegisterTool } from "./register-tool";
import {
  ExcursionLimit_mm, F3Limit_hz, OpenISDPassiveRadiatorStandalone, OpenISDProject, ProjectBuilder, ProjectSummary,
  TuneLimits, VentDiameterLimit_cm, VentLengthLimit_cm, VentSpeedLimit_m_per_s, VolumeLimit_L, WinIsdProjectConverter,
  type Precise, type Readable, type Vent,
} from "@openisd/design";
import { winisdTextToBytes } from "@openisd/design/winisd";
import { z } from "zod";
import { driverInput, nativeText, readDriver, readRadiator, toolError, type Assets } from "./devices";
import { filterSchema } from "./filters";
import { engine, result, RESONANCE_WITH_LOSSES, RESONANCE_WITH_NO_LOSSES } from "./physics";
import { LOSSLESS_Q } from "@openisd/design/fields";
import { openInAppLink } from "./share-link";

const positive = z.number().positive();
const converter = new WinIsdProjectConverter(engine);
const count = z.number().int().min(1).max(64);
const sealedLosses = z.strictObject({ Ql: positive.optional(), Qa: positive.optional() });
const ventedLosses = sealedLosses.extend({ Qp: positive.optional() });
const portSettings = {
  count: count.default(1),
  length_m: positive.optional(),
  endCorrection: z.number().nonnegative().optional(),
};
const port = z.discriminatedUnion("shape", [
  z.strictObject({ shape: z.literal("round"), diameter_m: positive, ...portSettings }),
  z.strictObject({ shape: z.literal("slotted"), width_m: positive, height_m: positive, ...portSettings }),
]);
const tunedChamber = z.strictObject({
  volume_m3: positive,
  tuning_hz: positive.optional(),
  port,
  losses: ventedLosses.optional(),
}).refine(({ tuning_hz, port }) => Boolean(tuning_hz) !== Boolean(port.length_m), "Choose target tuning or physical port length.");

export const enclosure = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("sealed"), volume_m3: positive.optional(), Qtc: positive.optional(),
    resonance_hz: positive.optional(), losses: sealedLosses.optional(),
  }).refine((s) => [s.volume_m3, s.Qtc, s.resonance_hz].filter((v) => v !== undefined).length === 1,
    "Choose volume, target Qtc or resonance."),
  z.strictObject({
    type: z.literal("vented"), volume_m3: positive.optional(), tuning_hz: positive.optional(), port,
    alignment: z.enum(["bb4", "qb3", "c4", "ebs3", "ebs6"]).optional(), losses: ventedLosses.optional(),
  }).refine((s) => s.alignment
    ? s.volume_m3 === undefined && s.tuning_hz === undefined && s.port.length_m === undefined
    : s.volume_m3 !== undefined && Boolean(s.tuning_hz) !== Boolean(s.port.length_m),
  "Choose an alignment with port cross-section, or a volume with tuning or port length."),
  z.strictObject({
    type: z.literal("bandpass4"),
    rear: z.strictObject({ volume_m3: positive, losses: sealedLosses.optional() }), front: tunedChamber,
    Qicl: positive.optional(),
  }),
  z.strictObject({ type: z.literal("bandpass6"), rear: tunedChamber, front: tunedChamber, Qicl: positive.optional() }),
  z.strictObject({
    type: z.literal("abc"), rear: tunedChamber, front: tunedChamber, Qicl: positive.optional(),
    connectingPort: port.refine((p) => p.length_m !== undefined, "Set the physical connecting-port length."),
  }),
  z.strictObject({
    type: z.literal("box-passive-radiator"),
    radiator: z.strictObject({ catalogueId: z.uuid().optional(), owdr: nativeText.optional() })
      .refine((r) => Boolean(r.catalogueId) !== Boolean(r.owdr), "Choose a catalogue radiator or .owdr file."),
    volume_m3: positive, count: count.default(1), tuning_hz: positive.optional(),
    addedMass_kg: z.number().nonnegative().optional(), losses: sealedLosses.optional(),
  }).refine((s) => (s.tuning_hz !== undefined) !== (s.addedMass_kg !== undefined), "Choose target tuning or added mass."),
]);

export const designInput = z.strictObject({
  name: z.string().trim().min(1).max(120).optional(),
  driver: driverInput,
  box: enclosure,
  driverCount: count.default(1),
  wiring: z.enum(["parallel", "series"]).optional().describe("Wiring between multiple drivers. Does not set individual voice-coil wiring."),
  loading: z.enum(["standard", "isobaric"]).optional(),
  driveVoltage_V: positive.optional(),
  drivePower_W: positive.optional(),
  sourceResistance_ohm: z.number().nonnegative().optional(),
  sourceResistanceAtDriver: z.boolean().optional(),
  coilTemperatureRise_K: z.number().optional(),
  driverAddedMass_kg: z.number().nonnegative().optional(),
  circuit: z.enum(["winisd", "gyrator", "winisdGyrator"]).optional(),
  transmissionLinePorts: z.boolean().optional(),
  forceFlatResponse: z.boolean().optional(),
  environment: z.strictObject({
    temperature_K: positive.optional(), humidity_pct: z.number().min(0).max(100).optional(),
    pressure_Pa: positive.optional(),
  }).optional(),
  filters: z.array(filterSchema).max(16).optional(),
}).refine((s) => s.driveVoltage_V === undefined || s.drivePower_W === undefined, "Choose drive voltage or power.");

export type Design = z.output<typeof designInput> & { coilWiring?: "parallel" | "series" };
type Port = z.output<typeof port>;
type LossFields = { Ql: { set(v: number): void }; Qa: { set(v: number): void }; Qp?: { set(v: number): void } };

function setNumber(value: number | undefined, field: { set(v: number): void } | undefined) {
  if (value !== undefined) field?.set(value);
}

function applyLosses(fields: LossFields, losses: z.output<typeof ventedLosses> | undefined) {
  setNumber(losses?.Ql, fields.Ql);
  setNumber(losses?.Qa, fields.Qa);
  setNumber(losses?.Qp, fields.Qp);
}

function applyPort(target: Vent, source: Port) {
  target.shape.set(source.shape);
  if (source.shape === "round") {
    target.diameter_m.set(source.diameter_m);
  } else {
    target.width_m.set(source.width_m);
    target.height_m.set(source.height_m);
  }
  target.count.set(source.count);
  setNumber(source.endCorrection, target.endCorrection_m);
  setNumber(source.length_m, target.length_m);
}

function applySettings(project: OpenISDProject, input: Design) {
  if (input.name) project.name.set(input.name);
  if (input.wiring) project.driverWiring.set(input.wiring);
  if (input.coilWiring && project.coilWiring.canChoose) project.coilWiring.choose(input.coilWiring);
  // The rest read nothing calculated, so the project is solved once for all of them.
  project.bulkUpdate(() => applyPlainSettings(project, input));
}

function applyPlainSettings(project: OpenISDProject, input: Design) {
  if (input.loading) project.loading.set(input.loading);
  if (input.circuit) project.circuitModel.set(input.circuit);
  if (input.filters) project.filters.set(input.filters);
  if (input.transmissionLinePorts !== undefined) project.useTransmissionLinePortModel.set(input.transmissionLinePorts);
  if (input.forceFlatResponse !== undefined) project.forceFlatResponse.set(input.forceFlatResponse);
  if (input.sourceResistanceAtDriver !== undefined) project.rgAtDriverSide.set(input.sourceResistanceAtDriver);
  setNumber(input.sourceResistance_ohm, project.Rs_ohm);
  setNumber(input.coilTemperatureRise_K, project.vcTempRise_K);
  setNumber(input.driverAddedMass_kg, project.driverAddedMass_kg);
  setNumber(input.environment?.temperature_K, project.envTempK);
  setNumber(input.environment?.humidity_pct, project.envHumidityPct);
  setNumber(input.environment?.pressure_Pa, project.envPressurePa);
  setNumber(input.driveVoltage_V, project.driveVoltage_V);
  setNumber(input.drivePower_W, project.powerDrive_W);
}

export async function buildProject(assets: Assets, input: Design): Promise<OpenISDProject | string[]> {
  const driver = await readDriver(assets, input.driver);
  if (Array.isArray(driver)) return driver;
  const builder = new ProjectBuilder(driver, engine);
  const box = input.box;
  switch (box.type) {
    case "sealed": {
      const layout = builder.sealed().driverCount(input.driverCount);
      if (box.volume_m3 !== undefined) layout.volume_m3(box.volume_m3);
      const project = layout.build();
      applySettings(project, input);
      const sealed = project.box.sealed;
      project.bulkUpdate(() => {
        applyLosses(sealed.losses, box.losses);
        setNumber(box.Qtc, sealed.q_tc);
        setNumber(box.resonance_hz, sealed.resonance_hz);
      });
      return project;
    }
    case "vented": {
      const layout = builder.vented().driverCount(input.driverCount);
      if (box.volume_m3 !== undefined) layout.volume_m3(box.volume_m3);
      const project = layout.build();
      applySettings(project, input);
      const vented = project.box.vented;
      project.bulkUpdate(() => {
        applyLosses(vented.losses, box.losses);
        applyPort(vented.vent, box.port);
      });
      if (box.alignment) {
        const designed = project.driver.ventedDesign(box.alignment, project.driveLoad, vented.losses.Ql.value);
        if (!designed) return ["The project driver could not supply the parameters for this alignment."];
        project.bulkUpdate(() => {
          vented.volume_m3.set(designed.Vb);
          vented.tuning_goal_hz.set(designed.Fb);
        });
      } else {
        setNumber(box.tuning_hz, vented.tuning_goal_hz);
      }
      return project;
    }
    case "bandpass4": {
      const project = builder.bandpass4().driverCount(input.driverCount)
        .rearVolume_m3(box.rear.volume_m3).frontVolume_m3(box.front.volume_m3).build();
      applySettings(project, input);
      const bandpass = project.box.bandpass4;
      applyLosses(bandpass.chambers.rear.losses, box.rear.losses);
      applyLosses(bandpass.chambers.front.losses, box.front.losses);
      applyPort(bandpass.vents.front, box.front.port);
      setNumber(box.front.tuning_hz, bandpass.chambers.front.tuning_goal_hz);
      setNumber(box.Qicl, bandpass.Qiclfr);
      return project;
    }
    case "bandpass6":
    case "abc": {
      const layout = box.type === "abc" ? builder.abc() : builder.bandpass6();
      const project = layout.driverCount(input.driverCount)
        .rearVolume_m3(box.rear.volume_m3).frontVolume_m3(box.front.volume_m3).build();
      applySettings(project, input);
      const paired = box.type === "abc" ? project.box.abc : project.box.bandpass6;
      for (const side of ["rear", "front"] as const) {
        applyLosses(paired.chambers[side].losses, box[side].losses);
        applyPort(paired.vents[side], box[side].port);
        setNumber(box[side].tuning_hz, paired.chambers[side].tuning_goal_hz);
      }
      setNumber(box.Qicl, paired.Qiclfr);
      if (box.type === "abc") applyPort(project.box.abc.vents.intra, box.connectingPort);
      return project;
    }
    case "box-passive-radiator": {
      const radiator = box.radiator.catalogueId
        ? await readRadiator(assets, box.radiator.catalogueId)
        : OpenISDPassiveRadiatorStandalone.fromOwdrText(box.radiator.owdr ?? "");
      if (Array.isArray(radiator)) return radiator;
      const project = builder.passiveRadiator().driverCount(input.driverCount)
        .radiator(radiator).volume_m3(box.volume_m3).count(box.count).build();
      applySettings(project, input);
      const passive = project.box.passiveRadiator;
      project.bulkUpdate(() => {
        applyLosses(passive.losses, box.losses);
        setNumber(box.tuning_hz, passive.tuning_goal_hz);
        setNumber(box.addedMass_kg, passive.addedMass_kg);
      });
      return project;
    }
  }
}

async function projectExport(project: OpenISDProject) {
  const owpr = project.toOwprText();
  return { name: project.title(), box: ProjectSummary.of(project), owpr, ...await openInAppLink(owpr) };
}

const grid = z.strictObject({
  fmin: positive.default(10),
  fmax: positive.default(1000),
  N: z.number().int().min(4).max(400).default(80).describe("Number of logarithmic intervals. Both endpoints are returned."),
}).refine((s) => s.fmin < s.fmax && s.fmax <= 100_000, "Choose an increasing frequency range up to 100 kHz.");

const projectSource = {
  owpr: nativeText.optional().describe("OpenISD .owpr file content."),
  wpr: nativeText.optional().describe("WinISD .wpr file content."),
  design: designInput.optional().describe("Build the project from a catalogue or custom driver and enclosure settings."),
};

type Source = { owpr?: string; wpr?: string; design?: Design };

function oneProjectSource(input: Source) {
  return [input.owpr, input.wpr, input.design].filter((source) => source !== undefined).length === 1;
}

function getProject(assets: Assets, input: Source) {
  if (input.design) return buildProject(assets, input.design);
  if (input.wpr) {
    const converted = converter.winIsdProjectToOpenIsdProject(input.wpr);
    return converted.value ?? converted.errors.map((error) => error.message);
  }
  return OpenISDProject.fromOwprText(input.owpr ?? "", engine);
}

const readOnly = { readOnlyHint: true, openWorldHint: false };

export function registerProjectTools(registerTool: RegisterTool, assets: Assets) {
  registerTool("design_box", {
    description: "Build an OpenISD project for any supported enclosure. Return the native project file, app link and data-quality issues.",
    inputSchema: designInput,
    annotations: readOnly,
  }, async (input) => {
    const project = await buildProject(assets, input);
    if (Array.isArray(project)) return toolError(project);
    project.save();
    return result({ ...await projectExport(project), problems: project.problems() });
  });

  registerTool("export_project_link", {
    description: "Generate a clickable link that opens an OpenISD .owpr or WinISD .wpr project in OpenISD. Optionally export WinISD .wpr text with conversion warnings. The project travels in the link itself.",
    inputSchema: z.strictObject({ ...projectSource, includeWpr: z.boolean().default(false) })
      .refine(oneProjectSource, "Supply one design, .owpr project or .wpr project."),
    annotations: readOnly,
  }, async (input) => {
    // Preserve the import notes when this link is the entry point for a WinISD design.
    const imported = input.wpr ? converter.winIsdProjectToOpenIsdProject(input.wpr) : undefined;
    const project = imported ? imported.value : await getProject(assets, input);
    if (Array.isArray(project)) return toolError(project);
    if (project === null) return toolError(imported?.errors.map((issue) => issue.message) ?? ["Could not read the project."]);
    const wpr = input.includeWpr ? converter.openIsdProjectToWinIsdProject(project) : undefined;
    return result({
      ...await projectExport(project),
      ...(imported ? { importIssues: imported.errors, importNotes: imported.notes ?? [] } : {}),
      ...(wpr ? { wpr: wpr.value?.toWpr() ?? null, exportIssues: wpr.errors } : {}),
    });
  });

  registerTool("export_driver_wdr", {
    description: "Export a catalogue driver, a custom .owdr file, or a project's embedded driver as a WinISD .wdr file. Returns the file bytes and any conversion issues.",
    inputSchema: z.strictObject({ ...driverInput.shape, ...projectSource })
      .refine((input) => Object.values(input).filter((source) => source !== undefined).length === 1,
        "Supply one catalogue ID, .owdr driver, design, .owpr project or .wpr project."),
    annotations: readOnly,
  }, async (input) => {
    const project = oneProjectSource(input) ? await getProject(assets, input) : null;
    if (Array.isArray(project)) return toolError(project);
    const driver = project?.driver ?? await readDriver(assets, input);
    if (Array.isArray(driver)) return toolError(driver);
    const { value, errors } = driver.toWdrIniText();
    if (value === null) return toolError(errors.map((issue) => issue.message));

    const name = [driver.brand.value, driver.model.value].filter(Boolean).join(" ");
    const filename = ((name.replace(/[^\w.-]+/g, "_").replace(/^\.+|\.+$/g, "").slice(0, 120)) || "driver") + ".wdr";
    const bytes = winisdTextToBytes(value);
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    const dataBase64 = btoa(binary);
    const mimeType = "application/octet-stream";
    const output = result({ filename, mimeType, dataBase64, issues: errors });
    return {
      ...output,
      content: [...output.content, {
        type: "resource" as const,
        resource: { uri: `urn:openisd:wdr:${encodeURIComponent(filename)}`, mimeType, blob: dataBase64 },
      }],
    };
  });

  const sweepTool = {
    description: "Run OpenISD's project frequency sweep for any of its six box types. Returns all response curves and optionally the maximum SPL and power curves.",
    inputSchema: z.strictObject({ ...projectSource, grid: grid.optional(), maximumCurves: z.boolean().default(false) })
      .refine(oneProjectSource, "Supply one design, .owpr project or .wpr project."),
    annotations: readOnly,
  };
  const runSweep = async (input: z.output<typeof sweepTool.inputSchema>) => {
    const project = await getProject(assets, input);
    if (Array.isArray(project)) return toolError(project);
    const request = input.grid ?? { fmin: 10, fmax: 1000, N: 80 };
    const swept = project.sweep(request);
    const maximum = input.maximumCurves ? maximumCurves(project, request) : undefined;
    return result({
      title: project.title(),
      ...swept,
      ...(swept.values ? { summary: sweepSummary(project, swept.values) } : {}),
      ...(maximum ? { maximum } : {}),
    });
  };
  registerTool("sweep", sweepTool, runSweep);
  registerTool("simulate", sweepTool, runSweep);

  registerTool("check_project_dq", {
    description: "Report the same data-quality problems as the OpenISD Problems panel, including severity and affected fields. Includes import diagnostics and sweep preflight issues.",
    inputSchema: z.strictObject(projectSource).refine(oneProjectSource, "Supply one design, .owpr project or .wpr project."),
    annotations: readOnly,
  }, async (input) => {
    const repaired = input.owpr ? OpenISDProject.fromOwprTextRepairing(input.owpr, engine) : undefined;
    if (Array.isArray(repaired)) return toolError(repaired);
    const imported = input.wpr ? converter.winIsdProjectToOpenIsdProject(input.wpr) : undefined;
    if (imported && !imported.value) return toolError(imported.errors.map((issue) => issue.message));
    const project = repaired?.project ?? imported?.value ?? await getProject(assets, input);
    if (Array.isArray(project)) return toolError(project);
    const preflight = project.sweepPlan({ fmin: 10, fmax: 1000, N: 80 });
    return result({
      title: project.title(),
      problems: project.problems(),
      sweepPreflight: preflight.kind === "blocked"
        ? { status: "blocked", issues: preflight.issues }
        : { status: "ready", issues: preflight.job.issues },
      repairedFields: repaired?.repaired ?? [],
      blankedFields: repaired?.blanked ?? [],
      importIssues: imported?.errors ?? [],
      importNotes: imported?.notes ?? [],
    });
  });

  registerTool("solve_project", {
    description: "Resolve a design or project through OpenISD's normal project solver. Return the active enclosure, tuning, signal and air values with provenance, precision and field diagnostics.",
    inputSchema: z.strictObject(projectSource).refine(oneProjectSource, "Supply one design, .owpr project or .wpr project."),
    annotations: readOnly,
  }, async (input) => {
    const project = await getProject(assets, input);
    if (Array.isArray(project)) return toolError(project);
    if (input.design) project.save();
    return result({
      title: project.title(),
      enclosure: solvedEnclosure(project),
      signal: {
        voltage_V: solvedField(project.driveVoltage_V),
        power_W: solvedField(project.powerDrive_W),
      },
      air: {
        temperature_K: solvedField(project.envTempK),
        humidity_pct: solvedField(project.envHumidityPct),
        pressure_Pa: solvedField(project.envPressurePa),
        speedOfSound_m_per_s: solvedField(project.envC_m_per_s),
        density_kg_per_m3: solvedField(project.envRoo_kg_per_m3),
      },
      boxIssues: project.boxParamsIssues(),
      owpr: project.toOwprText(),
    });
  });

  registerTool("evaluate_design", {
    description: "Evaluate a project with the OpenISD sweep, validation and power/excursion limits. Optional numeric targets grade bass extension, excursion and port speed.",
    inputSchema: z.strictObject({
      ...projectSource, grid: grid.optional(),
      targetF3_hz: positive.optional(), maxExcursion_m: positive.optional(), maxPortSpeed_m_per_s: positive.optional(),
    }).refine(oneProjectSource, "Supply one design, .owpr project or .wpr project."),
    annotations: readOnly,
  }, async (input) => {
    const project = await getProject(assets, input);
    if (Array.isArray(project)) return toolError(project);
    const grid = input.grid ?? { fmin: 10, fmax: 1000, N: 80 };
    const swept = project.sweep(grid);
    const problems = project.problems();
    if (!swept.values) return result({ verdict: "unavailable", problems, issues: swept.issues });
    const summary = sweepSummary(project, swept.values);
    const portSpeeds = [summary.ventSpeed_m_per_s, summary.rearPortSpeed?.value, summary.connectingPortSpeed?.value]
      .filter((value) => value != null);
    const fastestPort = portSpeeds.length ? Math.max(...portSpeeds) : null;
    const checks = [
      limitCheck("F3", summary.F3_hz, input.targetF3_hz),
      limitCheck("Driver excursion", summary.excursion_m, input.maxExcursion_m ?? project.driver.specs.excursionLimit("Xmax").value ?? undefined),
      limitCheck("Port speed", fastestPort,
        fastestPort === null ? input.maxPortSpeed_m_per_s
          : input.maxPortSpeed_m_per_s ?? project.portVelocityLimit_m_per_s.value),
    ].filter((check) => check !== null);
    const verdict = checks.some((check) => check.status === "fail") ? "fail"
      : problems.length || swept.issues.length || checks.some((check) => check.status === "unavailable") ? "review" : "pass";
    return result({ verdict, summary, checks, problems, issues: swept.issues, maximum: maximumCurves(project, grid) });
  });

  registerTool("inspect_project", {
    description: "Inspect the OpenISD project settings, applicable charts and tuning figures. For vented projects, run the app's Tune view with optional limits.",
    inputSchema: z.strictObject({
      ...projectSource, grid: grid.optional(),
      tuneLimits: z.strictObject({
        maxF3_hz: positive.optional(), maxVolume_L: positive.optional(), maxPortSpeed_m_per_s: positive.optional(),
        maxPortLength_cm: positive.optional(), maxExcursion_mm: positive.optional(), minPortDiameter_cm: positive.optional(),
      }).optional(),
    }).refine(oneProjectSource, "Supply one design, .owpr project or .wpr project."),
    annotations: readOnly,
  }, async (input) => {
    const project = await getProject(assets, input);
    if (Array.isArray(project)) return toolError(project);
    const limits = input.tuneLimits;
    const tune = new TuneLimits(
      limits?.maxF3_hz ? F3Limit_hz.of(limits.maxF3_hz) : null,
      limits?.maxVolume_L ? VolumeLimit_L.of(limits.maxVolume_L) : null,
      limits?.maxPortSpeed_m_per_s ? VentSpeedLimit_m_per_s.of(limits.maxPortSpeed_m_per_s) : null,
      limits?.maxPortLength_cm ? VentLengthLimit_cm.of(limits.maxPortLength_cm) : null,
      limits?.maxExcursion_mm ? ExcursionLimit_mm.of(limits.maxExcursion_mm) : null,
      limits?.minPortDiameter_cm ? VentDiameterLimit_cm.of(limits.minPortDiameter_cm) : null,
    );
    return result({
      title: project.title(), box: ProjectSummary.of(project), charts: project.charts,
      problems: project.problems(), boxIssues: project.boxParamsIssues(),
      ventAchievedFb_hz: project.ventAchievedFb.value, ventMaxReachableFb_hz: project.ventMaxReachableFb.value,
      tune: project.tune(input.grid ?? { fmin: 10, fmax: 1000, N: 80 }, tune),
    });
  });
}

function solvedField(field: (Readable<number | null> & Partial<Precise>) | null) {
  return field === null ? null : {
    value: field.value,
    provenance: field.provenance,
    precision: field.precision ?? null,
    issues: field.dq,
  };
}

/** Where a loss value came from: the caller (given), OpenISD's starting value (default), or a loaded project. */
function lossSource(given: { Ql?: number; Qa?: number } | undefined, key: "Ql" | "Qa") {
  return given === undefined ? "project" : given[key] === undefined ? "default" : "given";
}

export function solvedEnclosure(project: OpenISDProject, given?: { Ql?: number; Qa?: number }) {
  const box = project.box;
  const type = box.boxType.value;
  const sealed = type === "sealed" ? box.sealed : type === "bandpass4" ? box.bandpass4.chambers.rear : null;
  const radiator = type === "box-passive-radiator" ? box.passiveRadiator : null;
  const volume = box.sealed.volume_m3.value;
  const noLosses = { Ql: LOSSLESS_Q, Qa: LOSSLESS_Q };
  return {
    type,
    volume_m3: solvedField(box.volumeOf(type)),
    frontVolume_m3: solvedField(box.frontVolumeOf(type)),
    sealed: sealed === null ? null : {
      Fsc_hz: solvedField(sealed.resonance_hz),
      Qtc: solvedField(sealed.q_tc),
      // WinISD reports a bandpass rear chamber with no losses already, so only a sealed box has a second figure.
      ...(type === "sealed" && volume !== null ? {
        meaning: RESONANCE_WITH_LOSSES,
        withNoLosses: {
          Fsc_hz: project.driver.sealedFsc(volume, project.driveLoad, noLosses),
          Qtc: project.driver.sealedQtc(volume, project.driveLoad, noLosses),
          meaning: RESONANCE_WITH_NO_LOSSES,
        },
      } : {}),
      losses: {
        Ql: { value: sealed.losses.Ql.value, source: lossSource(given, "Ql") },
        Qa: { value: sealed.losses.Qa.value, source: lossSource(given, "Qa") },
      },
    },
    ports: box.ventPortsOf(type).map(({ name, vent, tuning_goal_hz }) => ({
      name,
      count: solvedField(vent.count),
      area_m2: solvedField(vent.area_m2),
      length_m: solvedField(vent.length_m),
      effectiveLength_m: vent.effectiveLength_m(),
      tuningGoal_hz: solvedField(tuning_goal_hz),
    })),
    ...(type === "vented" ? { achievedTuning_hz: solvedField(project.ventAchievedFb) } : {}),
    passiveRadiator: radiator === null ? null : {
      count: radiator.count.value,
      tuningGoal_hz: solvedField(radiator.tuning_goal_hz),
      systemTuning_hz: solvedField(radiator.systemTuning_hz),
      addedMass_kg: solvedField(radiator.addedMass_kg),
      resonanceWithAddedMass_hz: solvedField(radiator.resonanceWithAddedMass_hz),
    },
  };
}

function sweepSummary(project: OpenISDProject, sweep: NonNullable<ReturnType<OpenISDProject["sweep"]>["values"]>) {
  return {
    F3_hz: project.rolloffFreq(sweep, 3), F6_hz: project.rolloffFreq(sweep, 6), F10_hz: project.rolloffFreq(sweep, 10),
    passbandSPL_dB: project.passbandRef(sweep.spl), impedancePeak: project.impedancePeak(sweep),
    peakImpedance: peak(sweep.fs, sweep.zmag),
    rearPortSpeed: peak(sweep.fs, sweep.pvRear),
    connectingPortSpeed: peak(sweep.fs, sweep.pvIntra),
    ...project.peaks(sweep),
  };
}

function peak(frequencies: number[], values: number[] | null) {
  if (!values) return null;
  const index = values.reduce((best, value, i) =>
    Number.isFinite(value) && (best < 0 || value > values[best]) ? i : best, -1);
  return index < 0 ? null : { frequency_hz: frequencies[index], value: values[index], index };
}

function maximumCurves(project: OpenISDProject, grid: { fmin: number; fmax: number; N: number }) {
  const curves = project.maxCurves(grid);
  if (!curves.values) return { ...curves, peakSPL: null };
  const values = curves.values;
  // An unbounded point is distinct from the greatest finite limit elsewhere in the sweep.
  const unbounded = values.maxspl.includes(Infinity);
  const highest = unbounded ? null : peak(values.fs, values.maxspl);
  const peakSPL = highest ? {
    frequency_hz: highest.frequency_hz, SPL_dB: highest.value,
    limitingFactor: values.xlim[highest.index] ? "excursion" : "power",
  } : null;
  return { ...curves, peakSPL, unbounded };
}

function limitCheck(metric: string, measured: number | null, maximum: number | undefined) {
  if (maximum === undefined) return null;
  return { metric, measured, maximum, status: measured === null ? "unavailable" : measured <= maximum ? "pass" : "fail" };
}

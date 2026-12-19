import type { RegisterTool } from "./register-tool";
import { FixedAir } from "@openisd/design/engine";
import { z } from "zod";
import { filterSchema } from "./filters";
import { engine, result } from "./physics";

const readOnly = { readOnlyHint: true, openWorldHint: false };
const p = z.number().positive();
const integer = z.number().int().min(1).max(64);
const wiring = z.enum(["series", "parallel"]);
const airProperties = { speedOfSound_m_per_s: p, density_kg_per_m3: p };
const unknownFigure = z.number().nullable().default(null);
const airInput = z.strictObject({
  value: z.number(),
  precision: z.number().nonnegative().default(0).describe("Half-width of the stated reading."),
}).optional();

function stated(input: z.output<typeof airInput>) {
  return input ? { kind: "entered" as const, ...input } : { kind: "open" as const };
}

export function registerEngineeringTools(registerTool: RegisterTool) {
  registerTool("solve_air", {
    description: "Resolve air temperature, humidity, pressure, sound speed and density using OpenISD's environment solver. Report the origin and issues for the resolved quantities.",
    inputSchema: z.strictObject({
      temperature_K: airInput, relativeHumidity_pct: airInput, pressure_Pa: airInput,
      speedOfSound_m_per_s: airInput, density_kg_per_m3: airInput,
    }),
    annotations: readOnly,
  }, (s) => result({
    ...engine.environment.solveAir({
      tempK: stated(s.temperature_K), humidityPct: stated(s.relativeHumidity_pct), pressurePa: stated(s.pressure_Pa),
      c: stated(s.speedOfSound_m_per_s), rho: stated(s.density_kg_per_m3),
    }),
    defaults: engine.environment.defaults(),
  }));

  registerTool("drive_signal", {
    description: "Convert between amplifier voltage and system power with driver count, array wiring, voice-coil resistance and source resistance.",
    inputSchema: z.strictObject({
      voltage_V: p.optional(), power_W: p.optional(), Re_ohm: p,
      driverCount: integer.default(1), wiring: wiring.default("parallel"),
      sourceResistance_ohm: z.number().nonnegative().default(0),
      sourceResistanceAtDriver: z.boolean().default(false),
    }).refine((s) => Boolean(s.voltage_V) !== Boolean(s.power_W), "Choose voltage or power."),
    annotations: readOnly,
  }, ({ voltage_V, power_W, Re_ohm, driverCount, wiring, sourceResistance_ohm, sourceResistanceAtDriver }) => {
    const args = [driverCount, wiring, Re_ohm, sourceResistance_ohm, sourceResistanceAtDriver] as const;
    const voltage = voltage_V ?? engine.signal.amplifierVoltageFor(power_W!, ...args);
    const power = power_W ?? engine.signal.powerFor(voltage, ...args);
    return result({ voltage_V: voltage, power_W: power,
      issues: [...engine.signal.driveVoltageIssues(voltage), ...engine.signal.drivePowerIssues(power, voltage)] });
  });

  registerTool("passive_radiator_tuning", {
    description: "Compute passive-radiator tuning or the mass to add per radiator for a target tuning. Return the bare-radiator ceiling and mark negative added mass as unreachable. Use infer_radiator_ballast to estimate existing ballast from a measured tuning.",
    inputSchema: z.strictObject({
      Vb_m3: p, Sd_m2: p, Mmd_kg: p, Cms_m_per_N: p, radiatorCount: integer.default(1),
      addedMass_kg: z.number().nonnegative().optional(), targetHz: p.optional(),
      speedOfSound_m_per_s: p, density_kg_per_m3: p,
    }).refine((s) => (s.addedMass_kg !== undefined) !== (s.targetHz !== undefined), "Choose added mass or target tuning."),
    annotations: readOnly,
  }, (s) => {
    const air = new FixedAir({ c: s.speedOfSound_m_per_s, rho: s.density_kg_per_m3 });
    const pr = { Vb: s.Vb_m3, prMmd: s.Mmd_kg, prSd: s.Sd_m2, prCms: s.Cms_m_per_N, prNum: s.radiatorCount, prMadd: 0 };
    const maxTuning_hz = engine.pr.tuning(pr, air);
    const added = s.addedMass_kg ?? engine.pr.addedMass_kg(engine.pr.massForFp(pr, s.targetHz!, air), s.Mmd_kg);
    const tuning = engine.pr.tuning({ ...pr, prMadd: added }, air);
    return result({ addedMass_kg: added, tuning_hz: tuning, reachable: added >= 0, maxTuning_hz,
      freeAirResonance_hz: engine.pr.fsWithMass(s.Mmd_kg, added, s.Cms_m_per_N) });
  });

  registerTool("driver_motor", {
    description: "Calculate reference efficiency, sensitivity, EBP, source-loaded Qts and voice-coil resistance after heating.",
    inputSchema: z.strictObject({
      Fs_hz: p, Vas_m3: p, Qes: p, Qms: p, Qts: p, Re_ohm: p, speedOfSound_m_per_s: p, density_kg_per_m3: p,
      sourceResistance_ohm: z.number().nonnegative().default(0),
      temperatureRise_K: z.number().default(0), coilTemperatureCoefficient_per_K: z.number().nonnegative().default(0),
    }),
    annotations: readOnly,
  }, (s) => {
    const air = new FixedAir({ c: s.speedOfSound_m_per_s, rho: s.density_kg_per_m3 });
    const ebp = engine.driver.ebp(s.Fs_hz, s.Qes);
    const efficiency = engine.driver.referenceEfficiency(s.Fs_hz, s.Vas_m3, s.Qes, air);
    const hotRe = engine.driver.hotRe(s.Re_ohm, s.coilTemperatureCoefficient_per_K, s.temperatureRise_K);
    return result({
      EBP_hz: ebp, enclosureSuitability: engine.driver.ebpSuitability(ebp), efficiency,
      referenceSensitivity_dB: engine.driver.splFromEfficiency(efficiency, air), hotRe_ohm: hotRe,
      sourceLoadedQts: engine.driver.sourceLoadedQts(s.Qms, s.Qes, s.Re_ohm, s.sourceResistance_ohm, s.Qts),
    });
  });

  registerTool("convert_voice_coil_wiring", {
    description: "Convert a driver's measured motor parameters between series and parallel voice-coil wiring using the OpenISD driver engine.",
    inputSchema: z.strictObject({
      Re_ohm: p, BL_Tm: p, Le_H: z.number().nonnegative().nullable().default(null),
      Znom_ohm: p.nullable().default(null), coilCount: integer,
      measured: wiring, target: wiring, winisdReBlOnly: z.boolean().default(false),
    }),
    annotations: readOnly,
  }, ({ coilCount, measured, target, winisdReBlOnly, ...motor }) =>
    result({ ...engine.driver.convertWiring(motor, coilCount, measured, target, winisdReBlOnly) }));

  registerTool("driver_what_if", {
    description: "Use OpenISD's What-if solver to predict which driver figures change when one supplied value changes.",
    inputSchema: z.strictObject({
      ...airProperties, figure: z.enum(engine.driver.whatIfFigures), newValue: z.number(),
      shown: z.strictObject({
        Fs_hz: unknownFigure, Vas_m3: unknownFigure, Qes: unknownFigure, Qms: unknownFigure,
        Qts: unknownFigure, SPL_dB: unknownFigure, Mms_kg: unknownFigure, Cms_m_per_N: unknownFigure,
        Rms_kg_per_s: unknownFigure, BL_Tm: unknownFigure, Sd_m2: unknownFigure, Re_ohm: unknownFigure,
      }),
    }),
    annotations: readOnly,
  }, ({ density_kg_per_m3, speedOfSound_m_per_s, figure, newValue, shown }) => {
    const air = new FixedAir({ rho: density_kg_per_m3, c: speedOfSound_m_per_s });
    return result({ figure, newValue, moves: engine.driver.whatIfMoves(figure, newValue, shown, air) });
  });

  registerTool("solve_radiator_specs", {
    description: "Derive missing passive-radiator specifications from the stated values and return consistency issues.",
    inputSchema: z.strictObject({
      ...airProperties,
      specs: z.strictObject({
        Fs_hz: unknownFigure, Qms: unknownFigure, Vas_m3: unknownFigure, Sd_m2: unknownFigure,
        Mms_kg: unknownFigure, Cms_m_per_N: unknownFigure, Rms_kg_per_s: unknownFigure,
      }),
    }),
    annotations: readOnly,
  }, ({ specs, density_kg_per_m3, speedOfSound_m_per_s }) => {
    const air = new FixedAir({ rho: density_kg_per_m3, c: speedOfSound_m_per_s });
    const precision = { Fs_hz: 0, Qms: 0, Vas_m3: 0, Sd_m2: 0, Mms_kg: 0, Cms_m_per_N: 0, Rms_kg_per_s: 0 };
    return result({ solved: engine.pr.solveSpec(specs, air), issues: engine.pr.checkSpec(specs, precision, air) });
  });

  registerTool("filter_settings", {
    description: "Return OpenISD filter defaults, validate filter settings, and return their WinISD representations when available.",
    inputSchema: z.strictObject({ filters: z.array(filterSchema).max(16).optional() }),
    annotations: readOnly,
  }, ({ filters }) => {
    if (!filters) {
      const types = ["lowpass", "highpass", "allpass", "linkwitz", "peaking", "peakHighpass", "staticGain", "raisedCosine", "lowshelf", "highshelf"] as const;
      return result({ defaults: types.map((type) => engine.filters.default(type)) });
    }
    return result({ filters: filters.map((filter) => ({
      filter, label: engine.filters.caption(filter), issue: engine.filters.issue(filter), wpr: engine.filters.wpr(filter),
    })), sweepIssues: engine.filters.orderIssues(filters) });
  });
}

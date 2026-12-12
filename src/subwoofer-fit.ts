import type { OpenISDProject } from "@openisd/design";
import { z } from "zod";
import { FixedAir } from "@openisd/design/engine";
import { engine } from "./physics";

const positive = z.number().positive();
const nonnegative = z.number().nonnegative();
const dimensions = z.strictObject({ width_m: positive, height_m: positive, depth_m: positive });

export const fitInput = z.strictObject({
  external: dimensions.extend({ panelThickness_m: positive }).optional(),
  driverDisplacement_m3: nonnegative.optional().describe("Total for all drivers."),
  bracingDisplacement_m3: nonnegative.optional(),
  radiatorDisplacement_m3: nonnegative.optional().describe("Total for all passive radiators."),
  otherDisplacement_m3: nonnegative.optional(),
  driverDepth_m: positive.optional(),
  driverFrameDiameter_m: positive.optional(),
  driverRearClearance_m: nonnegative.optional(),
  radiatorDepth_m: positive.optional(),
  radiatorRearClearance_m: nonnegative.optional(),
  radiatorFrameDiameter_m: positive.optional(),
  radiatorMountingDepthAvailable_m: positive.optional(),
  maxRadiatorCount: z.number().int().positive().optional(),
  maxAddedMassPerRadiator_kg: nonnegative.optional(),
  componentClearanceConfirmed: z.boolean().optional().describe("The driver, duct, radiators and bracing have known non-interfering positions."),
  port: z.strictObject({
    wallThickness_m: nonnegative.optional(),
    fractionInside: z.number().min(0).max(1).default(1),
    maxLength_m: positive.optional(),
    maxOccupiedVolume_m3: positive.optional(),
    minFirstResonance_hz: positive.optional(),
    layout: z.enum(["straight", "folded"]).default("straight"),
    axis: z.enum(["depth", "width", "height"]).default("depth"),
    mouthClearance_m: nonnegative.optional(),
    foldedBounds: dimensions.optional().describe("Outer installed bounds of the folded duct, including bend and mouth clearance."),
    occupiedVolume_m3: nonnegative.optional().describe("Total occupied volume of duct inside the box, including walls and flares."),
  }).optional(),
});

type Cabinet = z.output<typeof fitInput>;
type Basis = "net" | "gross" | undefined;

function inside(cabinet: Cabinet | undefined) {
  if (!cabinet?.external) return null;
  const { width_m, height_m, depth_m, panelThickness_m } = cabinet.external;
  return { width_m: width_m - 2 * panelThickness_m, height_m: height_m - 2 * panelThickness_m,
    depth_m: depth_m - 2 * panelThickness_m };
}

function ductAreaInside(project: OpenISDProject, cabinet: Cabinet | undefined) {
  const port = cabinet?.port;
  const vent = project.box.vented.vent;
  const thickness = port?.wallThickness_m ?? 0;
  const diameter = (vent.diameter_m.value ?? 0) + 2 * thickness;
  const area = vent.shape.value === "slotted"
    ? ((vent.width_m.value ?? 0) + 2 * thickness) * ((vent.height_m.value ?? 0) + 2 * thickness)
    : Math.PI * diameter ** 2 / 4;
  return area * (vent.count.value ?? 1) * (port?.fractionInside ?? 1);
}

function occupies(project: OpenISDProject, cabinet: Cabinet | undefined) {
  const length = project.box.vented.vent.length_m.value;
  return cabinet?.port?.occupiedVolume_m3 ?? (length === null ? null : ductAreaInside(project, cabinet) * length);
}

export function resolveVolume(project: OpenISDProject, basis: Basis, cabinet: Cabinet | undefined) {
  const type = project.box.boxType.value;
  const volume = project.box.volumeOf(type);
  const specified = volume?.value ?? null;
  const vented = type === "vented";
  const pr = type === "box-passive-radiator";
  const missing: string[] = [];
  const driverDisplacement = project.driver.specs.DVol_m3.value;
  const totalDriverDisplacement = cabinet?.driverDisplacement_m3 ??
    (driverDisplacement === null ? undefined : driverDisplacement * project.nDrivers.value);
  if (totalDriverDisplacement === undefined) missing.push("Driver displacement is unknown.");
  if (cabinet?.bracingDisplacement_m3 === undefined) missing.push("Bracing displacement is unknown.");
  if (pr && cabinet?.radiatorDisplacement_m3 === undefined) missing.push("Radiator displacement is unknown.");
  if (vented && cabinet?.port?.wallThickness_m === undefined && cabinet?.port?.occupiedVolume_m3 === undefined) {
    missing.push("Duct wall thickness or measured occupied volume is unknown.");
  }
  if (vented && cabinet?.port?.layout === "folded" && cabinet.port.occupiedVolume_m3 === undefined) {
    missing.push("Folded duct occupied volume is unknown.");
  }
  const other = (totalDriverDisplacement ?? 0) + (cabinet?.bracingDisplacement_m3 ?? 0)
    + (pr ? cabinet?.radiatorDisplacement_m3 ?? 0 : 0) + (cabinet?.otherDisplacement_m3 ?? 0);
  if (basis !== "gross") return { missingForFit: missing, otherVolume_m3: other };
  if (missing.length) return { missing, missingForFit: missing, otherVolume_m3: other };
  if (!volume || specified === null || !(specified > other)) {
    return { error: "Total internal volume must exceed the known displacements.", missingForFit: missing, otherVolume_m3: other };
  }
  const available = specified - other;
  const enclosure = type === "vented" ? project.box.vented
    : type === "box-passive-radiator" ? project.box.passiveRadiator : project.box.sealed;
  const target = enclosure.volume_m3;
  if (!vented || !project.box.vented.tuning_goal_hz.entered || cabinet?.port?.occupiedVolume_m3 !== undefined) {
    const net = available - (vented ? occupies(project, cabinet) ?? Infinity : 0);
    if (!(net > 0)) return { error: "There is no air volume left after the duct and other displacements.", missingForFit: missing, otherVolume_m3: other };
    target.set(net);
  } else {
    // OpenISD's tuned port length is K / V - E. Substitute it in V + A * length = available.
    const { vent, tuning_goal_hz } = project.box.vented;
    const tuning = tuning_goal_hz.value!;
    const fullLength = vent.lengthForTuning_m(available, tuning);
    const halfLength = vent.lengthForTuning_m(available / 2, tuning);
    if (fullLength === null || halfLength === null) {
      return { missing: ["The port geometry cannot be resolved."], missingForFit: missing, otherVolume_m3: other };
    }
    const area = ductAreaInside(project, cabinet);
    const K = (halfLength - fullLength) * available;
    const sum = available + area * (halfLength - 2 * fullLength);
    const root = Math.sqrt(sum ** 2 - 4 * area * K);
    const roots = [(sum + root) / 2, (sum - root) / 2];
    const net = roots.find((v) => v > 0 && v <= available + 1e-10 && (vent.lengthForTuning_m(v, tuning) ?? -1) > 0);
    if (net === undefined) {
      return { error: "No positive net volume and port length satisfy the gross volume.", missingForFit: missing, otherVolume_m3: other };
    }
    target.set(net);
  }
  return { missingForFit: missing, otherVolume_m3: other };
}

export function measureFit(project: OpenISDProject, cabinet: Cabinet | undefined, volume: ReturnType<typeof resolveVolume>) {
  const failures: string[] = [];
  const unchecked = [...volume.missingForFit];
  const type = project.box.boxType.value;
  const pr = type === "box-passive-radiator";
  const vented = type === "vented";
  const internal = inside(cabinet);
  const netVolume_m3 = project.box.volumeOf(type)?.value ?? null;
  const ductVolume_m3 = vented ? occupies(project, cabinet) : 0;
  const minimumGrossVolume_m3 = netVolume_m3 === null ? null
    : netVolume_m3 + (ductVolume_m3 ?? 0) + volume.otherVolume_m3;
  const grossVolume_m3 = netVolume_m3 !== null && ductVolume_m3 !== null && !volume.missingForFit.length
    ? minimumGrossVolume_m3 : null;
  const internalCapacity_m3 = internal && Math.min(internal.width_m, internal.height_m, internal.depth_m) > 0
    ? internal.width_m * internal.height_m * internal.depth_m : null;
  const compare = (name: string, need: number | null | undefined, available: number | null | undefined) => {
    if (need == null || available == null) unchecked.push(name + " was not verified.");
    else if (need > available + 1e-8) failures.push(name + " exceeds the available space or limit.");
  };
  if (internal && internalCapacity_m3 === null) failures.push("Panel thickness leaves no positive internal dimensions.");
  if (internalCapacity_m3 !== null && minimumGrossVolume_m3 !== null && minimumGrossVolume_m3 > internalCapacity_m3 + 1e-8) {
    failures.push("Net volume plus known displacement exceeds cabinet capacity.");
  }
  if (internalCapacity_m3 === null) unchecked.push("Cabinet dimensions were not verified.");
  if ((vented || pr || project.nDrivers.value > 1) && !cabinet?.componentClearanceConfirmed) {
    unchecked.push("Component placement and interference were not verified.");
  }
  const driverDepth = cabinet?.driverDepth_m ?? project.driver.specs.Depth_m.value;
  compare("Driver mounting depth", driverDepth === null ? null : driverDepth + (cabinet?.driverRearClearance_m ?? 0),
    internal?.depth_m);
  const frame = cabinet?.driverFrameDiameter_m;
  if (internal && frame) {
    const outer = cabinet!.external!;
    const across = Math.floor(outer.width_m / frame);
    const down = Math.floor(outer.height_m / frame);
    if (across * down < (project.nDrivers.value ?? 1)) unchecked.push("Driver positions on the baffle were not verified.");
    if (frame > Math.min(outer.width_m, outer.height_m)) failures.push("A driver frame exceeds the baffle dimensions.");
  } else unchecked.push("Driver frame fit was not verified.");
  if (vented) {
    const port = cabinet?.port;
    const vent = project.box.vented.vent;
    const length = vent.length_m.value;
    if (port?.maxLength_m !== undefined) compare("Port length", length, port.maxLength_m);
    if (port?.maxOccupiedVolume_m3 !== undefined) compare("Duct occupied volume", ductVolume_m3, port.maxOccupiedVolume_m3);
    if (port?.minFirstResonance_hz !== undefined) {
      const c = project.envC_m_per_s.value;
      const rho = project.envRoo_kg_per_m3.value;
      const resonance = length === null || c === null || rho === null ? null
        : engine.vent.firstResonance_hz(length, new FixedAir({ c, rho }));
      compare("Required minimum first port resonance", port.minFirstResonance_hz, resonance);
    }
    if (port?.layout === "folded") {
      for (const axis of ["width_m", "height_m", "depth_m"] as const) {
        compare("Folded duct " + axis, port.foldedBounds?.[axis], internal?.[axis]);
      }
      if (!port.foldedBounds) unchecked.push("Folded duct bend and mouth clearance were not verified.");
    } else {
      const axis = port?.axis ?? "depth";
      const clearance = port?.mouthClearance_m;
      const required = length === null ? null : length * (port?.fractionInside ?? 1) + (clearance ?? 0);
      compare(clearance === undefined ? "Minimum straight port run" : "Straight port run including mouth clearance",
        required, internal?.[`${axis}_m`]);
      if (clearance === undefined) unchecked.push("Port mouth clearance was not verified.");
      const transverse = axis === "depth" ? ["width_m", "height_m"] as const
        : axis === "width" ? ["height_m", "depth_m"] as const : ["width_m", "depth_m"] as const;
      const d = vent.diameter_m.value;
      const w = vent.shape.value === "slotted" ? vent.width_m.value : d;
      const h = vent.shape.value === "slotted" ? vent.height_m.value : d;
      const wall = 2 * (port?.wallThickness_m ?? 0);
      const count = vent.count.value ?? 1;
      if (internal && w && h) {
        if (w + wall > internal[transverse[0]] || h + wall > internal[transverse[1]]) {
          failures.push("Port cross-section exceeds the cabinet dimensions.");
        } else if (Math.floor(internal[transverse[0]] / (w + wall)) * Math.floor(internal[transverse[1]] / (h + wall)) < count) {
          unchecked.push("Port positions were not verified.");
        }
      }
    }
  }
  if (pr) {
    const radiator = project.box.passiveRadiator;
    if (cabinet?.maxRadiatorCount !== undefined) compare("Radiator count", radiator.count.value, cabinet.maxRadiatorCount);
    if (cabinet?.maxAddedMassPerRadiator_kg !== undefined) compare("Added mass per radiator", radiator.addedMass_kg.value, cabinet.maxAddedMassPerRadiator_kg);
    const depth = cabinet?.radiatorDepth_m ?? radiator.radiator.spec.Depth_m.value;
    const clearance = cabinet?.radiatorRearClearance_m;
    compare("Radiator depth and rear travel clearance", depth === null || clearance === undefined ? null : depth + clearance,
      cabinet?.radiatorMountingDepthAvailable_m);
    if (clearance === undefined) unchecked.push("Radiator clearance at the operating excursion was not verified.");
    if (cabinet?.radiatorFrameDiameter_m === undefined || !cabinet.external) unchecked.push("Radiator frame fit was not verified.");
    else if (cabinet.radiatorFrameDiameter_m > Math.max(
      Math.min(cabinet.external.width_m, cabinet.external.height_m),
      Math.min(cabinet.external.width_m, cabinet.external.depth_m),
      Math.min(cabinet.external.height_m, cabinet.external.depth_m),
    )) failures.push("A radiator frame exceeds all cabinet faces.");
  }
  return { netVolume_m3, grossVolume_m3, minimumGrossVolume_m3, ductVolume_m3, internalCapacity_m3, failures, unchecked };
}

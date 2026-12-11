type RecordValue = Record<string, unknown>;

function record(value: unknown): RecordValue | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : undefined;
}

function setLegacyExcursion(specs: RecordValue, warnings: Set<string>, field: "Xmax" | "Xlim") {
  const key = `${field}_m`;
  const conventionKey = `${field}_convention`;
  const measurement = record(specs[key]);
  const convention = record(specs[conventionKey]);
  delete specs[conventionKey];
  if (typeof measurement?.value !== "number") return;
  if (convention?.value === "peak-to-peak") {
    measurement.value /= 2;
    if (typeof measurement.precision === "number") measurement.precision /= 2;
    warnings.add(`${field} was converted from peak-to-peak to one-way for the live OpenISD app.`);
  } else if (measurement.state !== "C" && convention?.state !== "L" && convention?.value !== "one-way") {
    delete specs[key];
    warnings.add(`${field} has no excursion convention. The live link leaves it unset because that app treats an entered limit as one-way. The native project preserves the original.`);
  }
}

function legacyDevice(device: RecordValue | undefined, warnings: Set<string>) {
  if (!device) return;
  if (device.schemaVersion === 7) device.schemaVersion = 6;
  delete device.nominal_size_cm;
  if (device.autoCalculate === false) {
    warnings.add("The live OpenISD version recalculates driver values when opening a link.");
    delete device.autoCalculate;
  }
  const specs = record(device.specs);
  for (const name of ["woofer", "passive-radiator"] as const) {
    const section = record(specs?.[name]);
    if (!section) continue;
    setLegacyExcursion(section, warnings, "Xmax");
    setLegacyExcursion(section, warnings, "Xlim");
    if (name === "woofer" && record(section.Mmd_kg)?.state === "E") {
      const movingMass = record(section.Mms_kg);
      if (movingMass?.state === "C" && typeof movingMass.value === "number") {
        movingMass.state = "E";
        warnings.add("The live link carries the resolved moving mass Mms because the live app has no separate Mmd field for this driver.");
      }
    }
    if (name === "woofer") delete section.Mmd_kg;
  }
}

function legacyVolumeFields(box: RecordValue | undefined) {
  if (!box) return;
  for (const name of ["sealed", "vented", "bandpass4", "bandpass6", "abc", "passiveRadiator"] as const) {
    const enclosure = record(box[name]);
    if (!enclosure) continue;
    for (const chamber of [enclosure, record(enclosure.chamber), record(enclosure.rear), record(enclosure.front)]) {
      if (chamber) delete chamber.zeroVolumeEntered;
    }
  }
}

/** The live app reads v6, while the engine writes v7. Only the link uses the compatible project. */
function liveProject(owpr: string) {
  const project = record(JSON.parse(owpr));
  const warnings = new Set<string>();
  if (project?.schemaVersion !== 7) return { text: owpr, warnings: [] };
  project.schemaVersion = 6;
  for (const layer of ["saved", "edited"] as const) {
    const design = record(project[layer]);
    if (!design) continue;
    const box = record(design.box);
    legacyDevice(record(record(design.driverEmbedding)?.device), warnings);
    legacyDevice(record(record(box?.passiveRadiator)?.component), warnings);
    legacyVolumeFields(box);
  }
  return { text: JSON.stringify(project), warnings: [...warnings] };
}

export async function openInAppLink(owpr: string) {
  const link = liveProject(owpr);
  const payload = JSON.stringify({ project: link.text, view: { ui: {} } });
  const stream = new Blob([payload]).stream().pipeThrough(new CompressionStream("gzip"));
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const encoded = btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return { openUrl: `https://openisd.app/#s=${encoded}`, linkWarnings: link.warnings };
}

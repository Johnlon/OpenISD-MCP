import { z } from "zod";
import records from "../public/catalogue.json";
import manifest from "../public/catalogue-manifest.json";

const textFilter = z.string().trim().min(1).max(100);
const bounds = z.strictObject({
  min: z.number().nonnegative().optional(),
  max: z.number().nonnegative().optional(),
});
const ordered = ({ min, max }: { min?: number; max?: number }) =>
  min === undefined || max === undefined || min <= max;
const range = bounds.extend({
  state: z.enum(["E", "C"]).optional().describe("E = entered, C = calculated."),
}).refine(ordered, {
  message: "Minimum must be no greater than maximum.",
});

const ranges = {
  Fs_hz: range.describe("Free-air resonance in Hz.").optional(),
  Qts: range.describe("Total Q at free-air resonance.").optional(),
  Qes: range.optional(),
  Qms: range.optional(),
  Vas_m3: range.describe("Equivalent compliance volume in m³. Divide litres by 1000.").optional(),
  Sd_m2: range.describe("Effective radiating area in m².").optional(),
  Xmax_m: range.describe("Catalogue excursion in metres, using the recorded convention. Set Xmax_convention to compare like with like.").optional(),
  Vd_m3: range.describe("Catalogue displacement volume in m³.").optional(),
  Re_ohm: range.describe("DC resistance in ohms.").optional(),
  Pe_W: range.describe("Rated power in watts.").optional(),
  Znom_ohm: range.describe("Nominal impedance in ohms.").optional(),
  Le_H: range.describe("Voice-coil inductance in henries.").optional(),
  BL_Tm: range.describe("Force factor in T·m.").optional(),
  Mms_kg: range.describe("Moving mass in kg.").optional(),
  Cms_m_per_N: range.describe("Suspension compliance in m/N.").optional(),
};

export const searchInput = z.strictObject({
  query: textFilter.optional().describe("Match all space-separated terms across name, manufacturer and model."),
  manufacturer: textFilter.optional().describe("Exact, case-insensitive manufacturer name."),
  type: textFilter.optional().describe("Exact, case-insensitive catalogue type or category tag."),
  hasDataQualityWarning: z.boolean().optional(),
  discontinued: z.boolean().optional(),
  nominalSize_cm: bounds.refine(ordered, "Minimum must be no greater than maximum.").optional()
    .describe("Declared nominal frame size in centimetres."),
  Xmax_convention: z.enum(["one-way", "peak-to-peak"]).optional(),
  ...ranges,
  offset: z.number().int().nonnegative().default(0),
  limit: z.number().int().min(1).max(25).default(10),
});

const numberFields = Object.keys(ranges) as (keyof typeof ranges)[];

export function normalize(value: string | null) {
  return (value ?? "").normalize("NFKC").toLowerCase().trim();
}

function inRange(value: number | null | undefined, { min, max }: { min?: number; max?: number }) {
  return typeof value === "number" && (min === undefined || value >= min) && (max === undefined || value <= max);
}

const catalogue = records.map((record) => ({
  record,
  terms: normalize([record.name, record.manufacturer, record.model].join(" ")),
  manufacturer: normalize(record.manufacturer),
  types: [record.canonical, ...(record.chips ?? [])].map(normalize),
}));

export const catalogueInfo = { driverCount: records.length, catalogueSha256: manifest.catalogueSha256 };
export const passiveRadiators = manifest.passiveRadiators;
export const passiveRadiatorFinderSpecs = manifest.passiveRadiatorFinderSpecs;
export const catalogueRecords = records;
export const catalogueEntry = (id: string) => records.find((record) => record.uuid === id);

export function searchDrivers(input: z.output<typeof searchInput>) {
  const query = input.query ? normalize(input.query).split(/\s+/) : [];
  const manufacturer = normalize(input.manufacturer ?? null);
  const type = normalize(input.type ?? null);
  const filters = numberFields.flatMap((field) => input[field] ? [[field, input[field]]] as const : []);
  const drivers: typeof records = [];
  let total = 0;

  for (const entry of catalogue) {
    const { record } = entry;
    if (manufacturer && manufacturer !== entry.manufacturer) continue;
    if (type && !entry.types.includes(type)) continue;
    if (!query.every((term) => entry.terms.includes(term))) continue;
    if (input.hasDataQualityWarning !== undefined && record.dq !== input.hasDataQualityWarning) continue;
    if (input.discontinued !== undefined && record.discontinued !== input.discontinued) continue;
    if (input.nominalSize_cm && !inRange(record.nominalSize_cm, input.nominalSize_cm)) continue;
    if (input.Xmax_convention && record.specs.Xmax_convention?.value !== input.Xmax_convention) continue;
    if (!filters.every(([field, filter]) => {
      const spec = record.specs[field];
      return inRange(spec?.value, filter) && (!filter.state || spec?.state === filter.state);
    })) continue;
    if (total >= input.offset && drivers.length < input.limit) drivers.push(record);
    total += 1;
  }

  const end = input.offset + drivers.length;
  return { ...catalogueInfo, total, nextOffset: end < total ? end : null, drivers };
}

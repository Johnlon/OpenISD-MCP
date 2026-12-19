import { engine } from "./physics";
import { z } from "zod";
// The build attaches this file as text (see the Text rule in the wrangler config), so starting the
// server does not parse 2,855 driver rows. It is parsed on the first search and kept.
import cataloguePayload from "../public/catalogue.json";
import manifest from "../public/catalogue-manifest.json";

export const driverSearchGuidance = "For a subwoofer shortlist that asks for high excursion or displacement, use sortBy: oneWayVd_m3 or oneWayXmax_m in the first call. Apply filters for stated requirements such as Fs, Vas and Qts. Add a hard excursion or displacement threshold only if the user supplies one. Sorting keeps matches whose excursion convention is unknown and places them after known values. Quote their raw catalogue values as unverified and never assume an unknown convention is one-way. Leave nominalSize_cm unset unless the user specifies a nominal size restriction. Cabinet width, height, depth and volume are not nominal driver-size limits. Use actual frame and mounting dimensions for cabinet fit. For a catalogue-only shortlist, return the matching records without simulating an enclosure. Omit limit to return 10 results, or request at most 25 per page.";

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
    .describe("Declared nominal driver size in centimetres. This is not a measured frame diameter. Records without a nominal size are excluded when this filter is set."),
  Xmax_convention: z.enum(["one-way", "peak-to-peak"]).optional(),
  oneWayXmax_m: bounds.refine(ordered).optional()
    .describe("Hard range for a stated one-way excursion requirement. Unknown figures are excluded. Use sortBy for a preference."),
  oneWayVd_m3: bounds.refine(ordered).optional()
    .describe("Hard range for a stated one-way displacement requirement. Unknown figures are excluded. Use sortBy for a preference."),
  sortBy: z.enum(["oneWayVd_m3", "oneWayXmax_m"]).optional()
    .describe("Rank matches highest first by known one-way displacement or travel. Unknown values remain in the results after known values."),
  ...ranges,
  offset: z.number().int().nonnegative().default(0),
  limit: z.number().int().min(1).max(25).default(10)
    .describe("Page size. Defaults to 10 and accepts at most 25. Use nextOffset for another page."),
});

const numberFields = Object.keys(ranges) as (keyof typeof ranges)[];

export function normalize(value: string | null) {
  return (value ?? "").normalize("NFKC").toLowerCase().trim();
}

function inRange(value: number | null | undefined, { min, max }: { min?: number; max?: number }) {
  return typeof value === "number" && (min === undefined || value >= min) && (max === undefined || value <= max);
}

type CatalogueRecords = typeof cataloguePayload;
const catalogueText = cataloguePayload as unknown as string;

/** Runs `make` on first use and keeps the answer. */
function once<T>(make: () => T) {
  let made: { value: T } | undefined;
  return () => (made ??= { value: make() }).value;
}

export const catalogueRecords = once(() => JSON.parse(catalogueText) as CatalogueRecords);

const searchable = once(() => catalogueRecords().map((record) => ({
  record,
  travel: normalizedDriverTravel(record),
  terms: normalize([record.name, record.manufacturer, record.model].join(" ")),
  manufacturer: normalize(record.manufacturer),
  types: [record.canonical, ...(record.chips ?? [])].map(normalize),
})));

const rankedCatalogue = {
  oneWayVd_m3: once(() => rankBy("oneWayVd_m3")),
  oneWayXmax_m: once(() => rankBy("oneWayXmax_m")),
};

function rankBy(field: keyof ReturnType<typeof normalizedDriverTravel>) {
  return [...searchable()].sort((a, b) => {
    const left = a.travel[field] ?? -Infinity;
    const right = b.travel[field] ?? -Infinity;
    return left === right ? 0 : right - left;
  });
}

export function oneWay(value: number | null | undefined, convention: string | undefined | null) {
  if (typeof value !== "number") return null;
  return engine.envelope.statedOneWayExcursion(value, convention);
}

export function oneWayTravel(value: number | null, area: number | null | undefined) {
  return { oneWayXmax_m: value, oneWayVd_m3: value !== null && typeof area === "number" ? engine.pr.displacement(area, value) : null };
}

export function normalizedDriverTravel(record: CatalogueRecords[number]) {
  return oneWayTravel(oneWay(record.specs.Xmax_m?.value, record.specs.Xmax_convention?.value), record.specs.Sd_m2?.value);
}

export const catalogueInfo = { driverCount: manifest.driverCount, catalogueSha256: manifest.catalogueSha256 };
export const passiveRadiators = manifest.passiveRadiators;
export const passiveRadiatorFinderSpecs = manifest.passiveRadiatorFinderSpecs;
export const catalogueEntry = (id: string) => catalogueRecords().find((record) => record.uuid === id);

/** Whether `id` is a catalogue driver, read from the text without parsing it: every row starts with its uuid. */
export function isCatalogueDriver(id: string) {
  return /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id) && catalogueText.includes(`{"uuid":"${id}","path"`);
}

export function searchDrivers(input: z.output<typeof searchInput>) {
  const query = input.query ? normalize(input.query).split(/\s+/) : [];
  const manufacturer = normalize(input.manufacturer ?? null);
  const type = normalize(input.type ?? null);
  const filters = numberFields.flatMap((field) => input[field] ? [[field, input[field]]] as const : []);
  const drivers: CatalogueRecords[number][] = [];
  let total = 0;

  for (const entry of input.sortBy ? rankedCatalogue[input.sortBy]() : searchable()) {
    const { record, travel } = entry;
    if (manufacturer && manufacturer !== entry.manufacturer) continue;
    if (type && !entry.types.includes(type)) continue;
    if (!query.every((term) => entry.terms.includes(term))) continue;
    if (input.hasDataQualityWarning !== undefined && record.dq !== input.hasDataQualityWarning) continue;
    if (input.discontinued !== undefined && record.discontinued !== input.discontinued) continue;
    if (input.nominalSize_cm && !inRange(record.nominalSize_cm, input.nominalSize_cm)) continue;
    if (input.Xmax_convention && record.specs.Xmax_convention?.value !== input.Xmax_convention) continue;
    if (input.oneWayXmax_m && !inRange(travel.oneWayXmax_m, input.oneWayXmax_m)) continue;
    if (input.oneWayVd_m3 && !inRange(travel.oneWayVd_m3, input.oneWayVd_m3)) continue;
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

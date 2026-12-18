import {
  DEFAULT_NEW_PROJECT_QA, DEFAULT_NEW_PROJECT_VENTED_QL, DEFAULT_SOURCE_RESISTANCE_OHM,
} from "@openisd/design/fields";

/** The values OpenISD itself starts a new box and signal source with. Every tool that needs a value the caller left
 *  out uses these, so the same box gives the same answer from every tool. */
export const BOX_LOSS_DEFAULTS = Object.freeze({ Ql: DEFAULT_NEW_PROJECT_VENTED_QL, Qa: DEFAULT_NEW_PROJECT_QA });
export const SOURCE_RESISTANCE_DEFAULT_OHM = DEFAULT_SOURCE_RESISTANCE_OHM;

export type Declared = { value: number; source: "given" | "default" | "project"; provenance: "E" | "C" };

/** The app's own letters: E when a person entered the value (or the loaded project holds it), C when OpenISD derived or defaulted it. */
export function provenanceOf(source: Declared["source"]): Declared["provenance"] {
  return source === "default" ? "C" : "E";
}

export function declared(value: number, given: number | undefined, fallback: Declared["source"] = "default"): Declared {
  const source = given === undefined ? fallback : "given";
  return { value, source, provenance: provenanceOf(source) };
}

export const DEFAULTS_TEXT = `Anything left out uses OpenISD's own defaults: box leakage Ql ${BOX_LOSS_DEFAULTS.Ql}, box absorption Qa ${BOX_LOSS_DEFAULTS.Qa} and source resistance ${SOURCE_RESISTANCE_DEFAULT_OHM} Ω. These are the values WinISD starts a new box and signal source with, so a project built here matches one started in WinISD. The result states each value it used: source says given or default, and provenance uses the OpenISD app's letters (E you entered it, C OpenISD calculated or defaulted it).`;

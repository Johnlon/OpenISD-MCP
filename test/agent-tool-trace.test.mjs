import assert from "node:assert/strict";
import { test } from "node:test";
import { rankedOnFirstSearch, summarizeToolTrace } from "../scripts/agent-tool-trace.mjs";

const call = (tool, args = {}, payload = {}) =>
  ({ tool, arguments: args, status: "completed", result: { structuredContent: payload } });

test("catalogue lookups can precede the right engineering tool", () => {
  const trace = summarizeToolTrace([
    call("search_drivers", { query: "woofer" }, { total: 1 }),
    call("optimise_design", {}, { status: "no_verified_candidate" }),
  ], "optimise_design");
  assert.equal(trace.firstTool, "search_drivers");
  assert.equal(trace.firstRelevantTool, "optimise_design");
  assert.equal(trace.firstRelevantSucceeded, true);
  assert.equal(trace.failedCalls, 0);
});

test("later adoption preserves evidence of earlier calls and repeated work", () => {
  const error = { tool: "optimise_design", status: "completed", result: { isError: true } };
  const trace = summarizeToolTrace([
    call("vent_port_length", { port: { a: 1, b: 2 } }),
    call("vent_port_length", { port: { b: 2, a: 1 } }),
    error,
    call("optimise_design"),
  ], "optimise_design");
  assert.equal(trace.adopted, true);
  assert.equal(trace.firstRelevantSucceeded, false);
  assert.equal(trace.otherCalculationsBeforeExpected, 2);
  assert.equal(trace.duplicateCalls, 2);
  assert.equal(trace.failedCalls, 1);
});

test("an empty search and later ranking do not count as ranking on the first search", () => {
  const sorted = call("search_drivers", { sortBy: "oneWayVd_m3" }, { total: 2 });
  const first = { tool: "search_drivers", arguments: { oneWayXmax_m: { min: 0.008 } }, status: "completed",
    result: { content: [{ type: "text", text: '{"total":0}' }] } };
  assert.equal(rankedOnFirstSearch([first, sorted]), false);
  assert.equal(rankedOnFirstSearch([sorted]), true);
  assert.equal(rankedOnFirstSearch([call("search_drivers", { sortBy: "oneWayVd_m3", Vd_m3: { min: 0.0001 } })]), false);
  assert.equal(summarizeToolTrace([first, sorted], "search_drivers").emptySearches, 1);
});

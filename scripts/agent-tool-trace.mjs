const catalogueTools = new Set(["search_drivers", "get_driver", "search_passive_radiators", "get_passive_radiator"]);
const travelFields = ["oneWayXmax_m", "oneWayVd_m3", "Xmax_m", "Vd_m3"];
const rankingFields = new Set(["oneWayXmax_m", "oneWayVd_m3"]);

function orderedKeys(_, value) {
  return value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value;
}

function readToolOutput(result) {
  if (result?.structuredContent) return result.structuredContent;
  const blocks = typeof result?.content === "string"
    ? [{ type: "text", text: result.content }] : result?.content ?? [];
  for (const block of blocks) {
    if (block.type !== "text") continue;
    try {
      const data = JSON.parse(block.text);
      if (data && typeof data === "object") return data;
    } catch { /* Tool output can be plain text. */ }
  }
  return null;
}

function completed(call) {
  return call?.status === "completed" && !call.result?.isError;
}

export function summarizeToolTrace(calls, expectedTool) {
  const firstRelevant = catalogueTools.has(expectedTool) ? calls[0]
    : calls.find(({ tool }) => !catalogueTools.has(tool));
  const expectedIndex = calls.findIndex((call) => call.tool === expectedTool && completed(call));
  const before = expectedIndex === -1 ? calls : calls.slice(0, expectedIndex);
  const seen = new Set();
  let duplicateCalls = 0;
  let emptySearches = 0;
  let failedCalls = 0;
  for (const call of calls) {
    const key = JSON.stringify([call.tool, call.arguments ?? {}], orderedKeys);
    if (seen.has(key)) duplicateCalls++;
    seen.add(key);
    if (!completed(call)) failedCalls++;
    if (catalogueTools.has(call.tool) && completed(call) && readToolOutput(call.result)?.total === 0) emptySearches++;
  }
  return {
    adopted: expectedIndex !== -1,
    firstTool: calls[0]?.tool ?? null,
    firstRelevantTool: firstRelevant?.tool ?? null,
    firstRelevantSucceeded: firstRelevant?.tool === expectedTool && completed(firstRelevant),
    otherCalculationsBeforeExpected: before.filter((call) => !catalogueTools.has(call.tool) && call.tool !== expectedTool).length,
    failedCalls,
    duplicateCalls,
    emptySearches,
  };
}

export function rankedOnFirstSearch(calls) {
  const args = calls.find(({ tool }) => tool === "search_drivers")?.arguments;
  return rankingFields.has(args?.sortBy) && travelFields.every((field) => args[field] === undefined);
}

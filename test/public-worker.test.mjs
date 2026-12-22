import assert from "node:assert/strict";
import { test } from "node:test";
import { unstable_dev } from "wrangler";

async function withWorker(run, mode) {
  const worker = await unstable_dev("src/public-worker.ts", {
    config: "wrangler.public.jsonc",
    ip: "127.0.0.1",
    port: 0,
    logLevel: "error",
    vars: mode ? { MCP_SUBWOOFER_BENCHMARK_MODE: mode } : undefined,
    experimental: { disableExperimentalWarning: true, disableDevRegistry: true },
  });
  try {
    await run(worker);
  } finally {
    await worker.stop();
  }
}

async function rpc(worker, method, params) {
  const response = await worker.fetch("http://127.0.0.1/", {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-protocol-version": "2025-11-25",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body = await response.text();
  assert.equal(response.status, 200, body);
  const message = response.headers.get("content-type")?.startsWith("text/event-stream")
    ? body.split(/\r?\n/).find(line => line.startsWith("data: "))?.slice(6)
    : body;
  assert.ok(message, body);
  const { result, error } = JSON.parse(message);
  assert.ok(result && !error && !result.isError, message);
  return result;
}

test("the standalone Worker serves browser help and MCP tools", async () => {
  await withWorker(async (worker) => {
    const help = await worker.fetch("/", { headers: { accept: "text/html" } });
    assert.match(await help.text(), /https:\/\/github\.com\/Johnlon\/OpenISD-MCP/);
    const result = await rpc(worker, "tools/list", {});
    for (const name of ["search_drivers", "get_driver", "design_box", "sweep", "design_envelope", "optimise_design", "compare_designs"]) {
      assert.ok(result.tools.some(tool => tool.name === name), name);
    }
    const prompt = await rpc(worker, "prompts/get", { name: "design_a_subwoofer" });
    assert.match(prompt.messages[0].content.text, /net air volume/);
    assert.match(prompt.messages[0].content.text, /Leave nominalSize_cm unset unless the user specifies/);
    assert.match(prompt.messages[0].content.text, /use sortBy: oneWayVd_m3 or oneWayXmax_m in the first call/);
    assert.match(result.tools.find(({ name }) => name === "search_drivers").description,
      /Leave nominalSize_cm unset unless the user specifies/);
    assert.match(result.tools.find(({ name }) => name === "vent_port_length").description, /call optimise_design/);
    assert.match(result.tools.find(({ name }) => name === "vent_port_length").description, /compare_port_geometry/);
    const hello = await rpc(worker, "initialize", { protocolVersion: "2025-11-25",
      capabilities: {}, clientInfo: { name: "worker-test", version: "1" } });
    assert.match(hello.instructions, /Wait for the answer/);
    assert.equal((await worker.fetch("/stats")).status, 404);
  });
});

test("WinISD export is available to clients that consume text tool content", async () => {
  await withWorker(async (worker) => {
    const { content, structuredContent } = await rpc(worker, "tools/call", {
      name: "export_driver_wdr",
      arguments: { catalogueId: "f23215ac-6e42-4e60-9787-13cf5163acdb" },
    });
    assert.deepEqual(content.map(({ type }) => type), ["text"]);
    assert.deepEqual(JSON.parse(content[0].text), structuredContent);
    assert.match(structuredContent.filename, /E150HE-44.*\.wdr$/);
    const wdr = Buffer.from(structuredContent.dataBase64, "base64").toString("latin1");
    assert.match(wdr, /^\[Driver\]/mi);
    assert.match(wdr, /^Fs=40(?:\.0+)?\r?$/mi);
  });
});

test("benchmark configurations isolate the new tools and guidance", async () => {
  await withWorker(async (worker) => {
    const { tools } = await rpc(worker, "tools/list", {});
    assert.ok(tools.some(({ name }) => name === "sweep"));
    assert.ok(!tools.some(({ name }) => name === "design_envelope"));
  }, "baseline");
  await withWorker(async (worker) => {
    const { tools } = await rpc(worker, "tools/list", {});
    const envelope = tools.find(({ name }) => name === "design_envelope");
    assert.ok(envelope);
    assert.doesNotMatch(envelope.description, /Wait for the answer/);
    assert.doesNotMatch(tools.find(({ name }) => name === "search_drivers").description, /Leave nominalSize_cm unset/);
    const { structuredContent } = await rpc(worker, "tools/call", { name: "design_envelope", arguments: {
      operatingBand: { low_hz: 25, high_hz: 100 },
      design: { driver: { catalogueId: "e1c11c41-aaed-4b1f-b6d5-cb4eccd6756f" }, box: { type: "sealed", volume_m3: 0.018 } },
    } });
    assert.equal(structuredContent.status, "needs_clarification");
    assert.equal(structuredContent.questions[0].input, "volumeBasis");
  }, "calculators");
});

test("catalogue search returns full specs and applies the passive radiator Xmax fallback", async () => {
  await withWorker(async (worker) => {
    const search = async (name, query) => (await rpc(worker, "tools/call", {
      name, arguments: { query, limit: 1 },
    })).structuredContent;
    const storedSpecs = async (uuid, kind) => {
      const response = await worker.fetch(`/device-specs/${uuid.slice(0, 2)}.json`);
      assert.equal(response.status, 200);
      return (await response.json())[uuid].specs[kind];
    };

    const woofer = (await search("search_drivers", "AS168-9-470")).drivers[0];
    assert.deepEqual(woofer.specs, await storedSpecs(woofer.uuid, "woofer"));
    assert.equal(woofer.specs.Depth_m.value, 0.118);
    assert.equal(woofer.specs.Rms_kg_per_s.value, 1.4);

    const powered = (await search("search_drivers", "Visaton BF 37")).drivers[0];
    assert.equal(powered.specs.Xlim_m.value, 0.0034);
    assert.equal(powered.specs.Xmax_m, undefined);
    const shortlist = async (nominalSize_cm) => (await rpc(worker, "tools/call", { name: "search_drivers", arguments: {
      manufacturer: "Dayton Audio", Fs_hz: { max: 45 }, Vas_m3: { max: 0.009 }, nominalSize_cm, limit: 25,
    } })).structuredContent.drivers;
    const [unrestricted, upTo14cm, over15cm] = await Promise.all([
      shortlist(undefined), shortlist({ max: 14 }), shortlist({ min: 15 }),
    ]);
    for (const model of ["E150HE-44", "MX5-22"]) {
      assert.ok(unrestricted.some(({ name }) => name.includes(model)));
      assert.ok(upTo14cm.some(({ name }) => name.includes(model)));
      assert.ok(!over15cm.some(({ name }) => name.includes(model)));
    }
    const rank = async (sortBy, filters) => (await rpc(worker, "tools/call", { name: "search_drivers",
      arguments: { sortBy, manufacturer: "Dayton Audio", ...filters } })).structuredContent;
    const mixed = await rank("oneWayVd_m3", { Fs_hz: { max: 45 }, Vas_m3: { max: 0.009 } });
    assert.equal(mixed.total, 2);
    assert.ok(mixed.drivers.every((driver) => driver.oneWayVd_m3 === null));
    const first = await rank("oneWayVd_m3", { limit: 1 });
    const second = await rank("oneWayVd_m3", { limit: 1, offset: first.nextOffset });
    assert.match(first.drivers[0].name, /UMII18-22/);
    assert.match(second.drivers[0].name, /SS18-22/);
    assert.ok(first.drivers[0].oneWayVd_m3 > second.drivers[0].oneWayVd_m3);

    const radiator = (await search("search_passive_radiators", "E150HE-PR")).devices[0];
    const raw = await storedSpecs(radiator.uuid, "passive-radiator");
    assert.equal(raw.Xmax_m, undefined);
    assert.deepEqual(radiator.specs, {
      ...raw,
      Xmax_m: { ...raw.Xlim_m, state: "C" },
      Xmax_convention: { state: "C", value: "one-way" },
    });
    assert.equal(radiator.Xmax_m, 0.019);
    assert.equal(radiator.Xmax_source, "Xlim");
    assert.equal(radiator.Xmax_convention, "one-way");

    const stated = (await search("search_passive_radiators", "Accuton ASP190")).devices[0];
    const statedSpecs = await storedSpecs(stated.uuid, "passive-radiator");
    assert.equal(stated.Xmax_m, statedSpecs.Xmax_m.value);
    assert.deepEqual(stated.specs, statedSpecs);
    assert.equal(stated.Xmax_source, undefined);

    const seas = (await search("search_passive_radiators", "SL26RXM003")).devices[0];
    assert.equal(seas.Xmax_m, 0.056);
    assert.equal(seas.Xmax_source, "Xlim");
    assert.equal(seas.Xmax_convention, "peak-to-peak");
    assert.deepEqual(seas.specs.Xmax_convention, { state: "E", value: "peak-to-peak" });
    assert.equal(seas.oneWayXmax_m, 0.028);
    const above6mm = (query) => rpc(worker, "tools/call", { name: "search_drivers",
      arguments: { query, oneWayXmax_m: { min: 0.006 } } });
    assert.equal((await above6mm("MW13P-4")).structuredContent.total, 0);
    assert.ok((await above6mm("W137A")).structuredContent.drivers.some((row) => row.oneWayXmax_m === 0.0075));

    const list = async (offset) => (await rpc(worker, "tools/call", {
      name: "search_drivers", arguments: { limit: 25, offset },
    })).structuredContent;
    const firstPage = await list(0);
    const nextPage = await list(firstPage.nextOffset);
    assert.equal(firstPage.nextOffset, 25);
    assert.equal(nextPage.nextOffset, 50);
    assert.equal(firstPage.total, nextPage.total);
    assert.equal(firstPage.drivers.length, 25);
    assert.equal(nextPage.drivers.length, 25);
    assert.equal(new Set([...firstPage.drivers, ...nextPage.drivers].map(row => row.uuid)).size, 50);
    const last = nextPage.drivers.at(-1);
    assert.deepEqual(last.specs, await storedSpecs(last.uuid, "woofer"));
  });
});

test("subwoofer tools clarify, solve gross volume, enforce limits and rank replayable candidates", async () => {
  await withWorker(async (worker) => {
    const call = async (name, input) => (await rpc(worker, "tools/call", { name, arguments: input })).structuredContent;
    const driver = { catalogueId: "e1c11c41-aaed-4b1f-b6d5-cb4eccd6756f" };
    const cabinet = {
      external: { width_m: 0.34, height_m: 0.4, depth_m: 0.33, panelThickness_m: 0.015 },
      driverDisplacement_m3: 0.001, bracingDisplacement_m3: 0.0005, driverFrameDiameter_m: 0.27,
    };
    const sealed = { design: { driver, box: { type: "sealed", volume_m3: 0.02 } }, cabinet };
    const bands = { operatingBand: { low_hz: 25, high_hz: 90 }, protectionBand: { low_hz: 15, high_hz: 100 },
      frequencies_hz: [32, 45, 80], limits: { driverXmax_mm: 12.3, amplifierOutput_Vrms: 8, amplifierOutput_Arms: 6 } };

    const pending = await call("design_envelope", { ...sealed, ...bands });
    assert.equal(pending.status, "needs_clarification");
    assert.equal(pending.questions[0].input, "volumeBasis");
    const amp = await call("design_envelope", { ...sealed, ...bands, volumeBasis: "net",
      limits: { requireAmplifier: true } });
    assert.equal(amp.questions[0].input, "limits");
    const assumed = await call("design_envelope", { ...sealed, ...bands, volumeBasis: "net",
      assumptions: ["Assume the declared volume is net."] });
    assert.equal(assumed.status, "unverified");
    assert.match(assumed.unverified[0], /Assume the declared volume is net/);
    const base = await call("design_envelope", { ...sealed, ...bands, volumeBasis: "net" });
    assert.equal(base.status, "pass", JSON.stringify(base));
    const nestedBasis = await call("design_envelope", { ...sealed, ...bands,
      design: { ...sealed.design, volumeBasis: "net" } });
    assert.deepEqual(nestedBasis, base);
    await assert.rejects(call("design_envelope", { ...sealed, ...bands, volumeBasis: "gross",
      design: { ...sealed.design, volumeBasis: "net" } }), /two volume bases disagree/);
    await assert.rejects(call("design_envelope", { ...sealed, ...bands,
      design: { ...sealed.design, volumeBasis: "net", volume_m3: 0.021 } }), /two box volumes disagree/);
    assert.equal(base.binding.constraint, "amplifier voltage per output");
    assert.ok(Math.abs(base.fixedGainInput_Vrms - 8) < 1e-8);
    assert.deepEqual(base.samples.map(({ frequency_hz }) => frequency_hz), [32, 45, 80]);
    const sweep = await call("sweep", { design: { ...sealed.design, driveVoltage_V: 8 }, grid: { fmin: 32, fmax: 128, N: 20 } });
    assert.ok(Math.abs(base.samples[0].fixedGainSPL_dB - sweep.values.spl[0]) < 0.001);
    assert.ok(Math.abs(base.samples[0].driverExcursion_mm - sweep.values.exc[0]) < 0.001);
    assert.ok(Math.abs(base.samples[0].terminalPowerPerOutput_W - 64 / sweep.values.zmag[0] *
      Math.cos(sweep.values.zph[0] * Math.PI / 180)) < 0.001);

    const highpass = { ...sealed, design: { ...sealed.design, filters: [
      { type: "highpass", family: "butterworth", order: 4, fc: 42, Q: 0.707 },
    ] } };
    const comparison = await call("compare_designs", { ...bands, sampleRate_hz: 48_000,
      candidates: [sealed, highpass].map((x) => ({ ...x, volumeBasis: "net" })) });
    assert.ok(comparison.designs[1].f3_hz > comparison.designs[0].f3_hz + 2);
    const plainFilter = { type: "highpass", alignment: "butterworth", order: 4, frequency_hz: 42 };
    const withFilter = (filter) => ({ ...highpass, volumeBasis: "net", design: { ...highpass.design, filters: [filter] } });
    const simplified = await call("compare_designs", { ...bands, sampleRate_hz: 48_000,
      candidates: [{ ...sealed, volumeBasis: "net" }, withFilter(plainFilter)] });
    assert.deepEqual(simplified.designs[1].samples, comparison.designs[1].samples);
    assert.deepEqual(simplified.designs[1].digitalDSP, comparison.designs[1].digitalDSP);
    const cutoffAlias = await call("compare_designs", { ...bands, sampleRate_hz: 48_000,
      candidates: [{ ...sealed, volumeBasis: "net" },
        withFilter({ type: "highpass", family: "butterworth", order: 4, cutoff_hz: 42 })] });
    assert.deepEqual(cutoffAlias, simplified);
    await assert.rejects(call("design_envelope", { ...bands, ...withFilter({ ...plainFilter, fc: 45 }) }),
      /cutoff fields must agree/);
    await assert.rejects(call("design_envelope", { ...bands, ...withFilter({ ...plainFilter, alignment: "sos" }) }),
      /Supply Q for a custom second-order section/);
    const sharedComparison = await call("compare_designs", { ...bands, sampleRate_hz: 48_000,
      sharedVolume_m3: 0.02, sharedVolumeBasis: "net",
      candidates: [
        { ...sealed, design: { ...sealed.design, box: { type: "sealed" }, volume_m3: null } },
        { ...highpass, design: { ...highpass.design, volumeBasis: "net" } },
      ] });
    assert.deepEqual(sharedComparison, comparison);
    await assert.rejects(call("compare_designs", { ...bands,
      candidates: [{ ...sealed, design: { ...sealed.design, box: { type: "sealed" }, volume_m3: null } }, highpass] }),
    /Choose volume, target Qtc or resonance/);
    const sections = comparison.designs[1].digitalDSP.stages[0].sections;
    assert.equal(sections.length, 2);
    const angle = 2 * Math.PI * 42 / 48_000;
    const amplitude = (p0, p1, p2) => Math.hypot(p0 + p1 * Math.cos(angle) + p2 * Math.cos(2 * angle),
      p1 * Math.sin(angle) + p2 * Math.sin(2 * angle));
    const gain = sections.reduce((g, { b0, b1, b2, a1, a2 }) => g * amplitude(b0, b1, b2) / amplitude(1, a1, a2), 1);
    assert.ok(Math.abs(gain - Math.SQRT1_2) < 1e-7);

    const ported = { ...sealed, volumeBasis: "gross", cabinet: { ...cabinet, port: {
      wallThickness_m: 0.003, mouthClearance_m: 0.03, maxLength_m: 0.1,
    } }, design: { driver, box: { type: "vented", volume_m3: 0.028, tuning_hz: 36,
      port: { shape: "round", diameter_m: 0.072 } } } };
    const vent = await call("design_envelope", { ...ported, ...bands,
      limits: { ...bands.limits, maxPortSpeed_m_per_s: 30 } });
    assert.equal(vent.status, "fail", JSON.stringify(vent));
    assert.match(vent.errors.join(" "), /Port length/);
    assert.ok(vent.samples.every((point) => point.portSpeed_m_per_s < 30));
    assert.ok(Math.abs(vent.fit.grossVolume_m3 - 0.028) < 1e-7);
    const physicalLength = vent.enclosure.ports[0].length_m.value;
    assert.ok(Math.abs(vent.fit.ductVolume_m3 - Math.PI * (0.078 / 2) ** 2 * physicalLength) < 1e-8);
    const partialPort = await call("design_envelope", { ...ported, ...bands, volumeBasis: "net",
      cabinet: { ...cabinet, external: { ...cabinet.external, depth_m: 0.2 }, port: {} },
      limits: { ...bands.limits, maxPortSpeed_m_per_s: 30 } });
    assert.equal(partialPort.status, "fail");
    assert.match(partialPort.errors.join(" "), /Minimum straight port run/);
    assert.match(partialPort.unverified.join(" "), /Port mouth clearance/);

    const pr = await call("design_envelope", { ...bands, volumeBasis: "net", cabinet: {
      ...cabinet, radiatorDisplacement_m3: 0.0002, radiatorFrameDiameter_m: 0.17, radiatorDepth_m: 0.04,
      componentClearanceConfirmed: true,
      radiatorRearClearance_m: 0.03, radiatorMountingDepthAvailable_m: 0.12,
    }, design: { driver, box: { type: "box-passive-radiator", volume_m3: 0.02, tuning_hz: 30,
      radiator: { catalogueId: "497ef42a-145a-45ed-85e4-6a6a2d0da37a" } } },
    limits: { driverXmax_mm: 12.3, radiatorXmax_mm: 1, amplifierOutput_Vrms: 30 } });
    assert.equal(pr.status, "pass", JSON.stringify(pr));
    assert.equal(pr.binding.constraint, "radiator excursion");

    const dual = await call("design_envelope", { ...bands, volumeBasis: "net", separateCoilOutputs: true,
      cabinet: { ...cabinet, driverDepth_m: 0.10, driverFrameDiameter_m: 0.15 },
      design: { driver: { catalogueId: "f23215ac-6e42-4e60-9787-13cf5163acdb" }, box: { type: "sealed", volume_m3: 0.01 } },
      limits: { driverXmax_mm: 14.7, amplifierOutput_Vrms: 4, amplifierOutput_Arms: 6 } });
    assert.equal(dual.status, "pass", JSON.stringify(dual));
    assert.equal(dual.wiring.outputs, 2);
    assert.equal(dual.binding.constraint, "amplifier voltage per output");
    assert.equal(dual.fixedGainInput_Vrms, 8);
    assert.ok(dual.samples.every((point) => point.output_Vrms <= 4));

    const ranked = await call("optimise_design", { ...bands, searches: [{ template: { ...sealed, volumeBasis: "net" },
      volumes_m3: [0.012, 0.016, 0.02] }], objective: "minimise_volume", targetSPL_dB: 60 });
    assert.equal(ranked.status, "pass", JSON.stringify(ranked));
    assert.equal(ranked.searched, 3);
    assert.equal(ranked.candidateChecks.length, 3);
    assert.equal(ranked.designs[0].design.design.box.volume_m3, 0.012);
    assert.equal((await call("design_envelope", ranked.designs[0].replayInput)).minSPL_dB, ranked.designs[0].minSPL_dB);
    const budgeted = await call("optimise_design", { ...bands, budget: 1, candidates: [
      { ...sealed, volumeBasis: "net" }, { ...highpass, volumeBasis: "net" },
    ] });
    assert.equal(budgeted.searched, 1);
    assert.equal(budgeted.budgetReached, true);
    const impossible = await call("optimise_design", { ...bands, targetSPL_dB: 200,
      candidates: [{ ...sealed, volumeBasis: "net" }] });
    assert.equal(impossible.status, "no_verified_candidate");
    assert.ok(impossible.closest[0].targetShortfall_dB > 0);
  });
});

test("a batch port geometry check matches individual length calculations and reports fit", async () => {
  await withWorker(async (worker) => {
    const call = async (name, input) => (await rpc(worker, "tools/call", { name, arguments: input })).structuredContent;
    const input = { Vb_m3: 4.5 * 0.3048 ** 3, Fb_hz: 24, maxLength_m: 19 * 0.0254,
      speedOfSound_m_per_s: 343, airDensity_kg_per_m3: 1.2 };
    const batch = await call("compare_port_geometry", { ...input, options: [
      { section: { shape: "round", diameter_m: 6 * 0.0254 } },
      { section: { shape: "round", diameter_m: 8 * 0.0254 } },
      { label: "small slot", section: { shape: "slotted", width_m: 0.10, height_m: 0.07 } },
    ] });
    assert.deepEqual(batch.options.map((option) => option.fitsLength), [false, false, true]);
    assert.deepEqual(batch.options.slice(0, 2).map((option) => Number((option.length_m / 0.0254).toFixed(1))), [24.8, 46.0]);
    const { maxLength_m: _, ...forwardInputs } = input;
    for (const option of batch.options) {
      const forward = await call("vent_port_length", { ...forwardInputs, area_m2: option.area_m2, portCount: 1 });
      assert.equal(option.length_m, forward.length_m);
      assert.equal(option.firstPortResonance_hz, forward.firstPortResonance_hz);
    }
  });
});

test("inverse enclosure tools reconstruct port geometry and radiator ballast", async () => {
  await withWorker(async (worker) => {
    const call = async (name, input) => (await rpc(worker, "tools/call", { name, arguments: input })).structuredContent;
    const air = { speedOfSound_m_per_s: 343, density_kg_per_m3: 1.204 };
    const volume = 0.026;
    const physicalLength_m = 0.25;
    const area = Math.PI * 0.03 ** 2;
    const endCorrection = 0.66;
    const portCount = 2;
    const forward = await call("vent_tuning_from_length", {
      Vb_m3: volume, length_m: physicalLength_m, area_m2: area, portCount, endCorrection,
      speedOfSound_m_per_s: air.speedOfSound_m_per_s, airDensity_kg_per_m3: air.density_kg_per_m3,
    });
    const shared = { measuredTuning_hz: forward.Fb_hz, air, portCount };
    const round = { shape: "round", diameter_m: 0.06 };
    const slot = { shape: "slotted", width_m: 0.08, height_m: area / 0.08 };
    const unknown = await call("infer_vented_box", {
      solveFor: "net_volume", measuredTuning_hz: shared.measuredTuning_hz, section: round,
    });
    assert.equal(unknown.status, "needs_clarification");
    assert.deepEqual(unknown.questions.map(({ input }) => input), ["portCount", "physicalLength_m"]);

    const recoveredVolume = await call("infer_vented_box", {
      ...shared, solveFor: "net_volume", physicalLength_m, section: round, endCorrection,
    });
    assert.equal(recoveredVolume.status, "estimated");
    assert.ok(Math.abs(recoveredVolume.Vb_m3 - volume) < 1e-10);
    const recoveredArea = await call("infer_vented_box", {
      ...shared, solveFor: "port_area", Vb_m3: volume, physicalLength_m, endCorrection,
    });
    assert.equal(recoveredArea.status, "estimated");
    assert.ok(Math.abs(recoveredArea.area_m2 - area) < 1e-10);
    assert.ok(Math.abs(recoveredArea.equivalentDiameter_m - 0.06) < 1e-10);
    const length = await call("infer_vented_box", {
      ...shared, solveFor: "effective_length", Vb_m3: volume, section: slot,
    });
    assert.ok(Math.abs(length.effectiveLength_m - (physicalLength_m + endCorrection * 0.06)) < 1e-10);
    const correction = await call("infer_vented_box", {
      ...shared, solveFor: "end_correction", Vb_m3: volume, section: slot, physicalLength_m,
    });
    assert.ok(Math.abs(correction.endCorrection - endCorrection) < 1e-10);
    const impossible = await call("infer_vented_box", {
      ...shared, solveFor: "end_correction", Vb_m3: volume, section: slot,
      physicalLength_m: length.effectiveLength_m + 0.03,
    });
    assert.equal(impossible.status, "inconsistent");

    const specs = { Sd_m2: 0.013, Mmd_kg: 0.062, Cms_m_per_N: 0.00042 };
    const added = 0.023;
    const radiatorCount = 2;
    const knownTuning = await call("passive_radiator_tuning", {
      ...air, ...specs, Vb_m3: volume, radiatorCount, addedMass_kg: added,
    });
    const ballastInput = { air, Vb_m3: volume, radiatorCount, radiator: { source: "specs", ...specs },
      measuredTuning_hz: knownTuning.tuning_hz };
    const ballast = await call("infer_radiator_ballast", ballastInput);
    assert.equal(ballast.status, "estimated");
    assert.ok(Math.abs(ballast.addedMassPerRadiator_kg - added) < 1e-10);
    assert.ok(Math.abs(ballast.totalAddedMass_kg - added * radiatorCount) < 1e-10);
    assert.equal(ballast.bareMovingMassPerRadiator_kg, specs.Mmd_kg);
    assert.ok(Math.abs(ballast.inferredMovingMassPerRadiator_kg - specs.Mmd_kg - added) < 1e-10);
    const minus = await call("infer_radiator_ballast", {
      ...ballastInput, measuredTuning_hz: ballast.noBallastTuning_hz + 1,
    });
    assert.equal(minus.status, "inconsistent");
    assert.equal(minus.addedMassPerRadiator_kg, null);
    assert.ok(minus.massDifferencePerRadiator_kg < 0);
    const catalogue = await call("infer_radiator_ballast", {
      radiatorCount: 1, Vb_m3: 0.008, measuredTuning_hz: 28,
      radiator: { source: "catalogue", catalogueId: "4a17ff72-5792-4a80-812a-7e8edb210333" },
    });
    assert.equal(catalogue.status, "estimated", JSON.stringify(catalogue));
    assert.ok(catalogue.addedMassPerRadiator_kg > 0);
    assert.equal(catalogue.air.source, "OpenISD reference air");
  });
});

test("design_envelope states the box losses and source resistance it used and whether they are defaults", async () => {
  await withWorker(async (worker) => {
    const call = async (name, input) => (await rpc(worker, "tools/call", { name, arguments: input })).structuredContent;
    const driver = { catalogueId: "e1c11c41-aaed-4b1f-b6d5-cb4eccd6756f" };
    const bands = { operatingBand: { low_hz: 25, high_hz: 90 }, frequencies_hz: [32], volumeBasis: "net" };
    const defaults = await call("design_envelope", { design: { driver, box: { type: "sealed", volume_m3: 0.02 } }, ...bands });
    assert.equal(defaults.enclosure.sealed.losses.Ql.value, 10);
    assert.equal(defaults.enclosure.sealed.losses.Ql.source, "default");
    assert.equal(defaults.enclosure.sealed.losses.Qa.value, 100);
    assert.equal(defaults.enclosure.sealed.losses.Qa.source, "default");
    assert.equal(defaults.sourceResistance_ohm.value, 0.1);
    assert.equal(defaults.sourceResistance_ohm.source, "default");
    const given = await call("design_envelope", { design: { driver, sourceResistance_ohm: 0,
      box: { type: "sealed", volume_m3: 0.02, losses: { Ql: 30, Qa: 50 } } }, ...bands });
    assert.equal(given.enclosure.sealed.losses.Ql.value, 30);
    assert.equal(given.enclosure.sealed.losses.Ql.source, "given");
    assert.equal(given.enclosure.sealed.losses.Qa.value, 50);
    assert.equal(given.sourceResistance_ohm.value, 0);
    assert.equal(given.sourceResistance_ohm.source, "given");
  });
});

test("standalone sealed tools default to the same losses as design_envelope and declare what they used", async () => {
  await withWorker(async (worker) => {
    const call = async (name, input) => (await rpc(worker, "tools/call", { name, arguments: input })).structuredContent;
    const driver = { Fs_hz: 40, Vas_m3: 0.00764554857984, Qts: 0.39, Vb_m3: 0.005 };
    const lossy = await call("sealed_box_resonance", driver);
    assert.equal(lossy.model, "lossy");
    assert.deepEqual(lossy.used.losses, { Ql: { value: 10, source: "default" }, Qa: { value: 100, source: "default" } });
    assert.ok(Math.abs(lossy.Fsc_hz - 66.70009325091603) < 1e-9);
    const lossless = await call("sealed_box_resonance", { ...driver, lossless: true });
    assert.equal(lossless.model, "lossless");
    assert.ok(Math.abs(lossless.Fsc_hz - 63.61269956187051) < 1e-9);
    const given = await call("sealed_box_resonance", { ...driver, losses: { Ql: 30 } });
    assert.deepEqual(given.used.losses, { Ql: { value: 30, source: "given" }, Qa: { value: 100, source: "default" } });
    const volume = await call("sealed_volume_for_qtc", { Fs_hz: 40, Vas_m3: 0.00764554857984, Qts: 0.39, targetQtc: 0.7 });
    assert.equal(volume.model, "lossy");
    assert.equal(volume.used.losses.Ql.source, "default");
    const tools = (await rpc(worker, "tools/list", {})).tools;
    for (const name of ["sealed_box_resonance", "sealed_volume_for_qtc", "design_envelope"]) {
      assert.match(tools.find((t) => t.name === name).description, /Ql 10, box absorption Qa 100 and source resistance 0\.1/);
    }
  });
});

test("sealed_box_resonance applies the source resistance like design_envelope when the motor figures are supplied", async () => {
  await withWorker(async (worker) => {
    const call = async (name, input) => (await rpc(worker, "tools/call", { name, arguments: input })).structuredContent;
    const driver = { Fs_hz: 40, Vas_m3: 0.00764554857984, Qts: 0.39, Vb_m3: 0.005 };
    const loaded = await call("sealed_box_resonance", { ...driver, Qes: 0.45, Qms: 2.94, Re_ohm: 6.6 });
    assert.ok(Math.abs(loaded.used.Qts.value - 0.39538338016860697) < 1e-12);
    assert.equal(loaded.used.Qts.entered, 0.39);
    assert.deepEqual(loaded.used.Qts.sourceResistance_ohm, { value: 0.1, source: "default" });
    assert.ok(Math.abs(loaded.Fsc_hz - 66.65511141942977) < 1e-9);
    assert.ok(Math.abs(loaded.Qtc - 0.6296153274373986) < 1e-12);
    const none = await call("sealed_box_resonance", { ...driver, Qes: 0.45, Qms: 2.94, Re_ohm: 6.6, sourceResistance_ohm: 0 });
    assert.equal(none.used.Qts.sourceResistance_ohm.source, "given");
    const plain = await call("sealed_box_resonance", driver);
    assert.match(plain.used.Qts.sourceResistance, /not applied/);
    await assert.rejects(call("sealed_box_resonance", { ...driver, Qes: 0.45 }), /together/);
  });
});

test("sealed results hint when they relied on defaults, and stay quiet when nothing was assumed", async () => {
  await withWorker(async (worker) => {
    const call = async (name, input) => (await rpc(worker, "tools/call", { name, arguments: input })).structuredContent;
    const driver = { Fs_hz: 40, Vas_m3: 0.00764554857984, Qts: 0.39, Vb_m3: 0.005 };
    const plain = await call("sealed_box_resonance", driver);
    assert.equal(plain.hints.length, 2);
    assert.match(plain.hints[0], /^Don't forget the box losses.*Fsc 63\.6126995/);
    assert.match(plain.hints[1], /^Don't forget the amplifier's output resistance/);
    const full = await call("sealed_box_resonance", { ...driver, losses: { Ql: 30, Qa: 50 }, Qes: 0.45, Qms: 2.94, Re_ohm: 6.6, sourceResistance_ohm: 0.1 });
    assert.equal(full.hints, undefined);
    const lossless = await call("sealed_box_resonance", { ...driver, lossless: true });
    assert.equal(lossless.hints.length, 1);
    const driverId = { catalogueId: "e1c11c41-aaed-4b1f-b6d5-cb4eccd6756f" };
    const bands = { operatingBand: { low_hz: 25, high_hz: 90 }, frequencies_hz: [32], volumeBasis: "net" };
    const defaults = await call("design_envelope", { design: { driver: driverId, box: { type: "sealed", volume_m3: 0.02 } }, ...bands });
    const forgotten = defaults.hints.filter((line) => /^Don't forget/.test(line));
    assert.equal(forgotten.length, 1);
    assert.match(forgotten[0], /^Don't forget the box losses and the amplifier's output resistance/);
    const given = await call("design_envelope", { design: { driver: driverId, sourceResistance_ohm: 0.1,
      box: { type: "sealed", volume_m3: 0.02, losses: { Ql: 30, Qa: 50 } } }, ...bands });
    assert.ok(!(given.hints ?? []).some((line) => /^Don't forget/.test(line)));
  });
});


test("design_envelope warns when a supplied Xmax has an unknown convention, shows the driver count and explains how to read the result", async () => {
  await withWorker(async (worker) => {
    const call = async (name, input) => (await rpc(worker, "tools/call", { name, arguments: input })).structuredContent;
    const driver = { catalogueId: "f23215ac-6e42-4e60-9787-13cf5163acdb" };
    const base = { design: { driver, coilWiring: "series", box: { type: "sealed", volume_m3: 0.005 } },
      operatingBand: { low_hz: 30, high_hz: 200 }, frequencies_hz: [40], volumeBasis: "net" };
    const supplied = await call("design_envelope", { ...base, limits: { driverXmax_mm: 14.7 } });
    assert.ok(!(supplied.unverified ?? []).some((line) => /excursion/.test(line)), JSON.stringify(supplied.unverified));
    const absent = await call("design_envelope", base);
    assert.ok(!(absent.unverified ?? []).includes("Driver linear excursion or its convention is unknown."), JSON.stringify(absent.unverified));
    assert.deepEqual(absent.driverExcursion, { oneWayLimit_m: 0.0147, type: "One-way", note: "Xmax uses the app default." });
    assert.equal(supplied.wiring.driverCount, 1);
    const hello = await rpc(worker, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    assert.equal(hello.serverInfo.version, "0.2.0");
    const tools = (await rpc(worker, "tools/list", {})).tools;
    const text = tools.find((t) => t.name === "design_envelope").description;
    for (const part of [/do not convert them first/, /geometric mean of operatingBand/, /minSPL_dB is the lowest SPL/, /only matters when driverCount is above 1/]) {
      assert.match(text, part);
    }
  });
});

test("the prebuilt tool schemas are what a fresh tool list states", async () => {
  const { freshSchemas, listTools, storedForm } = await import("../scripts/build_tool_schemas.mjs");
  const fresh = await freshSchemas();
  const stored = await (await import("node:fs/promises")).readFile("src/tool-schemas.generated.ts", "utf8");
  assert.equal(stored, storedForm(fresh), "Run: node scripts/build_tool_schemas.mjs");
  const served = await listTools();
  assert.equal(served.length, Object.keys(fresh).length);
  for (const tool of served) assert.deepEqual(tool.inputSchema, fresh[tool.name], tool.name);
});

test("the prepared tool list is the library's tool list, and doubtful requests still go to the library", async () => {
  const { listTools } = await import("../scripts/build_tool_schemas.mjs");
  const prepared = await listTools();
  assert.deepEqual(prepared, await listTools({ MCP_LIBRARY_TOOL_LIST: "1" }));
  assert.equal(JSON.stringify(prepared), JSON.stringify(await listTools({ MCP_LIBRARY_TOOL_LIST: "1" })));
  await withWorker(async (worker) => {
    const post = (headers, body) => worker.fetch("http://127.0.0.1/", { method: "POST",
      headers: { accept: "application/json, text/event-stream", "content-type": "application/json", ...headers },
      body: JSON.stringify(body) });
    const list = { jsonrpc: "2.0", id: "a-1", method: "tools/list", params: {} };
    const plain = await post({ "mcp-protocol-version": "2025-11-25" }, list);
    assert.equal(plain.headers.get("content-type"), "application/json");
    const reply = await plain.json();
    assert.equal(reply.id, "a-1");
    assert.equal(reply.result.tools.length, prepared.length);
    assert.equal((await post({ origin: "https://elsewhere.example" }, list)).status, 403);
    assert.equal((await post({ "mcp-protocol-version": "1999-01-01" }, list)).status, 400);
    const other = await post({}, { jsonrpc: "2.0", id: 2, method: "ping" });
    assert.notEqual(other.headers.get("content-type"), null);
    assert.equal(other.status, 200);
  });
});

test("sealed results give both resonance figures, each with what it means", async () => {
  await withWorker(async (worker) => {
    const call = async (name, input) => (await rpc(worker, "tools/call", { name, arguments: input })).structuredContent;
    const driver = { Fs_hz: 40, Vas_m3: 0.00764554857984, Qts: 0.39, Vb_m3: 0.005 };
    const plain = await call("sealed_box_resonance", driver);
    assert.equal(plain.resonance.withLosses.Fsc_hz, plain.Fsc_hz);
    assert.equal(plain.resonance.withLosses.Qtc, plain.Qtc);
    assert.deepEqual(plain.resonance.withLosses.losses, { Ql: 10, Qa: 100 });
    assert.ok(Math.abs(plain.resonance.withNoLosses.Fsc_hz - 63.61269956187051) < 1e-9);
    assert.ok(Math.abs(plain.resonance.withNoLosses.Qtc - 0.39 * Math.sqrt(1 + 0.00764554857984 / 0.005)) < 1e-12);
    assert.match(plain.resonance.withLosses.meaning, /Linkwitz/);
    assert.match(plain.resonance.withNoLosses.meaning, /no leak/);
    const lossless = await call("sealed_box_resonance", { ...driver, lossless: true });
    assert.equal(lossless.Fsc_hz, lossless.resonance.withNoLosses.Fsc_hz);
    assert.equal(lossless.resonance.withLosses.Fsc_hz, plain.Fsc_hz);

    const design = { driver: { catalogueId: "f23215ac-6e42-4e60-9787-13cf5163acdb" }, box: { type: "sealed", volume_m3: 0.005 } };
    const envelope = await call("design_envelope", { design, volumeBasis: "net", operatingBand: { low_hz: 30, high_hz: 200 } });
    const sealed = envelope.enclosure.sealed;
    const direct = await call("sealed_box_resonance", { Fs_hz: 40, Vas_m3: 0.00764554857984, Qts: 0.39, Vb_m3: 0.005, Qes: 0.45, Qms: 2.94, Re_ohm: 6.6 });
    assert.ok(Math.abs(sealed.withNoLosses.Fsc_hz - direct.resonance.withNoLosses.Fsc_hz) < 0.05);
    assert.ok(sealed.withNoLosses.Fsc_hz < sealed.Fsc_hz.value);
    assert.match(sealed.meaning, /Linkwitz/);
    assert.match(sealed.withNoLosses.meaning, /no leak/);
    const vented = await call("design_envelope", { design: { ...design, box: { type: "vented", volume_m3: 0.012, tuning_hz: 45, port: { shape: "round", diameter_m: 0.04, count: 1 } } }, volumeBasis: "net", operatingBand: { low_hz: 30, high_hz: 200 } });
    assert.equal(vented.enclosure.sealed, null);
  });
});

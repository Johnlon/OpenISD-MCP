# Testing and tuning how agents use OpenISD MCP

## Choose and verify the first call

The MCP uses the OpenISD design package for the acoustic sweep. Its subwoofer tools add fit checks, electrical limits and candidate ranking for sealed, vented and passive-radiator boxes.

| Request | First calculation or search |
| --- | --- |
| Find drivers for a subwoofer | Call `search_drivers` with the stated acoustic limits. For a general preference for high excursion, set `sortBy` to `oneWayVd_m3` or `oneWayXmax_m`. |
| Check output and limits for one design | Call `design_envelope` with the operating band, protection band and any stated driver, amplifier, DSP or port limits. |
| Test several port sizes, enclosure options or tunings against constraints | Call `optimise_design` once with the candidates or a search template. Inspect the candidate checks for the reason each design passed or failed. |
| Compare named designs or filters at shared frequencies | Call `compare_designs` once with all variants and the requested frequencies. |
| Compare duct sizes at one tuning and check a physical length limit | Call `compare_port_geometry` once with the net volume, tuning and duct options. |
| Calculate the length or tuning of one duct in isolation | Use `vent_port_length` or `vent_tuning_from_length`. |
| Infer a missing port figure from an existing cabinet's measured tuning | Call `infer_vented_box` with the measured tuning and known geometry. |
| Estimate the weights fitted to a passive radiator | Call `infer_radiator_ballast` with measured tuning, net volume, radiator count and catalogue ID or bare mechanical specs. |

A catalogue lookup to resolve a supplied driver model can precede a design calculation. For a volume such as **8 L** with no stated basis, ask whether it means the air left after displacement or the total space inside the cabinet before displacement. Continue when the basis is given. An explicitly requested what-if can use a declared assumption and produce a conditional result.

Pass an existing catalogue ID directly.

For full response curves, use `sweep`. Existing clients can also call its `simulate` alias. For a question about what to measure, explain the measurements first and calculate once the inputs are available.

Treat a preference as an ordering rule. An **Fs ceiling of 45 Hz** is a filter. **High excursion** is a sort unless the caller gives a numerical limit. A sort leaves matching records with unknown excursion conventions in the results. Quote their stored values as unverified and leave their one-way figures unknown. Apply a nominal-size filter only for an explicit nominal-size requirement. Use actual frame and mounting dimensions for cabinet fit.

A complete result distinguishes the operating band from the protection band and per-frequency maximum SPL from output at one fixed gain. Report F3 with all filters active. Flag unknown required limits and unchecked fit. Use the available dimensions to rule out known failures. For example, a straight duct longer than the cabinet's interior fails even when its mouth clearance is unknown. To rerun a finalist or near miss, pass its `replayInput` directly to `design_envelope`.

SPL uses the OpenISD half-space reference at 1 m. The envelope is a small-signal estimate, and coil heating is estimated from RMS current and DC resistance. Separate outputs on one driver assume one identical in-phase amplifier output per coil. Set a sample rate to export supported DSP stages as biquads.

For a Butterworth, Bessel, or Linkwitz–Riley high-pass or low-pass filter, provide its family, order and cutoff frequency. For example, `{"type":"highpass","family":"butterworth","order":4,"cutoff_hz":45}` describes a 45 Hz fourth-order Butterworth filter. The tools accept `family` or `alignment`, and `fc`, `cutoff_hz`, or `frequency_hz`. Supply `Q` for a custom `sos` section. If you provide several spellings for the same field, their values must agree.

`compare_port_geometry` reports the physical length and first duct resonance for each option. Give the maximum usable duct length after allowing for clearances. The result checks that length. Use the driver, maximum drive and DSP settings in `optimise_design` to check port speed and acoustic output.

## How to specify enclosure volume

Use `design.box.volume_m3` for the volume and `design.volumeBasis` for its meaning. Keeping both under `design` makes a design self-contained when you pass it between tools or add it to a comparison. The tools also accept `volumeBasis` alongside `design` because earlier versions used that placement and existing requests and replay inputs still need to work.

| Form | Input fragment for 19 L of net air |
| --- | --- |
| Preferred for new calls | `{"design":{"box":{"type":"sealed","volume_m3":0.019},"volumeBasis":"net"}}` |
| Compatible with existing calls | `{"design":{"box":{"type":"sealed","volume_m3":0.019}},"volumeBasis":"net"}` |

The two forms calculate the same design. If you supply both locations, their bases must agree. The tools also accept `design.volume_m3` as an alternative to `design.box.volume_m3`. Two explicit volumes must agree. If a volume is given without a basis, the MCP asks whether it is net or gross.

For `compare_designs`, use `sharedVolume_m3` and `sharedVolumeBasis` when variants share an enclosure, such as two filters for the same sealed box. This gives each variant a default without repeating those values. Supply the volume and basis per candidate when the variants differ. Explicit candidate values override the shared defaults, and a candidate with its own alignment target keeps that target.

## Reconstruct an existing enclosure

Use the measured system tuning in `measuredTuning_hz`. Use the net air volume wherever volume is an input. The inverse tools ask for missing measurements when the requested quantity cannot be determined.

| What you want to infer | Other measurements required for `infer_vented_box` |
| --- | --- |
| Net volume | Number of identical ducts, inside diameter or slot dimensions, and physical centreline length per duct |
| Port area | Net volume, number of identical ducts, and physical centreline length per duct |
| Effective length | Net volume, number of identical ducts, and cross-sectional area per duct |
| End correction | Net volume, number of identical ducts, cross-sectional area and physical centreline length per duct |

The port-area result includes an equivalent round diameter. Use the area when evaluating a slot. The net-volume and port-area calculations use the OpenISD default end correction of 0.732 unless you supply another value. Effective length includes the end effect, and the inferred correction can expose inconsistent measurements. These estimates use a uniform-duct model.

For passive radiators, supply the number of identical radiators with equal ballast. The result distinguishes the bare moving mass, the inferred moving mass with ballast, the estimated added mass per radiator and the total added mass. A measured tuning above the unweighted system tuning is reported as inconsistent with nonnegative ballast.

## Run checks locally

Run commands from the MCP project after installing dependencies as described in [the build guide](../BUILD.md). The local Worker serves on loopback during these tests.

| Command | Evidence |
| --- | --- |
| `npm test` | Worker calculations, tool registration, catalogue sorting, structured clarification and retry, and trace scoring. |
| `npm run test:agent:smoke` | Six natural-language conversations in fresh Claude Code sessions, including a two-turn volume clarification. Requires an authenticated Claude Code CLI. |
| `npm run test:agent:smoke -- shortlist` | Focused check that the first search ranks by travel or displacement, keeps nominal size open and avoids an invented cutoff. |
| `npm run test:agent:benchmark` | About 10 seconds. Runs one live catalogue prompt with Claude Haiku and checks its first MCP result. Requires an authenticated Claude Code CLI. |
| `npm run test:agent:benchmark:full` | Optional paired Codex comparison of baseline, calculators and guided configurations. Requires an authenticated Codex CLI. |

The agent commands build the catalogue first and record JSON traces in a temporary directory. The quick benchmark stops as soon as it sees the first tool result. It checks the route, the stated acoustic filters, the sort order and the absence of invented size or excursion cutoffs. A slow model produces a timeout with a nonzero exit status. Use the smoke run to check the final answer or other design routes.

Set `OPENISD_SMOKE_MODEL` to select the Claude model for either quick or smoke runs. Set `OPENISD_BENCHMARK_OUTPUT` to store full benchmark output in a private directory. The full benchmark accepts `OPENISD_BENCHMARK_MODEL`, `OPENISD_BENCHMARK_CASE` (scenario-name regular expression), `OPENISD_BENCHMARK_REPEATS` and `OPENISD_BENCHMARK_CONCURRENCY`. Use concurrency 1 when checking model-service limits.

A selected benchmark run reports its scores and leaves `accepted` false. Its exit code reports whether the diagnostic run completed. For a full run, the exit code reflects the benchmark thresholds.

## Read the trace before tuning

1. Inspect the first relevant tool and its arguments. For a design, skip catalogue lookups when identifying the first calculation. For a catalogue request, inspect the first call itself. Check that the agent passed the user's limits and used a sort for preferences.
2. Look for empty searches, invalid arguments, identical calls with identical arguments, and several single-value calculations where a batch tool could answer the request. For example, a catalogue search accepts at most 25 results per page. Compare the final answer with the tool response. A domain failure such as a port that cannot fit is a valid tool result.
3. Fix the smallest layer that can prevent the failure. Use a schema field or batch tool when the agent lacks a direct way to express its intent. Use tool descriptions and server instructions when it chooses the wrong route. Use structured clarification when the calculation depends on an answer.
4. Rerun the same prompt in a fresh session. Keep the model, catalogue, user follow-up and host capabilities fixed when comparing two configurations. Pair cases by scenario and repeat. Score routing separately from correctness, so a correct answer reached through retries still reveals the routing problem.

Keep executable fixtures synthetic and store raw transcripts privately. Include cases with explicit and missing constraints, a genuine no-fit design, and a catalogue record that lacks an excursion convention. A model-service timeout or rate limit is an infrastructure failure. The benchmark preflight checks that an actual MCP call completes before starting the paired runs.

## Optional paired benchmark

The full benchmark runs 24 scenarios three times in each of three configurations, for 216 conversations. The baseline exposes the existing design primitives. The calculators configuration adds the subwoofer calculation tools. The guided configuration also adds routing and clarification guidance. Review task success, intended-tool adoption, first relevant tool, empty searches, repeated calls, and call counts on successful paired multi-call cases.

The benchmark marks a full run as meeting its targets at 95% task success and 95% intended-tool adoption across the 72 guided runs, zero critical errors or guided infrastructure failures, and at least 30% fewer median calls on the designated successful paired cases. Critical errors include guessing the volume basis, presenting an unknown required limit as verified, or treating a powered driver's mechanical limit as linear excursion. Use the benchmark to compare changes to agent behaviour. Use the Worker tests to verify the exact hosted build.

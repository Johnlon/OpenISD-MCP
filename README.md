<img src="public/openisd-logo.svg" alt="OpenISD" width="384">

# OpenISD Acoustics MCP

[OpenISD project](https://github.com/Johnlon/openisd) · MCP address [`https://mcp.openisd.app/`](https://mcp.openisd.app/)

A complete MCP for the OpenISD project, exposing its enclosure design and simulation tools, solver, physics engine, and complete driver database. Add this MCP to your favorite agent to gain access to the full power of OpenISD.

## Example prompts

<table width="100%">
<tr>
<td width="100%"><strong><samp>❯ I want to build a small subwoofer of 8l and ported what would be a good driver and port dimensions to get 45hz</samp></strong></td>
</tr>
</table>

● `The following drivers meet your specification.`

```text
┌────────────────────────┬───────────────────────────────────────────────────────────────────┐
│ Item                   │ Choice                                                            │
├────────────────────────┼───────────────────────────────────────────────────────────────────┤
│ Driver                 │ Dayton Epique E150HE-44, coils in series (8 Ω)                    │
├────────────────────────┼───────────────────────────────────────────────────────────────────┤
│ Box                    │ 8 L net, tuned to 45 Hz                                           │
├────────────────────────┼───────────────────────────────────────────────────────────────────┤
│ Port                   │ one round port, 5 cm diameter × 32.6 cm long, flared at both ends │
├────────────────────────┼───────────────────────────────────────────────────────────────────┤
│ F3                     │ 41 Hz                                                             │
├────────────────────────┼───────────────────────────────────────────────────────────────────┤
│ Hump                   │ 1.5 dB                                                            │
├────────────────────────┼───────────────────────────────────────────────────────────────────┤
│ Cone travel at 30 W    │ within the 14.7 mm limit down to 20 Hz                            │
├────────────────────────┼───────────────────────────────────────────────────────────────────┤
│ Port air speed at 30 W │ 19 m/s, on the high side                                          │
└────────────────────────┴───────────────────────────────────────────────────────────────────┘
```

- Build size: add the port (about 0.65 L) and the driver's own volume on top of the 8 L.
- Port fit: at 32.6 cm it will probably need a bend.

<table width="100%">
<tr>
<td width="100%"><strong><samp>❯ Find 10 woofers with a free-air resonance of 35 Hz or less and a Qts between 0.30 and 0.45.</samp></strong></td>
</tr>
</table>

<table width="100%">
<tr>
<td width="100%"><strong><samp>❯ Compare a sealed box with a Qtc of 0.707 and a 40-litre box tuned to 32 Hz for the first driver on that list. Use a 75 mm round port and show how bass response and cone movement differ at 50 W.</samp></strong></td>
</tr>
</table>

<table width="100%">
<tr>
<td width="100%"><strong><samp>❯ Find passive radiators for that driver in a 40-litre box tuned to 32 Hz. How many do I need and how much mass should I add to each?</samp></strong></td>
</tr>
</table>

<table width="100%">
<tr>
<td width="100%"><strong><samp>❯ If my driver's Qes is 0.50 and its Qms is 5, what Qts does the OpenISD solver calculate?</samp></strong></td>
</tr>
</table>

<table width="100%">
<tr>
<td width="100%"><strong><samp>❯ Check this project for missing or inconsistent values, then give me a link to open it in OpenISD.</samp></strong></td>
</tr>
</table>

<table width="100%">
<tr>
<td width="100%"><strong><samp>❯ Export the driver from this project as a WinISD .wdr file.</samp></strong></td>
</tr>
</table>

## What it can do

- **Find drivers.** Search the OpenISD catalogue by maker, size, or performance and look up individual specifications.
- **Design and compare boxes.** Model sealed, ported, bandpass, ABC, and passive-radiator enclosures. See how the design affects bass response, cone movement, impedance, and port air speed.
- **Match passive radiators.** Find suitable models for a driver and box, how many to use, and how much mass to add to each.
- **Solve for missing values.** Use the OpenISD solver to fill in driver or enclosure values when enough information is available.
- **Check your inputs.** Flag missing or inconsistent values in drivers, passive radiators, and projects.
- **Export and share.** Open a design in OpenISD from a share link, save the project, or export a driver as a WinISD `.wdr` file.

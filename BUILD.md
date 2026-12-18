# Running the MCP from source

## What this repository is

- **This repository is public and holds source code only.** Everything committed or pushed here is published to the world.
- **It is sensitive for that reason.** Never add credentials, tokens, private configuration, deployment settings or private notes to it.
- **It is never deployed from here.** Do not run `wrangler deploy` or `npm run deploy` in this repository. Deployment is done from a separate private repository, which pins one commit of this source.

Place the [OpenISD repository](https://github.com/Johnlon/openisd) in a sibling directory named `openisd`. The MCP builds its catalogue from that checkout and uses its design package for calculations.

Install dependencies with `npm ci`, then run `npm run dev` to start a local Worker. Run `npm test` to check the Worker.

See [Testing and tuning how agents use OpenISD MCP](docs/testing-and-tuning.md) for the smoke tests, paired benchmark and guidance on interpreting tool traces.

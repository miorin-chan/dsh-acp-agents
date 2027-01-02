# Agent Guidelines

Bundle-specific rules for `@miorin/dsh-acp-agents`, supplementing the enclosing workspace `AGENTS.md`,
`AGENTS.local.md`, `plugins/AGENTS.md`, and `.agents/skills/`.

## Documentation and locales

- Read [DESIGN.md](DESIGN.md) before changing product behavior, and index implementation notes
  and verification records in [docs/README.md](docs/README.md).

## Structure and boundaries

- `src/client/` holds the Web UI, modular styles under `src/client/styles/`,
  and runtime UI dictionaries under `src/client/locales/` (`en`/`zh` baseline plus 6 on-demand locale chunks);
  `locale/*.json` holds only Plugin Manager metadata (`meta`).
- ACP tests use an in-process fake agent instead of a real child process.

## Build, check, and format

- Check real ACP behavior with the compiled `lib/acp.js` against an installed agent, and record the command,
  profile, model, and result in [docs/VERIFICATION.md](docs/VERIFICATION.md).

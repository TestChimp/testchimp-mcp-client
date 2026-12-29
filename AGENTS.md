# Agent contributor rules (not shipped in the npm package)

## MCP tool surface budget

Listed tools cost context on every turn. Prefer folding new behaviour into an existing tool (a `view`, `action`, `kind`, or response field) before adding a listed name.

Ceilings live in `src/mcp/toolBudget.ts`:

- listed stdio tools
- listed hosted tools
- stdio and hosted `tools/list` JSON character counts

Before merging a change that adds a listed tool or grows the hosted list past a ceiling:

1. Name the existing tool that was considered and why it could not absorb the change.
2. Keep any superseded name registered and callable. Mainstream MCP hosts only offer listed tools to the model, so hiding a superseded name from `tools/list` breaks older skills that still call it over MCP. Unlist (`unlisted: true`) only after a transition period once skills and docs no longer teach that MCP name.
3. Record the old-to-new row in `MIGRATION.md`.
4. Bump the ceilings in `src/mcp/toolBudget.ts` in the same change when the new size is intentional.
5. Run locally: `npm run build && node scripts/check-tool-budget.mjs` (and `npm test`).

Superseded names stay callable (CLI and `tools/call`) until an explicit owner decision removes them.

`HOSTED_OMITTED_TOOLS` is different from unlisted: omitted tools are not registered on the hosted server at all (they write the caller's laptop). Unlisted tools stay callable via `tools/call` and the CLI when a host invokes them by name.

## Backward compatibility

Additive by default for behaviour. Consolidation is allowed when the old name still works. Unlist only after a transition period once skills no longer teach the old MCP name. Removal of a callable alias needs an explicit owner decision.

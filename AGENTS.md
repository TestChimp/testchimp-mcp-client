# Agent contributor rules (not shipped in the npm package)

## MCP tool surface budget

Listed tools cost context on every turn. Prefer folding new behaviour into an existing tool (a `view`, `action`, `kind`, or response field) before adding a listed name.

Ceilings (post 2.11.0 consolidation) live in `src/mcp/toolBudget.ts`:

- listed stdio tools
- listed hosted tools
- stdio and hosted `tools/list` JSON character counts

Before merging a change that adds a listed tool or grows the hosted list past a ceiling:

1. Name the existing tool that was considered and why it could not absorb the change.
2. Keep any superseded name registered and callable; mark it `unlisted: true` on its `TOOL_DEFINITIONS` entry so it drops from `tools/list` without breaking older skills or scripts.
3. Record the old-to-new row in `MIGRATION.md`.
4. Bump the ceilings in `src/mcp/toolBudget.ts` in the same change when the new size is intentional.
5. Run locally: `npm run build && node scripts/check-tool-budget.mjs` (and `npm test`).

Do not remove a tool name in the same release that unlists it. Keep `get-eaas-config` as a standalone listed tool. Keep story/scenario create and update as separate listed tools.

`HOSTED_OMITTED_TOOLS` is different from unlisted: omitted tools are not registered on the hosted server at all (they write the caller's laptop). Unlisted tools stay callable via `tools/call` and the CLI.

## Monthly review

Once a month, or sooner if since the last review:

- reference markdown in the skill grows by 5 or more files, or reference words by about 10%
- listed MCP tools grow by 5 or more
- a release renames or adds a tool

produce a short consolidation candidate list (skill + CLI). Do not open a PR from the review alone unless asked. Prefer shortening repeated schema text and unlisting deprecated aliases before merging families.

## Backward compatibility

Additive by default for behaviour. Consolidation is allowed when the old name still works. Unlist before delete. Delete only after old names have been aliases for more than one release and the skill no longer tells agents to call them.

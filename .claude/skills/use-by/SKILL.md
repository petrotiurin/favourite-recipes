---
name: use-by
description: Record the use-by dates of a delivery and keep them up to date through the recipes MCP server, so recipes in this week and next week mark ingredients as frozen, to use soon or past their date. Use whenever the user says the shopping or the Ocado delivery has arrived, asks to record the use-by dates, or says they froze, unfroze, used up or replaced something ("I froze the chicken", "got fresh coriander").
---

# Use-by dates

The steps for this flow ship with the recipes MCP server, so they are always in step with its tools.

1. Call the recipes MCP server's `get_workflow_guide` tool with `{ "name": "use-by" }`.
2. Follow the guide it returns, step by step, for the user's request.

If the recipes MCP server's tools aren't available, tell the user it isn't connected (see `mcp-server/README.md` → "Connecting a client") and stop.

The guide's source is `mcp-server/workflows/use-by.md` (the design is `docs/use-by.md`): change the flow there, not here.

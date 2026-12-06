<!--
The use-by workflow, served by the recipes MCP server as the `use-by` prompt and by get_workflow_guide. This file is the single source of
truth (../docs/use-by.md is the design). It is separate from ocado-shop because it happens days later, once the order has arrived.
-->

# Use-by dates after a delivery

Use this when the shopping has arrived ("the Ocado delivery came", "record the use-by dates") and when the user freezes, unfreezes or replaces something ("I froze the chicken", "got fresh coriander from the corner shop"). Recipes in this week and next week then mark each ingredient as frozen, to use soon (today or tomorrow) or past its date, and the shopping page's Use by tab lets the family change them. Work only through the recipes MCP server's tools, never by editing files.

**The dates are a snapshot of the last delivery, not a record of the fridge.** The next delivery replaces them all. There is no "used up", no amounts and no several packs of one item.

## After a delivery: record every date in ONE call

1. **Open the delivered Ocado order** with Claude in Chrome (`mcp__claude-in-chrome__*`; load the tools in one ToolSearch call, call `tabs_context_mcp` first, work in your own new tab). The browser is already logged in. Go to https://www.ocado.com/orders, open the most recent **delivered** order and read each product's use-by ("Use by", "Best before" for fresh items, or the "Life" guarantee as a date). Read the page as text (`get_page_text`); never guess a date from the product type.
2. **Read the shopping list** with `get_shopping_list` (no arguments). Its items carry the catalogue names; match each Ocado product to the list item it was bought for. `get_recipe` shows each ingredient's catalogue id when a name is unclear.
3. **Leave out** what doesn't go off: pantry staples, tins, jars, dried goods and anything the server calls a staple or never-bought item (it refuses those, with the reason). Keep fresh produce, meat and fish, dairy and eggs, bakery, and fresh herbs.
4. **One call:** `set_use_by({ replace: true, delivered: "YYYY-MM-DD", items: [{ item: "<catalogue id>", use_by: "YYYY-MM-DD" }, ...] })`. `delivered` is the day the order arrived. Every item needs its date, exactly as Ocado gives it. Something that went straight into the freezer: `frozen: true` with its date. This replaces the previous delivery's dates; it is one commit and one site deploy.
5. If the call is refused, fix exactly what the message names (an id from its "closest" list, a staple left out, a date as YYYY-MM-DD) and send the whole call again: nothing was saved.

## Later changes: freeze, unfreeze, a new date

Call `get_use_by` first (it lists every item with its date and the recipes that use it), then one `set_use_by` without `replace`:
- **Froze it:** `{ item, frozen: true }`. The date is kept but stops counting.
- **Took it out of the freezer:** `{ item, frozen: false }`. The old date comes back; if it has passed, the tool warns: ask the user whether it is still fine or what date to use.
- **A new pack** (bought locally, a top-up): `{ item, use_by: "YYYY-MM-DD" }`. A new date is a fresh pack, so it is no longer frozen unless `frozen: true` comes with it.

Several changes go in the same call. In the chat, editors stage them with `stage_use_by` instead (one "Use by" card, Save now).

## Report back

Keep it short:
- How many items got a date, and the delivery day.
- **What needs using first:** anything with a use-by of today or tomorrow, with the recipe in this week that uses it (from `get_use_by`).
- **Products you couldn't match** to a list item or the catalogue, and any you left out (staples aside): name them so the user can say what they are.
- Any warning the tool gave (a date already passed).

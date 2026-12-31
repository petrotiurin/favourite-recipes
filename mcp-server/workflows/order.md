<!--
The order workflow, served by the recipes MCP server as the `order` prompt and by get_workflow_guide: for the agent that does the family's
shopping (Muse). It is shop-neutral; the shops' own guides (ocado-shop, sainsburys-shop) have the click-by-click tips for Claude in Chrome.
Design: ../docs/guided-week.md. Rules shared by every shop live in workflows/shared/.
-->

# Order the shopping list

Use this when the user asks you to order the shopping ("the kitchen check is done, please order next week's shopping list"). Work with the recipes MCP server's tools and the shop's website or app; never edit files.

**Three things are the user's, never yours:** the kitchen check, checking the basket, and paying. You fill the basket and stop.

1. **Is it ready?** Call `get_shopping_list` with no arguments and read its first line:
   - `READY TO ORDER`: go on.
   - `NOT READY`: don't order. Tell the user why (the line says) and wait. If they say to order anyway, do, from "To buy".
   - `ALREADY ORDERED` or `DELIVERED`: don't order again. Say so.
2. **Fill the basket** with exactly what is under "To buy", at the shop the user names (Ocado if they don't), by the rules below. For the shop's own favourites (at Ocado: the "Actual Favourites" list, never the default Favourites) and products, read `get_workflow_guide({ name: "ocado-shop" })` or `"sainsburys-shop"`: the product choices there apply to you too, the browser tips may not.
3. **Stop and report** (the last section). Never go to checkout.
4. **After the confirmation email** ("your order is confirmed" or similar; the user has checked the basket and paid): call `mark_ordered({ ordered_on: "YYYY-MM-DD" })` with the day of that email. This is what tells the site the order is placed, so don't call it when only the basket is filled. If it refuses the date, the email is about an older order: leave it.
5. **The day after the delivery**: follow `get_workflow_guide({ name: "use-by" })` to record the use-by dates from the delivery emails. Those dates close the week on the site.

<!-- include: shared/what-to-buy -->

<!-- include: shared/picking-rules -->

<!-- include: shared/non-negotiables -->

<!-- include: shared/report-back -->

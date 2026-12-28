# Guided week: stocktake, order and use-by dates

Status: **proposed** (December 2026), not built. The prototype is https://claude.ai/artifact/GVKranyDjocZouaBUEVYTQ ("Guided week").

The shopping page has three tabs all week (the list, At home, Use by), but each is useful for only one part of it. Nobody ticks
items in a shop any more: **Muse**, another agent, fills the basket through our MCP server. So the shopping page leaves the header, and one
card on the home page shows the job that's due.

## The week

| Stage | Who acts | The card (signed-in editors only) |
| --- | --- | --- |
| Next week is planned and the list is built | Editor | **Check the kitchen**, opening already filled in |
| The kitchen is checked | Editor tells Muse | **Ready for Muse**: Copy message for Muse; See the list; Change what's at home |
| Muse has filled the basket | Editor checks it and pays | **Check the basket**: open the shop; I've checked out; See the list |
| Checked out, then delivered | Nobody | One quiet line: "Ordered, 28 items" |
| The day after delivery, Muse adds the dates from the emails | Editor | **Did anything go in the freezer?** |
| Cooking | Nobody | A small "Use first" line, leading to every date |

- The site can't know a delivery has arrived until the dates do, so it asks nothing on delivery day. The freezer question
  covers what was frozen while unpacking as well as what could be frozen now.
- One card at a time. If two jobs are due (the freezer question, and a new list to check), the freezer question comes first.
- Signed out, the home page has no card, only recipes and their use-by marks. Sign-in moves to the header.

## How the site knows the stage

Worked out from saved data by one pure function in `shared/`, tested on its own, so the site and `get_shopping_list` agree.

| Saved | Where | Written by |
| --- | --- | --- |
| `stocktake` (exists) | `shopping-list.json` | The kitchen check |
| `basket: { at, shop }` (new) | `shopping-list.json` | Muse or Claude, with a new tool `set_basket_ready({ shop })` |
| `checked_out` (new, a timestamp) | `shopping-list.json` | "I've checked out" |
| `delivered` (exists) | `use-by.json` | `set_use_by` with `replace: true` |
| `freezer_checked: true` (new) | `use-by.json` | Done on the freezer question; a new delivery clears it |

- **A missed mark never blocks the week.** Dates for a delivery later than the stocktake's day end the order stages, whether or not
  `basket` and `checked_out` were set.
- **A new list starts again** without `stocktake`, `basket` or `checked_out`. Changing the plan's servings keeps all three.
- `set_basket_ready` is refused when no list or no stocktake is saved, so an agent can't skip the kitchen check unnoticed.
- `get_shopping_list` starts with the stage in words ("Ready to order", "Not checked yet: ask before ordering", "The basket is already full").
  If Muse later orders without being told, "Ready to order" is its signal and nothing else has to change.

## The kitchen check starts from a guess

The guess: shelf items (Pantry, Tins & jars, Frozen) are as they were last time, or at home if never asked; everything else needs buying.
Against the last four stocktakes it matched 48 of 67 rows (8 Nov), 72 of 93 (21 Nov), 47 of 67 (11 Dec) and 40 of 47 (23 Dec).

- **Memory:** a new file `data/at-home.json`, catalogue id to the last answer, updated in the commit that saves a stocktake. List items carry only
  names, so the server finds the id by catalogue name.
- **The risk** is a wrong "at home": it isn't bought. So "Probably at home" is listed first, and the guess is **never used until the editor
  presses Done**. Until then `get_shopping_list` treats everything as to buy and says the kitchen isn't checked.
- **The page:** two groups of chips, "Probably at home" and "Probably need" (by aisle). A tap switches one. An item with an amount then shows a
  − / + stepper for "some". This replaces the sliding bars.
- A list rebuilt in the same week keeps the answers already given, matched by item.

## Pages

- **`shopping-list.html` keeps its URL**, because the chat and the server's messages link to it. It holds the kitchen check when that's due, else a
  read-only list with the message for Muse and "Use Claude instead" (Ocado, Sainsbury's). No ticks, tabs or servings card.
- **Next week** gets a servings stepper on each recipe, for editors, saved in one go like everything else.
- **Dates:** one sheet to freeze an item or change its date (− 1 day, + 1 day, or pick one), opened from the freezer question, the Use first list
  or a marked ingredient on a recipe.
- **This week** is sorted by first use-by once there are dates ("Cook first"), instead of by meal.

Each job is still one Save: one commit, one deploy. The browser that saved shows the next card at once.

## Agents

- `workflows/use-by.md` tells agents to read dates from the Ocado website. It becomes: read them from the delivery emails, the day after, with the
  website as the fallback. It still sends one `set_use_by` with `replace: true`.
- `ocado-shop.md` and `sainsburys-shop.md` end with `set_basket_ready`. They still never check out.
- A new short guide, `workflows/order.md`, covers what any shopping agent must do whatever its tools: read the list, buy those exact amounts, call
  `set_basket_ready`, report what it couldn't find. Muse follows this one.

## Build order

Each step works on its own and can be its own pull request.

1. **Marks and guides:** the new fields, the stage function, `set_basket_ready`, the three guides. No visible change.
2. **The home card and read-only list:** Muse message, checkout, sign-in in the header. The header link, ticks and list tab go.
3. **The kitchen check:** `data/at-home.json`, the guess, the chips. The At home tab goes; servings move to Next week.
4. **Dates:** the freezer question, the sheet and the Use first list. The Use by tab goes.
5. **Cook first** order on the home page.

`design.md`, `CLAUDE.md` and the rules in `.claude/rules/` change with the step that makes them out of date.

## Not in this version

- Muse ordering without being told.
- Working out from the emails that checkout or delivery has happened.
- A live record of what's in the kitchen.

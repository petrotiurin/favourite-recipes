# Guided week: stocktake, order and use-by dates

Status: **built** (December 2026). The prototype was https://claude.ai/artifact/GVKranyDjocZouaBUEVYTQ.

The shopping page has three tabs all week (the list, At home, Use by), but each is useful for only one part of it. Nobody ticks
items in a shop any more: **Muse**, another agent, fills the basket through our MCP server. So the shopping page leaves the header, and one
card on the home page covers the stocktake and the order. Use-by dates and freezing are not a step: they're there whenever there are dates.

## The card

| State | The card (signed-in editors only) | What ends it |
| --- | --- | --- |
| Planned | **Check the kitchen**, opening already filled in | The editor presses Done |
| Checked | **Ready for Muse**: Copy message for Muse; See the list; Change what's at home | Muse reads the confirmation email and marks it ordered |
| Ordered | One quiet line, "Ordered, 28 items", with **Add dates yourself** | Use-by dates are saved, by Muse (from the emails, the day after) or by hand |
| Dates in | No card | A new list |

- **No basket or arrival states.** The editor checks the basket and pays as they do now, and knows when the food has come.
- **Add dates yourself** lists the ordered items that go off. The editor fills in as many as they like; the first save ends the order. Later dates
  are added the same way.
- **Use first** is a separate line, not a state. It shows whenever dates are saved, names the soonest items and opens every date, each with a
  freeze button. Freezing and unfreezing work all week. It can sit under the card when next week's list is already being checked.
- Signed out, there is no card and no freeze button, only recipes and their use-by marks. Sign-in moves to the header.

## How the site knows the state

One new field: `ordered` (a timestamp) in `shopping-list.json`, written by a new tool, `mark_ordered`. One pure function in `shared/` works out
the state, so the site and `get_shopping_list` agree (`shared/week-state.ts`). The first that fits:

1. `delivered` in `use-by.json` is later than the day of `stocktake` (without it, the day the list was made), or on or after the day of
   `ordered`: **dates in**. So a mark that is missing, or set late, doesn't matter, and dates typed in on the day of the order count.
2. `ordered` is set: **ordered**.
3. `stocktake` is set: **checked**.
4. Otherwise: **planned**.

- **A missed mark doesn't block the week:** the dates end the order whether or not `ordered` was set.
- **`mark_ordered` takes the day in the email** (`ordered_on`) and refuses one from before the list was made: that is an older order's email.
- **A few items mentioned in the chat** ("we've got eggs") set their `have` but not `stocktake`: they are not a kitchen check. They show in the check on
  top of the guess, and agents see them taken off.
- **Next week changed after the list was made:** the card says the list is out of date instead of offering the message, and agents are told it isn't ready.
- A new list starts without `stocktake` or `ordered`. Changing servings keeps both.
- `get_shopping_list` starts with the state in words ("Ready to order", "The kitchen isn't checked yet: ask before ordering", "Already ordered").
  If Muse later orders without being told, "Ready to order" is its signal.
- **Dates by hand, then Muse's:** Muse's `replace: true` for the same delivery overwrites the dates but keeps what is marked frozen. Dates by hand
  save `delivered` as that day, so "the same delivery" means one for this order within three days, not an equal date.

## The kitchen check starts from a guess

The guess: shelf items (Pantry, Tins & jars, Frozen) are as they were last time, or at home if never asked; everything else needs buying.
Against the last four stocktakes it matched 48 of 67 rows (8 Nov), 72 of 93 (21 Nov), 47 of 67 (11 Dec) and 40 of 47 (23 Dec).

- **Memory:** a new file `data/at-home.json`, catalogue id to the last answer and its day (`{ "have": true, "on": "2026-12-23" }`), updated in the commit that saves a stocktake. List items carry only
  names, so the server finds the id by catalogue name.
- **The risk** is a wrong "at home": it isn't bought. So what we think is at home opens each aisle, and the guess is **never used until the editor
  presses Done**. Until then `get_shopping_list` treats everything as to buy and says the kitchen isn't checked.
- **The page:** one list in the order you walk the kitchen: Fridge & fresh, Cupboard, Freezer (`placesOf` in `src/lib/shopping-state.ts`), with buttons to
  jump between them, then by aisle. Every ingredient is a row with its icon, in colour at home and faded to buy. A tap switches a row where it stands
  (inside an aisle, what was at home when the page opened comes first, and the order never changes while you tap). An item with an amount then shows
  a − / + for "some" in place of its words, so no row ever moves. "Done, n to buy" stays at the bottom of the screen, and the list fades out above it
  while there is more below. The list to buy has the same places and icons.
- **The icons** are `images/ingredients/<catalogue id>.webp`. The server makes one for every new catalogue item, in the same commit
  (`mcp-server/lib/ingredient-icons.ts`, under a cent each); without one the row shows the item's first letter, and the build doesn't mind.
- A list rebuilt in the same week keeps the answers already given, fresh food included: those from since the last delivery and at most five days
  before the list was made (`guessHave` in `shared/at-home.ts`).

## Pages

- **`shopping-list.html` keeps its URL**, because the chat and the server's messages link to it. It holds the kitchen check when that's due, else a
  read-only list with the message for Muse and "Use Claude instead" (Ocado, Sainsbury's). No ticks, tabs or servings card.
- **Next week** gets a servings stepper on each recipe, for editors, saved in one go (`POST /servings`) like everything else, until the order is placed.
- **Use-by dates** (`use-by.html`): what to use first, later and in the freezer, with a freeze button on each row, and typing in a new delivery's
  dates. Tapping a name opens one sheet to freeze it or change its date (− 1 day, + 1 day, or pick one). On a recipe, an editor gets a small button with
  the day on each dated ingredient, which opens the same sheet.
- **This week** is sorted by first use-by once there are dates ("Cook first"), instead of by meal.

Each job is still one Save: one commit, one deploy. The browser that saved shows the next card at once.

## Agents

- `workflows/use-by.md` tells agents to read dates from the Ocado website. It becomes: read them from the delivery emails, the day after, with the
  website as the fallback. It still sends one `set_use_by` with `replace: true`.
- A short new guide, `workflows/order.md`, is the one Muse follows: read the list, buy those exact amounts, never check out, report what it couldn't find,
  and call `mark_ordered` once the confirmation email arrives.
- `ocado-shop.md` and `sainsburys-shop.md` stay for Claude as the backup. Muse still marks the order from the email.

## Where it lives

- `shared/week-state.ts` (the state), `shared/at-home.ts` (the memory and the guess).
- The backend: `markOrdered`, `orderLine`, `saveStocktake` in `lib/shopping-list.ts`; `saveDatesByHand`, `sameDelivery` in `lib/use-by.ts`; `api/servings.ts`.
- The site: `getWeek` in `src/lib/site-data.ts` (what the build knows), `src/lib/week-local.ts` (what this browser saved a moment ago); the islands
  `WeekCard`, `Shopping` with `KitchenCheck`, `UseBy`, `DateSheet`, `RecipeDates`, `NextServings`.
- Tests: `mcp-server/test/guided-week.test.ts` (whole weeks, with an MCP client as Muse) and `src/islands/guided-week.test.tsx`.

## Not in this version

- Muse ordering without being told.
- A live record of what's in the kitchen.

# Guided week: stocktake, order and use-by dates

Status: **proposed** (December 2026), not built. The prototype is https://claude.ai/artifact/GVKranyDjocZouaBUEVYTQ.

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
the state, so the site and `get_shopping_list` agree. The first that fits:

1. `delivered` in `use-by.json` is later than the day of `ordered` (without it, of `stocktake`): **dates in**.
2. `ordered` is set: **ordered**.
3. `stocktake` is set: **checked**.
4. Otherwise: **planned**.

- **A missed mark doesn't block the week:** the dates end the order whether or not `ordered` was set.
- A new list starts without `stocktake` or `ordered`. Changing servings keeps both.
- `get_shopping_list` starts with the state in words ("Ready to order", "The kitchen isn't checked yet: ask before ordering", "Already ordered").
  If Muse later orders without being told, "Ready to order" is its signal.
- **Dates by hand, then Muse's:** Muse's `replace: true` for the same delivery overwrites the dates but keeps what is marked frozen. Dates by hand
  save `delivered` as that day, so "the same delivery" means one since the order, not an equal date.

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
- **Use-by dates:** the Use first list, with a freeze button on each row. Tapping a name, or a marked ingredient on a recipe, opens one sheet to
  freeze it or change its date (− 1 day, + 1 day, or pick one).
- **This week** is sorted by first use-by once there are dates ("Cook first"), instead of by meal.

Each job is still one Save: one commit, one deploy. The browser that saved shows the next card at once.

## Agents

- `workflows/use-by.md` tells agents to read dates from the Ocado website. It becomes: read them from the delivery emails, the day after, with the
  website as the fallback. It still sends one `set_use_by` with `replace: true`.
- A short new guide, `workflows/order.md`, is the one Muse follows: read the list, buy those exact amounts, never check out, report what it couldn't find,
  and call `mark_ordered` once the confirmation email arrives.
- `ocado-shop.md` and `sainsburys-shop.md` stay for Claude as the backup. Muse still marks the order from the email.

## Build order

Each step works on its own and can be its own pull request.

1. **The mark and the guides:** `ordered`, the state function, `mark_ordered`, the guides. No visible change.
2. **The home card and read-only list**, with sign-in in the header. The header link, ticks and list tab go.
3. **The kitchen check:** `data/at-home.json`, the guess, the chips. The At home tab goes; servings move to Next week.
4. **Dates:** the Use first list, the sheet, adding dates by hand, and "Cook first" order. The Use by tab goes.

`design.md`, `CLAUDE.md` and the rules in `.claude/rules/` change with the step that makes them out of date.

## Not in this version

- Muse ordering without being told.
- A live record of what's in the kitchen.

# UI design

The principles behind how the site looks and behaves, and the small vocabulary (colours, type, icons, components) every page
is built from. This is not a spec of each page: exact copy, sizes, flows and states live in the components and `styles/style.css`
(and, for the chat, in `docs/chatbot-design.md`). Change this file only when a principle, a token or a shared component changes,
not for every new feature or tweak.

The site is static HTML + one stylesheet + browser scripts (see CLAUDE.md). Every page is still written to HTML by the build, so it
shows at once and reads if a script fails; JS may add features that only exist with JS.

The look is **"Journal"**: a family cookbook you flick through. Names and headings in a serif, everything you read while
cooking in a plain sans, black ink on white, square-cornered photos. Photos lead every list, because that's how we pick what
to cook next.

## Principles

- **Phone first.** Most use is on a phone, in the kitchen or the shop. Lay out for a 390px screen with a 16px gutter, then let
  wider screens breathe (one breakpoint, 720px, where two-column layouts and floating panels start).
- **Photos first, chrome quiet.** No boxes, borders or shadows around recipes: a photo, a small-caps kicker, the name, one
  short meta line. Status lives in words (kickers, headings), not tinted cards or dashed borders.
- **One tile.** A recipe looks the same wherever it's listed (home grid, next week, chat cards): square photo, kicker, serif
  name, "20 min · 412 kcal". No feature slots or special layouts. The one mark a tile carries is its first use-by (this week's and
  next week's recipes): a small square tab on the photo's corner, an icon and "Mon 7".
- **Ingredients come with their icon, except in a recipe.** Wherever ingredients are listed as things you have, buy or keep (the kitchen check, the
  shopping list, the use-by dates, anything new like them), each row opens with its **food icon**. A recipe's ingredient list and steps stay plain
  text: there you read amounts while cooking. An ingredient named inside a sentence stays text too.
- **Icons over words, but never a puzzle.** Prefer an icon plus a number to a sentence. Keep one short hint where a gesture
  isn't obvious, and give every icon-only control an `aria-label`.
- **No emoji in the UI.** Meta reads as plain words; icons are the stroke SVGs below.
- **One accent, and colour means something.** Orange is the only accent and also this week's colour. Two reserved hues besides
  it: purple only for drafts, teal only for next week. No other colours for state (no green, red or blue); error messages are
  the one exception (a muted red box). The second exception is the chat's photo groups card: each recipe made from the
  user's photos gets a group hue (`--group-1` … `--group-6`), drawn **only as an outline** round its photos (on the card, the
  photos in the user's message and the enlarged view), so the same recipe is recognisable at a glance. Badges, rows and chips
  stay neutral, and the hue means only "these photos are one recipe"; the recipe's name is always written beside it.
- **Calm states.** Highlight with low-opacity tints of the accent, not solid fills. A screen full of "done" rows should still
  look quiet. Solid accent fills are for the one primary action on screen.
- **One thing to do next.** The week's shopping is one card on the home page that shows only the next job, for the person who can do it, and
  goes away when there is none (`docs/guided-week.md`). Things that can happen any day (freezing something) are not steps: they are always there.
- **Start from a guess, act on an answer.** A form about the kitchen opens filled in; nothing uses the guess until a person presses Done.
- **Batch writes.** Every save is a commit and a site deploy, so editing UIs collect changes locally and send them with one
  explicit **Save** (with a count), plus a way to drop unsaved changes. Never save on every tap.
- **A person commits.** Anything that writes (Save, Finalise, Save now) is a button a person taps, with fixed text drawn by
  the page, never a model's wording and never triggered by the model. Likewise the chat never navigates on its own: it offers
  a link to tap.
- **Only the latest is live.** In a conversation, only the last message's chips, questions and cards can be used; older ones
  fade and are disabled (or stay as plain links).
- **Say what's happening in plain words.** While something works, one quiet line ("Looking through the recipes…"), never tool
  names, ids or internals. When the user can't see why something is missing (a locked chat, an empty week), say so in one line.
- **Keep the cooking controls in reach.** On a recipe page, what you need with messy hands (servings, keep screen on) stays one
  tap away while you scroll.
- **Local is local.** Things only you care about (folded sections, servings picks on a recipe) stay in your browser
  and never write to the site.
- **Safe rendering.** Model text never goes through `innerHTML`, and a link is only a link when it points at the site's own
  origin.
- **Touch targets ≥ 44px**, visible focus rings (`:focus-visible`, 2px accent outline), and motion that still makes sense with
  `prefers-reduced-motion`.

## Colour tokens

Defined on `:root` in `styles/style.css`, with dark-mode values under `@media (prefers-color-scheme: dark)`. Always use the
tokens, never raw hex values in rules.

| Token | Light | Role |
| --- | --- | --- |
| `--bg` | `#ffffff` | Page background |
| `--surface` | `#ffffff` | Cards, lists, sheets |
| `--raised` | `#ffffff` | The selected segment or tab sitting on a `--track` |
| `--text` | `#161514` | Body text |
| `--text-muted` | `#6f6c68` | Secondary text, kickers, meta lines |
| `--border` | `#e7e5e1` | Rules and card borders |
| `--line` | `#efedea` | Dividers between rows inside a card |
| `--track` | `#f3f2ef` | Background of segmented controls, tabs and small pills; image placeholder |
| `--accent` | `#bc5422` | Icons, focus rings, small marks (not small text) |
| `--accent-ink` | `#a44617` | Accent-coloured text (this week, step numbers, active states) |
| `--accent-strong` | `#a8491b` | Filled primary buttons, with `--on-accent` text |
| `--current-soft` | `#fbf1ea` | Soft accent panels: saved state, picked options, the user's chat bubble |
| `--icon-muted` | `#a39a90` | Inactive icons and disabled steppers |
| `--draft` / `--draft-soft` | plum `#6e4d96` | Drafts only |
| `--next` | teal `#2b6c6e` (dark `#7fc4c1`) | Next week only |
| `--group-1` … `--group-6` | blue, green, rose, ochre, slate, brown | The chat's photo groups only, as a photo's outline |

## Type

Two Google Fonts families, loaded in `src/components/Layout.astro` with system fallbacks (`--serif`, `--sans`), so the page still
reads if they don't load:

- **Newsreader** (`--serif`), weight 400, for names and headings: the brand (italic), page and recipe titles, tile names, section
  headings (aisles in small caps, like a cookbook index). Tight tracking.
- **Public Sans** (`--sans`) for everything else: ingredients, steps, controls, meta.
- **Kicker** (`.kicker`): small uppercase sans with wide letter-spacing, `--text-muted` by default; in accent ink for this week,
  teal for next week. Kickers never name the draft status: a draft is marked only by one italic plum line on its own page.

Numbers use `font-variant-numeric: tabular-nums` so quantities line up.

## Icon language

Inline stroke SVGs, 24×24 viewBox, 2px stroke, `currentColor`, `aria-hidden` (the control around them carries the label).

The **house** tells how much of an item is at home:

| Icon | Meaning |
| --- | --- |
| House with its lower half filled (`--accent`) | Some at home |
| Solid house (`--accent`) | Enough at home |

Others: **arrow out of a box** (opens in another app or site), **arrow** (goes to another page), **check** (done, saved), **− / +** (fewer / more), **undo arrow** (drop unsaved changes), **person** (sign in),
**×** (close or drop), **thumbs** (feedback).

**Use-by marks** (`docs/use-by.md`), before an ingredient on recipes in this week or next week, and before the date on the use-by page (only soon and expired there; the row opens with its food icon), each with
its label as `title` and `aria-label`; no new hues, only these tokens:

| Icon | Meaning |
| --- | --- |
| Snowflake (`--text-muted`) | Frozen: the date no longer counts; on the use-by page, the freeze button |
| Clock (`--accent`) | Use soon: its use-by is today or tomorrow |
| Filled dot (`--accent-ink`) | Past its use-by |

A recipe's **first use-by** (its soonest delivered, unfrozen line) uses the same clock and dot, or the **calendar** in `--text-muted` when the
date is further off: on its tile's photo as a tab (`--bg` ground, "Mon 7") and beside its calories ("tomorrow · 7 Dec", "Wed 9 Dec").
Colour is only ever in the icon; the words stay in the meta's inks.

Also **calendar** (a date you can change).

## Components

The shared pieces, in `styles/style.css`. Reuse one before inventing a new one; a new pattern that several screens will share
gets a line here.

- **Tile**: the one recipe tile (see "One tile").
- **Plain rows** (`.plain-group`, `.plain-rows`): a serif heading with its count, then rows straight on the page divided by `--line`: name left, one
  muted fact right. No box around them. The list and the dates; each row opens with its food icon.
- **Card** (the chat's review cards): `--surface`, 1px `--border`, 14px radius, rows divided by `--line`.
- **Toast** (`.toast`): a word that something worked, over the page, gone by itself. Errors stay on the page (Status line).
- **Week card** (`.week-card`): `--current-soft`, 14px radius, a serif heading, one line, one primary button. `.is-quiet` is one row with an icon and an
  arrow, for something to know rather than do.
- **Food icon** (`.food-icon`, `FoodIcon.tsx`): a realistic cut-out of the ingredient (`images/ingredients/<id>.webp`, transparent, one style for all) on a
  50px soft tile (`--food`, `--food-home` when it's at home). Always beside the name, never instead of it; its first letter until there is an icon.
- **Kitchen row** (`.kc-row`): a fixed 64px row, so nothing moves whatever is in it: food icon, name and what's needed, then "At home" / "Have 2" /
  "To buy" with its house (solid, half, outline). To buy also fades the icon. A tap switches it; the last one tapped has a stepper in place of the words.
- **More below** (`SaveBar`'s `more`): over a long list the save bar has no line; the list fades out above it, slightly blurred, until its end is in view.
- **Segmented control** (`.seg`): buttons on a `--track` pill, the selected one `--raised` and bold. A small accent dot (`.unsaved-dot`) on a row
  means an unsaved change.
- **Stepper** (`.stepper`): − count + on the same track; buttons at a limit are disabled.
- **Primary button** (`.save-button`): full width, `--accent-strong`, can say what it does ("Done, 26 to buy"). One per screen.
- **Pill** (`.pill`) and **chip** (`.chat-chip`): rounded outline buttons for secondary actions and suggested replies; solid
  only when tapping it commits or answers a question.
- **Text button** (`.text-button`): accent-ink text, no border; `.is-quiet` for low-priority actions.
- **Icon button** (`.icon-button`): square or round, outline, icon only, `aria-label`.
- **Bottom sheet** (`.sheet`): slides up over a dimmed backdrop for short tasks; Escape or a tap on the backdrop closes it,
  focus moves into it.
- **Status line**: one quiet line for progress; a muted red box for errors.
- **Photo groups card** (`.chat-groups`, chat only): which of the user's photos make which recipe. Unsure pairs one at a time
  (both photos side by side, *Same recipe* / *Two recipes*), then every recipe with its photos (outlined in its hue) as a live preview,
  then one Done with fixed words. Shown only when there's a pair to ask about, or as the correction view when the user says a
  grouping is wrong (the model opens it). Any photo enlarges (`.chat-gview`, flick through the card's photos); moving a photo is a quiet
  "Wrong recipe?" there, opening the "Belongs to" sheet. Rare corrections stay out of the way.

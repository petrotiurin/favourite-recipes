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

- **Phone first.** Most use is on a phone, in the kitchen or the shop. Lay out for a 390px screen with a 20px gutter (16px on the
  shopping and use-by pages), then let wider screens breathe (one width breakpoint, 720px, where two-column layouts and floating panels start).
- **Space decides the layout.** Height counts as well as width: a phone on its side (at most 500px high) keeps the photo on the left and the phone's slim
  controls. On a laptop the photo sits beside the words, so what you came for is on the first screen.
- **Photos first, chrome quiet.** No boxes, borders or shadows around recipes: a photo, a small-caps kicker, the name, one
  short meta line. Status lives in words (kickers, headings), not tinted cards or dashed borders.
- **The task comes before the photo.** Photos lead lists, where we pick what to cook. On a recipe the job is cooking: the photo takes about a third
  of a phone's screen, and the ingredients start on the first one.
- **One tile.** A recipe looks the same wherever it's listed (home grid, next week, chat cards): square photo, kicker, serif
  name, "20 min · 412 kcal". No feature slots or special layouts. The one mark a tile carries is its first use-by (this week's and
  next week's recipes): a small square tab on the photo's corner, an icon and "Mon 7". One that is made already this week is the same tile, paler (`.is-made`).
- **Icons over words, but never a puzzle.** Prefer an icon plus a number to a sentence. Keep one short hint where a gesture
  isn't obvious, and give every icon-only control an `aria-label`.
- **No emoji in the UI.** Meta reads as plain words; icons are the stroke SVGs below.
- **One accent, and colour means something.** Cherry (a deep fruit red) is the only accent and also this week's colour. Two reserved hues besides
  it: purple only for drafts, teal only for next week. No other colours for state (no green, blue or second red); error messages are
  the one exception (a brighter, tomato-red box, always with words, never the accent). The second exception is the chat's photo groups card: each recipe made from the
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
- **Keep the cooking controls in reach**, on a phone most of all. On a recipe page, what you need with messy hands (servings, the ingredients, keep
  screen on) stays one tap away while you scroll, and looking at the ingredients never loses your step.
- **Back undoes the last thing.** An open sheet, panel or enlarged photo closes first and the page stays (`src/lib/back.ts`); a list comes back as you
  left it: search, filter and place. The chat's floating panel on a wide screen isn't over the page, so there Back is the page's.
- **Overlays behave the same.** Everything that opens over the page closes with its button, Escape and Back, keeps focus inside
  while it is open, and gives it back to what opened it (`src/lib/use-layer.ts`).
- **No dead ends.** An empty result says what was looked for and offers the next step (clear it, another course, ask the chat). Search looks where the
  answer may be: a recipe is found by its ingredients too.
- **The chat's bubble is always there**, in its corner: never hidden while you scroll, shrunk or moved into another bar. Only a save bar lifts it, and a sheet covers it.
- **Text can grow.** With the browser's text at 200% nothing is cut off or scrolls sideways: controls wrap, two columns become one. Steps are at most
  about 75 letters wide.
- **Scrolling only scrolls.** A phone's browser hides and shows its bars while you scroll, so nothing in view may be sized by the height left between them
  (`dvh`): photos use `vh`. Keep `dvh` for the limit of something with its own scroll.
- **The first photo loads first.** The photos of the first screen load at once (the top one or two with high priority), the rest when they come near.
- **Local is local.** Things only you care about (folded sections, servings picks on a recipe) stay in your browser
  and never write to the site.
- **Safe rendering.** Model text never goes through `innerHTML`, and a link is only a link when it points at the site's own
  origin.
- **Touch targets ≥ 44px**, no text under 13px, fields at 16px or more (an iPhone zooms in on smaller ones), visible focus rings (`:focus-visible`, 2px accent outline), and motion that still makes sense with
  `prefers-reduced-motion`.

## Colour tokens

Defined on `:root` in `styles/style.css`, with dark-mode values under `@media (prefers-color-scheme: dark)`. Always use the
tokens, never raw hex values in rules.

| Token | Light | Dark | Role |
| --- | --- | --- | --- |
| `--bg` | `#ffffff` | `#12110f` | Page background |
| `--surface` | `#ffffff` | `#1b1a18` | Cards, lists, sheets |
| `--raised` | `#ffffff` | `#36332f` | The selected segment or tab sitting on a `--track` |
| `--text` | `#161514` | `#f1eee9` | Body text |
| `--text-muted` | `#6f6c68` | `#a39f99` | Secondary text, kickers, meta lines |
| `--border` | `#e7e5e1` | `#2b2926` | Rules and card borders |
| `--line` | `#efedea` | `#24221f` | Dividers between rows inside a card |
| `--track` | `#f3f2ef` | `#262421` | Background of segmented controls, tabs and small pills; image placeholder |
| `--accent` | `#a8213f` | `#ef8b9b` | Cherry. Icons, focus rings, small marks (not small text) |
| `--accent-ink` | `#8c1832` | `#f3a0ad` | Accent-coloured text (this week, step numbers, active states) |
| `--accent-strong` | `#8c1832` | `#ef8b9b` | Filled primary buttons, with `--on-accent` text |
| `--on-accent` | `#ffffff` | `#2a0d13` | Text and icons on a filled accent button |
| `--current-soft` | `#faf0f1` | `#311e22` | Soft accent panels: saved state, picked options, the user's chat bubble |
| `--food` | `#f3f2ef` | `#3a3733` | The tile behind an ingredient's icon |
| `--food-home` | `#f7e8ea` | `#54373c` | The same tile when the ingredient is at home |
| `--icon-muted` | `#a19d97` | `#77726b` | Inactive icons and disabled steppers |
| `--draft` | `#6e4d96` | `#b49ae0` | Plum. Drafts only |
| `--draft-soft` | `#f4f0f8` | `#251f2e` | Soft plum panels, drafts only |
| `--next` | `#2b6c6e` | `#7fc4c1` | Teal. Next week only |
| `--group-1` … `--group-6` | blue, green, rose, ochre, slate, brown | lighter shades of the same | The chat's photo groups only, as a photo's outline |

**Why cherry.** The accent was a burnt orange (terracotta). Together with a serif that is the default look of AI-made sites, and close to Claude's own
orange, so we changed it in January 2027. Cherry still feels like food and a family cookbook, and as a filled button or accent text it has at least
7.5:1 contrast in both modes (4.5:1 is the minimum for any replacement). When you add or change a colour:

- Don't go back to orange, terracotta or rust for the accent, and keep the page background white (near-black in dark mode), never cream or beige.
- Don't bring in a new hue to make something stand out; use the accent, or weight and space.
- Keep the accent clearly apart from plum, teal and the error red, and check it in dark mode too.
- Newsreader stays: we compared nine other heading fonts and kept it, because it is minimal and unobtrusive.

## Type

Two Google Fonts families, loaded in `src/components/Layout.astro` with system fallbacks (`--serif`, `--sans`), so the page still
reads if they don't load:

- **Newsreader** (`--serif`), weight 400, for names and headings: the brand (italic), page and recipe titles, tile names, section
  headings (aisles in small caps, like a cookbook index). Tight tracking.
- **Public Sans** (`--sans`) for everything else: ingredients, steps, controls, meta.
- **Kicker** (`.kicker`): small uppercase sans (13px) with wide letter-spacing, `--text-muted` by default; in accent ink for this week,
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

**Use-by marks** (`docs/use-by.md`), before an ingredient on recipes in this week or next week and on the use-by page, each with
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
  muted fact right. No box around them. The list (each row opens with its food icon), the dates.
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
  focus moves into it and stays there; Back closes it too.
- **Cook bar** (`.cook-bar`): sticks to the top of a recipe. On a phone one slim row: servings, **Ingredients** (the page's own list as a panel under the bar, over
  the steps) and the screen's icon alone. Wide screens have the list beside the steps, and the words.
- **List count and empty list** (`.list-count`, `.list-empty`): what a search or filter came to, in the week heading's place; and when it is nothing, a serif
  line that says so with the next steps as pills.
- **Status line**: one quiet line for progress; a muted red box for errors.
- **Photo groups card** (`.chat-groups`, chat only): which of the user's photos make which recipe. Unsure pairs one at a time
  (both photos side by side, *Same recipe* / *Two recipes*), then every recipe with its photos (outlined in its hue) as a live preview,
  then one Done with fixed words. Shown only when there's a pair to ask about, or as the correction view when the user says a
  grouping is wrong (the model opens it). Any photo enlarges (`.chat-gview`, flick through the card's photos); moving a photo is a quiet
  "Wrong recipe?" there, opening the "Belongs to" sheet. Rare corrections stay out of the way.

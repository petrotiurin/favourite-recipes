// The shopping page (`client:load`, docs/guided-week.md): the list to buy, read-only and plain, drawn at build time and taken over in the browser. For a
// signed-in editor it is the kitchen check while that is due (KitchenCheck.tsx) and, once it's done, has the message for Muse, with Claude as the backup.
// Nobody ticks anything here: an agent does the shopping. What the browser knows (who is signed in, unsaved answers, a check saved a moment ago) is read
// after the first render, in a layout effect, so hydration starts from what the build wrote. The rules are in .claude/rules/shopping-list.md.
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { shortDay } from "../../shared/use-by-state.ts";
import { homeDay } from "../../shared/week-state.ts";
import { SHOPS, claudeMessage, museMessage } from "../lib/agent-messages.ts";
import { auth } from "../lib/auth.ts";
import { saveTo } from "../lib/save.ts";
import { amountText, buildAisles, counts, forgetOtherLists, keysFor, listedHave, load, needText, placesOf, remaining, save, startingHave, type Aisle, type Have, type Row, type ShoppingProps } from "../lib/shopping-state.ts";
import { currentPlan, localWeek, savedCheck, type LocalWeek, type SavedCheck } from "../lib/week-local.ts";
import CopyButton from "./CopyButton.tsx";
import FoodIcon from "./FoodIcon.tsx";
import KitchenCheck from "./KitchenCheck.tsx";
import { StatusLine } from "./SaveBar.tsx";
import Toast from "./Toast.tsx";

interface State {
  week: LocalWeek;
  plan: ShoppingProps["week"]["plan"];
  have: Have;
  /** Unsaved kitchen check answers, or null when nothing was touched. */
  draft: Have | null;
  /** "Change what's at home" on the home card (#check), after the check was done. */
  editing: boolean;
  error: string | null;
  toast: string | null;
  busy: boolean;
}

export default function Shopping(props: ShoppingProps) {
  const { week, stocktakeApi, icons = {} } = props;
  const aisles = useRef<Aisle[]>(null as unknown as Aisle[]);
  if (!aisles.current) aisles.current = buildAisles(props.sections);
  const rows = aisles.current.flatMap((a) => a.rows);
  const keys = keysFor(week.version);

  const [state, setState] = useState<State>(() => ({
    week: { state: week.state, buy: week.buy, stocktake: week.stocktake }, plan: week.plan, have: listedHave(aisles.current),
    draft: null, editing: false, error: null, toast: null, busy: false,
  }));
  const latest = useRef(state);
  const update = (patch: Partial<State>) => {
    latest.current = { ...latest.current, ...patch };
    setState(latest.current);
  };
  const [ready, setReady] = useState(false);
  useLayoutEffect(() => {
    forgetOtherLists(week.version);
    update({ week: localWeek(week), plan: currentPlan(week), have: savedCheck(week)?.have ?? latest.current.have, draft: load<Have | null>(keys.draft, null), editing: location.hash === "#check" });
    setReady(true);
  }, []);
  const editor = ready && !!stocktakeApi && !!auth.session.value;

  const { plan, have } = state;
  const at = state.week.state;
  const planned = at === "planned";

  // --- the kitchen check ---
  const start = startingHave(props, have, !planned);
  const answers = state.draft ?? start;
  const onAnswer = (id: string, value: true | number | undefined) => {
    const draft: Have = { ...(latest.current.draft ?? start) };
    if (value === undefined) delete draft[id];
    else draft[id] = value;
    save(keys.draft, draft);
    update({ draft, error: null });
  };
  async function onDone() {
    const done: Have = {};
    const items = rows.map((r) => {
      const v = answers[r.id];
      const kept = v === true || (typeof v === "number" && v > 0) ? v : undefined;
      if (kept !== undefined) done[r.id] = kept;
      return { name: r.item.name, ...(r.item.quantity ? { quantity: r.item.quantity } : {}), ...(kept !== undefined ? { have: kept } : {}) };
    });
    update({ busy: true, error: null });
    const res = await saveTo<{ stocktake?: string }>(stocktakeApi!, { items });
    update({ busy: false });
    if (!res.ok) return update({ error: res.error });
    const saved = res.body.stocktake || new Date().toISOString();
    save(keys.pending, { saved, have: done, buy: counts(rows, done, plan).buy } satisfies SavedCheck);
    save(keys.draft, undefined);
    if (location.hash) history.replaceState(history.state, "", location.pathname + location.search);
    update({ have: done, draft: null, editing: false, week: { ...state.week, state: "checked", stocktake: saved }, toast: "Saved" });
    window.scrollTo(0, 0);
  }

  if (editor && (planned || (at === "checked" && state.editing))) {
    return (
      <div id="shopping-app" data-state={at}>
        <h1 class="shopping-title">Check the kitchen</h1>
        <StatusLine text={state.error} error />
        <KitchenCheck
          aisles={aisles.current} plan={plan} start={start} have={answers} icons={icons} guessing={planned} changed={!!state.draft} busy={state.busy} onChange={onAnswer} onDone={() => void onDone()}
          onUndo={() => {
            save(keys.draft, undefined);
            update({ draft: null });
          }}
        />
      </div>
    );
  }

  // --- the list ---
  const buy = counts(rows, have, plan).buy;
  const items = `${buy} item${buy === 1 ? "" : "s"}`;
  const outdated = at === "checked" && week.outdated;
  const lede = outdated
    ? "Next week's recipes changed after this list was made. Ask for a new list first."
    : {
        planned: "The kitchen isn't checked yet.",
        checked: buy ? "Muse orders from this list." : "Everything is already at home.",
        ordered: `Ordered ${shortDay(homeDay(week.ordered))}.`,
        dates: week.state === "dates" && week.delivered ? `Delivered ${shortDay(week.delivered)}.` : "Delivered.",
      }[at];
  const line = (row: Row) => {
    const { status, left } = remaining(row, have, plan);
    return (
      <li key={row.id}>
        <FoodIcon name={row.item.name} src={icons[row.id]} />
        <span class="plain-name">
          {row.item.name}
          {row.item.note && <small>{row.item.note}</small>}
          {status === "partial" && <small>{`You have ${amountText(row, have[row.id] as number)}`}</small>}
        </span>
        <span class="plain-qty">{status === "partial" ? amountText(row, left as number) : needText(row, plan)}</span>
      </li>
    );
  };
  return (
    <div id="shopping-app" data-state={at}>
      <h1 class="shopping-title">{at === "ordered" || at === "dates" ? `${items} ordered` : `${items} to buy`}</h1>
      <p class="shop-status">{lede}</p>
      {editor && at === "checked" && !outdated && buy > 0 && <TellAgent buy={buy} />}
      {placesOf(aisles.current.map((aisle) => ({ ...aisle, rows: aisle.rows.filter((row) => remaining(row, have, plan).status !== "home") }))).map((place) => (
        <section class="plain-group" key={place.name}>
          <h2>{place.name}<small>{place.aisles.flatMap((a) => a.rows).length}</small></h2>
          {place.aisles.map((aisle) => (
            <div key={aisle.name}>
              {place.aisles.length > 1 && <h3>{aisle.name}</h3>}
              <ul class="plain-rows">{aisle.rows.map(line)}</ul>
            </div>
          ))}
        </section>
      ))}
      <Toast text={state.toast} onDone={() => update({ toast: null })} />
    </div>
  );
}

/** The message for Muse, and Claude as the backup, folded away. */
function TellAgent({ buy }: { buy: number }) {
  const [claude, setClaude] = useState(false);
  const [shop, setShop] = useState<(typeof SHOPS)[number]>(SHOPS[0]);
  return (
    <div class="tell-agent">
      <CopyButton text={museMessage(buy)} label="Copy message for Muse" to="Muse" />
      <button type="button" class="text-button" data-act="use-claude" aria-expanded={claude ? "true" : "false"} onClick={() => setClaude(!claude)}>{claude ? "Hide Claude" : "Use Claude instead"}</button>
      {claude && (
        <div class="use-claude">
          <div class="seg" role="group" aria-label="Shop">
            {SHOPS.map((s) => <button type="button" key={s.guide} aria-pressed={s === shop ? "true" : "false"} onClick={() => setShop(s)}>{s.name}</button>)}
          </div>
          <CopyButton key={shop.guide} text={claudeMessage(shop)} label={`Copy “Shop at ${shop.name}”`} to="Claude" class="text-button" />
        </div>
      )}
    </div>
  );
}

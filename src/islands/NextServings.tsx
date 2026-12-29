// How many people each planned recipe is for, on the Next week page, for a signed-in editor (`client:load`): a stepper under each tile (TileServings) and
// one Save bar for all of them (the default export). Servings decide how much is bought, so they can change until the order is placed.
import { useLayoutEffect, useState } from "preact/hooks";
import { auth } from "../lib/auth.ts";
import { useHydrated } from "../lib/hydrated.ts";
import { MAX_SERVINGS, pick, picked, savedPlan } from "../lib/next-servings.ts";
import { saveTo } from "../lib/save.ts";
import { currentPlan, keepPlan, localWeek, type WeekProps } from "../lib/week-local.ts";
import Icon from "./Icon.tsx";
import SaveBar, { StatusLine } from "./SaveBar.tsx";
import Toast from "./Toast.tsx";

interface Props {
  week: WeekProps;
  api: string;
}
const useSteppers = (week: WeekProps): boolean => {
  const hydrated = useHydrated();
  return hydrated && !!auth.session.value && ["planned", "checked"].includes(localWeek(week).state);
};

export function TileServings({ slug, title, week }: { slug: string; title: string; week: WeekProps }) {
  if (!useSteppers(week)) return null;
  const plan = savedPlan.value ?? currentPlan(week);
  if (!plan[slug]) return null; // planned after the list was made
  const n = picked.value[slug] ?? plan[slug];
  const step = (delta: 1 | -1) => (
    <button type="button" class="step" data-delta={delta} disabled={delta > 0 ? n >= MAX_SERVINGS : n <= 1} aria-label={`${delta > 0 ? "More" : "Fewer"} servings of ${title}`} onClick={() => pick(plan, slug, delta)}>
      <Icon name={delta > 0 ? "plus" : "minus"} />
    </button>
  );
  return (
    <div class={`tile-servings${picked.value[slug] ? " is-changed" : ""}`} data-slug={slug}>
      <span>For</span>
      <span class="stepper">
        {step(-1)}
        <span class="step-count" aria-live="polite" aria-label={`${title}, ${n} servings`}>{n}</span>
        {step(1)}
      </span>
    </div>
  );
}

export default function NextServings({ week, api }: Props) {
  const shown = useSteppers(week);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ text: string; error?: boolean } | null>(null);
  useLayoutEffect(() => {
    savedPlan.value = currentPlan(week);
  }, []);
  if (!shown) return null;
  const n = Object.keys(picked.value).length;
  async function onSave() {
    setBusy(true);
    setNotice(null);
    const servings = picked.value;
    const res = await saveTo(api, { servings });
    setBusy(false);
    if (!res.ok) return res.error && setNotice({ text: res.error, error: true });
    const plan = { ...(savedPlan.value ?? week.plan), ...servings };
    keepPlan(week, plan);
    savedPlan.value = plan;
    picked.value = {};
    setNotice({ text: "Saved" });
  }
  return (
    <>
      {notice?.error && <StatusLine {...notice} />}
      <Toast text={notice && !notice.error ? notice.text : null} onDone={() => setNotice(null)} />
      {(n > 0 || busy) && (
        <SaveBar busy={busy} onSave={() => void onSave()} onUndo={() => (picked.value = {})}>{`Save servings of ${n} recipe${n === 1 ? "" : "s"}`}</SaveBar>
      )}
    </>
  );
}

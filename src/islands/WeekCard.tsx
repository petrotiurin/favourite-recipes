// The home page's card (`client:load`, docs/guided-week.md): the one thing the week's shopping needs next, for a signed-in editor. Check the kitchen, then
// tell Muse, then a quiet line until the use-by dates are in, then nothing. "Use first" is a line of its own: it shows whenever there are dates. The
// build writes nothing for it (who is signed in is only known in the browser).
import { useLayoutEffect, useState } from "preact/hooks";
import { localToday, type RecipeUse } from "../../shared/use-by-state.ts";
import { itemsMade, markMade } from "../lib/made.ts";
import { museMessage } from "../lib/agent-messages.ts";
import { auth } from "../lib/auth.ts";
import { useHydrated } from "../lib/hydrated.ts";
import { currentUseBy, localWeek, type WeekProps } from "../lib/week-local.ts";
import { loadUseByLocal, useFirstWords, type UseByProps } from "../lib/use-by-tab.ts";
import CopyButton from "./CopyButton.tsx";
import Icon from "./Icon.tsx";
import { StatusLine } from "./SaveBar.tsx";

export interface WeekCardProps {
  week: WeekProps | null;
  useBy: UseByProps | null;
  /** Which recipes use what: what only made ones needed isn't to use first. */
  uses?: RecipeUse[];
}

const items = (n: number) => `${n} item${n === 1 ? "" : "s"}`;

export default function WeekCard({ week, useBy, uses = [] }: WeekCardProps) {
  const hydrated = useHydrated();
  const editor = hydrated && !!auth.session.value;
  const [notice, setNotice] = useState<{ text: string; error?: boolean } | null>(null);
  useLayoutEffect(
    () =>
      auth.onChange((_s, info) => {
        if (info.type === "password-saved") setNotice({ text: info.message ?? "" });
        else if (info.type === "error") setNotice({ text: info.message ?? "", error: true });
        else if (info.type === "sign-in" || info.type === "sign-out") setNotice(null);
      }),
    [],
  );
  // what was saved as made from here shows on the tiles before the site has it
  useLayoutEffect(() => {
    if (editor) markMade(document, uses);
  }, [editor]);
  const message = notice && <StatusLine text={notice.text} error={notice.error} />;
  if (!editor) return <div class="week-cards">{message}</div>;
  const dates = currentUseBy(useBy, week);
  return (
    <div class="week-cards">
      {message}
      {week && <OrderCard week={week} />}
      {dates && <UseFirst useBy={dates} made={itemsMade(uses, week)} />}
    </div>
  );
}

function OrderCard({ week }: { week: WeekProps }) {
  const { state, buy } = localWeek(week);
  if (state === "dates") return null;
  if (state === "ordered") {
    return (
      <section class="week-card is-quiet" data-state="ordered">
        <a class="week-line" href="shopping-list.html">
          <Icon name="check" />
          <span><strong>{`Ordered, ${items(buy)}`}</strong><small>Use-by dates appear here after the delivery</small></span>
          <Icon name="arrow" />
        </a>
        <a class="text-button" href="use-by.html#add">Add dates yourself</a>
      </section>
    );
  }
  if (week.outdated) {
    return (
      <section class="week-card" data-state="outdated">
        <h2>The shopping list is out of date</h2>
        <p>Next week's recipes changed after it was made. Ask for a new list first.</p>
        <div class="week-links"><a class="text-button" href="shopping-list.html">See the list</a></div>
      </section>
    );
  }
  if (state === "planned") {
    const n = Object.keys(week.plan).length;
    return (
      <section class="week-card" data-state="planned">
        <h2>Check the kitchen</h2>
        <p>{`${n} recipe${n === 1 ? "" : "s"} planned. We think ${week.guessed} of the ${week.total} ingredients are already at home.`}</p>
        <a class="save-button" href="shopping-list.html">Check the kitchen</a>
      </section>
    );
  }
  return (
    <section class="week-card" data-state="checked">
      <h2>{buy ? "Ready for Muse" : "Nothing to buy"}</h2>
      <p>{buy ? `The kitchen is checked. ${items(buy)} to buy.` : "Everything on the list is at home."}</p>
      {buy > 0 && <CopyButton text={museMessage(buy)} label="Copy message for Muse" to="Muse" />}
      <div class="week-links">
        <a class="text-button" href="shopping-list.html">See the list</a>
        <a class="text-button" href="shopping-list.html#check">Change what's at home</a>
      </div>
    </section>
  );
}

function UseFirst({ useBy, made }: { useBy: UseByProps; made: ReadonlySet<string> }) {
  return (
    <a class="week-card is-quiet week-line" href="use-by.html" data-state="use-first">
      <Icon name="clock" />
      <span><strong>Use first</strong><small>{useFirstWords(useBy.rows, loadUseByLocal(useBy), localToday(), made)}</small></span>
      <Icon name="arrow" />
    </a>
  );
}

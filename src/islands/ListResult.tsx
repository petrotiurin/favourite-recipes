// What the home page's search and course filter came to (both `client:load`, drawn from src/lib/recipe-list.ts; the build writes nothing for them):
// - `ListCount` (the default export), in the week heading's place: how many, and a way to the recipes that only use it.
// - `ListEmpty`, in the grid's place when there is nothing: why, and what to do next.
import { useLayoutEffect, useState } from "preact/hooks";
import { useHydrated } from "../lib/hydrated.ts";
import { found, isNarrowed, list, setList } from "../lib/recipe-list.ts";

const recipes = (n: number) => `${n} recipe${n === 1 ? "" : "s"}`;

export default function ListCount() {
  const on = useHydrated() && isNarrowed(list.value);
  const { all, q } = list.value;
  const f = found.value;
  let text = "";
  if (on && f?.shown) {
    const verb = f.shown === 1 ? "uses" : "use";
    text = f.by === "uses" ? `${recipes(f.shown)} ${verb} ${q.trim()}` : f.by === "mix" ? `${recipes(f.shown)} ${verb} all of these` : recipes(f.shown);
  }
  return (
    <div class="list-count">
      <p role="status">{text}</p>
      {text && f!.more > 0 && (
        <button type="button" class="text-button" aria-pressed={all ? "true" : "false"} onClick={() => setList({ all: !all })}>
          {all ? "Names only" : `${f!.more} more ${f!.more === 1 ? "uses" : "use"} it`}
        </button>
      )}
    </div>
  );
}

const COURSE = (course: string) => course.charAt(0).toUpperCase() + course.slice(1);

export function ListEmpty() {
  const { q, course } = list.value;
  const f = found.value;
  const empty = useHydrated() && isNarrowed(list.value) && !!f && !f.shown;
  // The chat is on the page only on some builds, and hidden from some visitors.
  const [chat, setChat] = useState(false);
  useLayoutEffect(() => setChat(!!document.querySelector(".chat-bubble:not([hidden])")), [empty]);
  if (!empty) return null;
  const words = q.trim();
  const clear = () => {
    setList({ q: "", ...(f.elsewhere ? {} : { course: "all" }) });
    document.getElementById("recipe-search")?.focus();
  };
  return (
    <div class="list-empty">
      <h2>{`Nothing ${words ? `for “${words}”` : ""}${words && course !== "all" ? " " : ""}${course === "all" ? "" : `in ${COURSE(course)}`}`}</h2>
      {words && <p>{f.elsewhere ? `${recipes(f.elsewhere)} in the other courses.` : "No recipe has it in its name or ingredients."}</p>}
      <div class="list-empty-next">
        {f.elsewhere > 0 && <button type="button" class="pill" data-act="all-courses" onClick={() => setList({ course: "all" })}>Show all courses</button>}
        {words && <button type="button" class="pill" data-act="clear" onClick={clear}>Clear search</button>}
        {!words && <button type="button" class="pill" data-act="all" onClick={() => setList({ course: "all" })}>Show every recipe</button>}
        {words && chat && (
          <button type="button" class="pill" data-act="ask" onClick={() => document.dispatchEvent(new CustomEvent("recipes:ask-chat", { detail: `Any ideas with ${words}?` }))}>
            Ask the chat
          </button>
        )}
      </div>
    </div>
  );
}

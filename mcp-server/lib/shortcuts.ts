// Answers that need no model (docs/chatbot-design.md 7.1 Finalise) to "Next week has N recipes. Is it ready to become this week?".
// "No, just add these": next week keeps its recipes, the tray's are added to it, and Finalise carries on with the list's review.
// A typed "not yet" / "later": nothing is staged, Finalise stops and the tray goes back to collecting. A model that is asked to work these
// out can loop for a minute (it did), so the server does it: deterministic, instant, no spend.
import type { ModelMessage } from "./types/rows.ts";

const PROMOTE_QUESTION = /ready to become this week/i;
const NOT_YET = /^\s*(not yet|not now|not yet please|wait|later|hold on|not ready)\s*[.!]?\s*$/i;
const JUST_ADD = /^\s*(no|nope|no thanks|no thank you|(no,?\s+)?just add (these|them|it|this))\s*[.!]?\s*$/i;

/** The question's answers, always these: the server answers both, so the model's own wording never reaches the panel. */
export const PROMOTE_OPTIONS = ["Start next week", "No, just add these"];

export const isPromoteQuestion = (question: unknown) => PROMOTE_QUESTION.test(String(question || ""));
export const isNotYet = (text: unknown) => NOT_YET.test(String(text || ""));
export const isJustAdd = (text: unknown) => JUST_ADD.test(String(text || ""));

/** Is the newest thing in the (stored) history an unanswered promote question from ask_user? */
export function promoteQuestionOpen(history: readonly ModelMessage[]) {
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (m.role === "tool") continue; // its result
    if (m.role !== "assistant") return false; // the user spoke after it
    return (m.tool_calls || []).some((c) => {
      if (c.function?.name !== "ask_user") return false;
      try {
        const args: { question?: unknown } | null = JSON.parse(c.function.arguments);
        return isPromoteQuestion(args?.question);
      } catch {
        return false;
      }
    });
  }
  return false;
}

export const NOT_YET_REPLY = "OK, next week stays as it is and nothing changes. Finalise again when you're ready.";

export const JUST_ADD_REPLY = "OK, next week keeps its recipes, and these join it when you save.";

// The bar at the bottom of a page with unsaved changes: undo, and one Save with its words. Draws nothing when there is nothing to save.
import type { ComponentChildren } from "preact";
import Icon from "./Icon.tsx";

interface Props {
  busy: boolean;
  onSave: () => void;
  /** Left out: no undo button. */
  onUndo?: () => void;
  undoLabel?: string;
  /** There is more of the page below the bar: it fades out above it. */
  more?: boolean;
  children: ComponentChildren;
}

export default function SaveBar({ busy, onSave, onUndo, undoLabel = "Undo unsaved changes", more, children }: Props) {
  return (
    <div class={`save-bar${more === undefined ? "" : " fades"}${more ? " has-more" : ""}`} id="save-bar">
      {onUndo && !busy && (
        <button type="button" class="icon-button" data-act="undo" aria-label={undoLabel} onClick={onUndo}>
          <Icon name="undo" />
        </button>
      )}
      <button type="button" class="save-button" data-act="save" disabled={busy} onClick={onSave}>{busy ? "Saving…" : children}</button>
    </div>
  );
}

export const StatusLine = ({ text, error }: { text: string | null; error?: boolean }) => (text ? <p class={`shopping-status${error ? " is-error" : ""}`} role="status">{text}</p> : null);

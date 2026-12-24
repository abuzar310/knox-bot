import type { SelectHTMLAttributes } from "react";

/**
 * A dropdown showing a saved value inside an ActionForm. React ignores a changed `defaultValue` on a select that is
 * already on the page, so after a save the form's reset put the old choice back, and the next save stored it again.
 * A new key gives the select its new saved value.
 */
export function SavedSelect(props: SelectHTMLAttributes<HTMLSelectElement> & { defaultValue: string }) {
  return <select key={props.defaultValue} {...props} />;
}

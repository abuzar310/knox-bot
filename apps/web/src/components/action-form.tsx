"use client";

import {
  startTransition,
  useActionState,
  useEffect,
  useRef,
  type CSSProperties,
  type FormEvent,
  type ReactNode,
} from "react";
import {
  submitDashboardForm,
  type DashboardFormName,
  type FormResult,
} from "@/app/dashboard/[guildId]/actions";

/**
 * A dashboard form whose save reports back. A server action that throws shows only Next.js's generic error page in
 * production (the message is hidden), so a mistyped value looked like the dashboard had crashed. Saves go through
 * submitDashboardForm, which returns the problem instead, and it is shown under the form.
 */
export function ActionForm({
  action,
  locked = false,
  className,
  style,
  children,
}: {
  /** which dashboard save this form runs */
  action: DashboardFormName;
  /** the person may look but not save: every field and button is off (the save itself checks again) */
  locked?: boolean;
  className?: string;
  style?: CSSProperties;
  children: ReactNode;
}) {
  const [result, formAction, pending] = useActionState<FormResult, FormData>(submitDashboardForm, null);
  const formRef = useRef<HTMLFormElement>(null);

  // React clears a form after every action it runs, failed or not, so one bad number on the long economy or
  // moderation forms threw away every other edit. The submit is sent from here instead (React then leaves the fields
  // alone); `action` stays so the form still posts before the page's script has loaded.
  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    // a double click would run the save twice, and the "add" forms would add the same thing twice
    if (pending) return;
    const formData = new FormData(event.currentTarget, (event.nativeEvent as SubmitEvent).submitter);
    startTransition(() => formAction(formData));
  }

  // cleared only after a save went through: the "add" forms empty out, and fields pick up the newly saved values
  useEffect(() => {
    if (result?.ok) formRef.current?.reset();
  }, [result]);

  return (
    <form ref={formRef} action={formAction} onSubmit={onSubmit} className={className} style={style} aria-busy={pending}>
      <input type="hidden" name="dashboardAction" value={action} />
      {locked ? (
        <fieldset disabled className="locked-fields">
          {children}
        </fieldset>
      ) : (
        children
      )}
      {result && !result.ok ? (
        <p role="alert" className="form-error">
          {result.error}
        </p>
      ) : null}
      {result?.ok && !pending ? (
        <p role="status" className="form-saved">
          Saved.
        </p>
      ) : null}
    </form>
  );
}

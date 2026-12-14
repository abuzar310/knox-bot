"use client";

import Link from "next/link";
import { useEffect } from "react";

/**
 * Shown when a dashboard page fails to load (Discord or the database didn't answer). In production Next.js hides
 * the real message, so this says what usually helps instead of the generic crash page.
 */
export default function DashboardError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  return (
    <main>
      <h1>This page didn&apos;t load</h1>
      <p className="muted">
        Discord or the database didn&apos;t answer in time. Wait a few seconds and try again. If it keeps happening, sign
        in again.
      </p>
      {error.digest ? <p className="muted">Error id: {error.digest}</p> : null}
      <div className="row" style={{ marginTop: "1rem", gap: "1rem" }}>
        <button className="btn" type="button" onClick={() => reset()}>
          Try again
        </button>
        <Link href="/dashboard">Servers</Link>
        <Link href="/login">Sign in again</Link>
      </div>
    </main>
  );
}

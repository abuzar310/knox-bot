import type { SaveAccess } from "@/app/dashboard/_lib/rules";

/** the line above a settings page for someone who may look at it but not save */
export function SaveAccessNote({ access }: { access: SaveAccess }) {
  if (access === "allowed") return null;
  return (
    <p className="muted" role="note">
      {access === "denied"
        ? "You can look at these settings, but only the server owner and ZARU admins can save changes."
        : "ZARU couldn't check your rank in this server, so saving is off: try again in a minute, or sign out and back in."}
    </p>
  );
}

/** a saved value too long for its box, in full: a locked box can't be scrolled */
export function LockedValue({ locked, value }: { locked: boolean; value: string | null }) {
  return locked && value ? <span className="locked-value">{value}</span> : null;
}

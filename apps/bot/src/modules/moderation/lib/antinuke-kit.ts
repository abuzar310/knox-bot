// Who may change anti-nuke. It is the guard against a rogue or hacked admin, so an admin must not be able to switch
// it off or put themselves (or a friend) on the trusted list: whatever weakens it is for the server owner alone.
// Switching it on, choosing what it does, or taking someone off the trusted list only makes it stricter.
// Pure: plain data in and out, so it is tested without Discord (antinuke-kit.test.ts).

type AntiNukeSettings = { antiNuke: boolean; antiNukeWhitelist: readonly string[] };

/** why this change to anti-nuke is refused, or null */
export function antiNukeChangeRefusal(before: AntiNukeSettings, after: AntiNukeSettings, by: { isOwner: boolean }): string | null {
  if (by.isOwner) return null;
  if (before.antiNuke && !after.antiNuke) return "Only the server owner can switch anti-nuke off.";
  if (after.antiNukeWhitelist.some((id) => !before.antiNukeWhitelist.includes(id))) return "Only the server owner can add trusted accounts to anti-nuke.";
  return null;
}

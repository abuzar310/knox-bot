// Locking a channel and opening it again without losing what was set before: /lock remembers the @everyone
// overwrite as it was, and /unlock puts exactly that back (a channel that never allowed reactions stays that way).
// Pure: plain data in and out, so it is tested without Discord (lock-kit.test.ts).

/** what /lock turns off for @everyone */
export const LOCK_PERMISSIONS = ["SendMessages", "SendMessagesInThreads", "AddReactions"] as const;
export type LockPermission = (typeof LOCK_PERMISSIONS)[number];
/** per permission: true allowed on the channel, false denied, null left to the role */
export type OverwriteState = Record<LockPermission, boolean | null>;

type BitsLike = { has(permission: LockPermission): boolean };

/** the @everyone overwrite's say on the locked permissions; no overwrite at all leaves every one to the role */
export function overwriteState(overwrite: { allow: BitsLike; deny: BitsLike } | null | undefined): OverwriteState {
  const out = {} as OverwriteState;
  for (const name of LOCK_PERMISSIONS) out[name] = overwrite?.allow.has(name) ? true : overwrite?.deny.has(name) ? false : null;
  return out;
}

/** what /lock writes: every locked permission denied */
export function lockEdit(): OverwriteState {
  const out = {} as OverwriteState;
  for (const name of LOCK_PERMISSIONS) out[name] = false;
  return out;
}

/**
 * What /unlock writes: the remembered state, read defensively because it comes back from storage. With none (a
 * channel locked before this was kept, or by hand) every locked permission goes back to the role, as it always did.
 */
export function unlockEdit(remembered: unknown): OverwriteState {
  const prior = remembered && typeof remembered === "object" ? (remembered as Record<string, unknown>) : {};
  const out = {} as OverwriteState;
  for (const name of LOCK_PERMISSIONS) {
    const value = prior[name];
    out[name] = value === true || value === false ? value : null;
  }
  return out;
}

/**
 * What ending a lockdown writes for SendMessages. A lockdown only closes channels @everyone could write in, so the
 * channel either allowed it outright or left it to the role: when the server-wide @everyone role can't send, it was
 * the allow, and that comes back (setting it to "not set" would leave the channel read-only).
 */
export function lockdownReopenValue(everyoneRoleCanSend: boolean): true | null {
  return everyoneRoleCanSend ? null : true;
}

/**
 * What /lock does with its record of how the channel was. Locked twice, the first record is kept: it is the one that
 * knows. A record for a channel that is open now is left from a lock undone by hand, and the channel may have
 * changed since, so a fresh one replaces it. A running lockdown's deny is not how the channel really is: the record
 * keeps what ending the lockdown would put back, or /unlock after the lockdown would leave the channel read-only.
 */
export function lockRecordPlan(
  current: OverwriteState,
  opts: { hasRecord: boolean; inLockdown: boolean; everyoneRoleCanSend: boolean },
): { replaceOld: boolean; save: OverwriteState | null } {
  const replaceOld = opts.hasRecord && current.SendMessages !== false;
  if (opts.hasRecord && !replaceOld) return { replaceOld: false, save: null };
  const save = { ...current };
  if (save.SendMessages === false && opts.inLockdown) save.SendMessages = lockdownReopenValue(opts.everyoneRoleCanSend);
  return { replaceOld, save };
}

import { describe, expect, it } from "vitest";
import { lockEdit, lockRecordPlan, lockdownReopenValue, overwriteState, unlockEdit } from "./lock-kit.js";

const bits = (...names: string[]) => ({ has: (name: string) => names.includes(name) });

describe("lock and unlock", () => {
  it("reads the @everyone overwrite as it is before a lock", () => {
    expect(overwriteState(undefined)).toEqual({ SendMessages: null, SendMessagesInThreads: null, AddReactions: null });
    expect(overwriteState({ allow: bits("SendMessages"), deny: bits("AddReactions") })).toEqual({ SendMessages: true, SendMessagesInThreads: null, AddReactions: false });
  });

  it("locks every permission", () => {
    expect(lockEdit()).toEqual({ SendMessages: false, SendMessagesInThreads: false, AddReactions: false });
  });

  it("puts back what was there, so a channel without reactions keeps that", () => {
    const before = overwriteState({ allow: bits("SendMessages"), deny: bits("AddReactions") });
    expect(unlockEdit(before)).toEqual(before);
  });

  it("falls back to the role for anything not remembered or not readable", () => {
    expect(unlockEdit(null)).toEqual({ SendMessages: null, SendMessagesInThreads: null, AddReactions: null });
    expect(unlockEdit({ SendMessages: "yes", AddReactions: false })).toEqual({ SendMessages: null, SendMessagesInThreads: null, AddReactions: false });
  });

  it("reopens a lockdown channel with the allow it needed when @everyone can't send server-wide", () => {
    expect(lockdownReopenValue(true)).toBeNull();
    expect(lockdownReopenValue(false)).toBe(true);
  });

  describe("what /lock remembers", () => {
    const open = { SendMessages: null, SendMessagesInThreads: null, AddReactions: false };
    const locked = lockEdit();
    const plain = { hasRecord: false, inLockdown: false, everyoneRoleCanSend: true };

    it("remembers the channel as it is on a first lock", () => {
      expect(lockRecordPlan(open, plain)).toEqual({ replaceOld: false, save: open });
    });

    it("keeps the first record when the channel is locked twice", () => {
      expect(lockRecordPlan(locked, { ...plain, hasRecord: true })).toEqual({ replaceOld: false, save: null });
    });

    it("replaces a record left from a lock undone by hand", () => {
      const changedSince = { SendMessages: true, SendMessagesInThreads: null, AddReactions: null };
      expect(lockRecordPlan(changedSince, { ...plain, hasRecord: true })).toEqual({ replaceOld: true, save: changedSince });
    });

    it("does not remember a running lockdown's deny as how the channel was", () => {
      const lockedDown = { SendMessages: false, SendMessagesInThreads: null, AddReactions: null };
      expect(lockRecordPlan(lockedDown, { ...plain, inLockdown: true }).save).toEqual({ ...lockedDown, SendMessages: null });
      expect(lockRecordPlan(lockedDown, { ...plain, inLockdown: true, everyoneRoleCanSend: false }).save).toEqual({ ...lockedDown, SendMessages: true });
      // a deny that is not the lockdown's stays as it was
      expect(lockRecordPlan(lockedDown, plain).save).toEqual(lockedDown);
    });
  });
});

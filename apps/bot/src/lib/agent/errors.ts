// Refusals a tool throws from prepare/recheck/execute/prepareUndo/undo: the loop turns them into an is_error
// tool_result the model can read, and the ledger records them as "refused". Owned by the core package (design.md §1.6).
export type RefusalCode =
  | "not_found"
  | "ambiguous"
  | "rank"
  | "asker_permission"
  | "bot_permission"
  | "hierarchy"
  | "protected"
  | "owner"
  | "self"
  | "invalid"
  | "limit"
  | "held"
  | "mfa"
  | "unsupported"
  | "drift"
  | "budget"
  | "disabled"
  | "blocked_text"
  | "settings_loading"
  | "tainted";

/** one of several things a name matched: the model lists them and asks the asker which one */
export type Candidate = { id: string; label: string; detail?: string };

export class ToolRefusal extends Error {
  override name = "ToolRefusal";
  constructor(
    readonly code: RefusalCode,
    /** plain words the asker can read: "<@123>'s top role is above yours" */
    readonly reason: string,
    readonly candidates: Candidate[] = [],
  ) {
    super(reason);
  }
}

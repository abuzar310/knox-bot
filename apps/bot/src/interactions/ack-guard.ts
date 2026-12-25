// Discord drops an interaction that is not answered within 3 s. When a handler is slow (a cold database, a busy PC),
// the router answers for it: a private "thinking…" for commands and forms, a silent ack for buttons and menus. The
// patches below make the handler's own later reply land where it meant it to:
// - a private reply stays private, and a public one is re-posted publicly (Discord can't change a response's visibility);
//   so is an edit of a reply the handler never made, which was written for the old public "thinking…";
// - a button's reply is a new message, never an edit of the shared panel the button sits on;
// - a second deferReply/deferUpdate is a no-op instead of an "already acknowledged" crash;
// - a form (modal) that can no longer open says so instead of throwing.
import { MessageFlags, MessageFlagsBitField, type Interaction } from "discord.js";

type Options = Record<string, unknown>;
type Body = string | Options;
type Fn = (...args: never[]) => Promise<unknown>;

/** what the reply options ask for: a message only the user sees? */
export function wantsPrivate(options: unknown): boolean {
  if (!options || typeof options !== "object") return false;
  const o = options as { ephemeral?: unknown; flags?: unknown };
  if (o.ephemeral === true) return true;
  if (o.flags == null) return false;
  try {
    return new MessageFlagsBitField(o.flags as never).has(MessageFlags.Ephemeral);
  } catch {
    return false;
  }
}

/** reply options as edit options: the parts that only make sense on a first response are dropped */
function asEdit(options: Body): Options {
  if (typeof options === "string") return { content: options };
  const { ephemeral: _e, flags, fetchReply: _f, withResponse: _w, ...rest } = options;
  if (flags == null) return rest;
  try {
    // an edit can't make a message private, but it may keep the other flags (suppress embeds)
    const kept = new MessageFlagsBitField(flags as never).remove(MessageFlags.Ephemeral).bitfield;
    return kept ? { ...rest, flags: kept } : rest;
  } catch {
    return rest;
  }
}

/** targets the handler's "reply" when it isn't the interaction's own first message */
function isOriginal(message: unknown) {
  return message === undefined || message === "@original";
}

export const TOO_LATE_FOR_FORM = "That took too long to open. Press it again.";

/**
 * patches the interaction's reply methods and returns the watchdog's answer; call it once, before any handler runs.
 * Returns null for interactions that can't be answered (autocomplete).
 */
export function guardAcks(interaction: Interaction): { autoAck(): void } | null {
  if (!interaction.isRepliable()) return null;
  const target = interaction as unknown as Record<string, Fn | boolean | undefined> & { deferred: boolean; replied: boolean };
  const bound = (name: string) => {
    const fn = target[name];
    return typeof fn === "function" ? (fn.bind(interaction) as (...args: unknown[]) => Promise<unknown>) : null;
  };
  const orig = {
    reply: bound("reply")!,
    deferReply: bound("deferReply")!,
    editReply: bound("editReply")!,
    followUp: bound("followUp")!,
    fetchReply: bound("fetchReply")!,
    deleteReply: bound("deleteReply")!,
    deferUpdate: bound("deferUpdate"),
    update: bound("update"),
    showModal: bound("showModal"),
  };
  const isComponent = interaction.isMessageComponent();
  const state = {
    /** what the watchdog did: "private" = an ephemeral "thinking…", "update" = a silent button ack */
    auto: null as "private" | "update" | null,
    /** how the interaction was first answered, by the watchdog or the handler (set when the request starts) */
    ack: null as "reply" | "update" | "modal" | null,
    /** the watchdog's own request, so a handler never races it with a second first-answer */
    acking: null as Promise<unknown> | null,
    /** the handler asked for a public "thinking…" after the watchdog had already sent a private one */
    wantsPublic: false,
    /** the message that is the handler's reply when it isn't the interaction's first message */
    replyId: null as string | null,
    /** the handler has called one of its reply methods (reply, defer, edit, follow-up, update, form) */
    answered: false,
  };
  const withReplyId = (options: Body) => ({ ...asEdit(options), message: state.replyId });
  /**
   * a handler that edits or follows up a reply it never made was written for the old public watchdog "thinking…"
   * (music's ack(): "Searching…" then the panel, whose id it keeps), so its answer is re-posted publicly, as on
   * its fast path; only options that ask for privacy keep it private
   */
  const adopt = (options: Body) => {
    if (state.auto === "private" && !state.answered && !wantsPrivate(options)) state.wantsPublic = true;
    state.answered = true;
  };

  /** Discord can't turn a private "thinking…" public, so post a public follow-up and drop the private placeholder */
  const publish = async (options: Body) => {
    // end the private "thinking…" first: while it still loads, a follow-up would replace it and stay private
    await orig.editReply({ content: "Posted below.", embeds: [], components: [] });
    const message = (await orig.followUp(asEdit(options))) as { id: string };
    state.replyId = message.id;
    await orig.deleteReply().catch(() => undefined);
    return message;
  };
  const publishPending = () => state.auto === "private" && state.wantsPublic && !state.replyId;
  /** the handler's own first answer; marked before the request so the watchdog never sends a second one */
  const first = <T>(kind: "reply" | "update" | "modal", send: () => Promise<T>) => {
    state.ack ??= kind;
    return send();
  };

  // each patch first waits for the watchdog's request if one is out, and only then: with nothing pending, the
  // handler's own first answer has to be marked synchronously, before the watchdog's timer can fire
  Object.assign(interaction, {
    async deferReply(options: Options = {}) {
      if (state.acking) await state.acking;
      state.answered = true;
      if (!target.deferred && !target.replied) return first("reply", () => orig.deferReply(options));
      if (state.auto === "private") {
        // already "thinking…" privately; a public answer is re-posted when it comes
        if (!wantsPrivate(options)) state.wantsPublic = true;
        return undefined;
      }
      if (state.auto === "update" && !state.replyId) {
        // a button the watchdog acked silently: the handler's answer becomes a new message, not an edit of the panel
        const message = (await orig.followUp({ content: "Working on it…", ephemeral: wantsPrivate(options) })) as { id: string };
        state.replyId = message.id;
        return undefined;
      }
      return orig.deferReply(options);
    },
    async reply(options: Body) {
      if (state.acking) await state.acking;
      state.answered = true;
      if (!target.deferred) return first("reply", () => orig.reply(options));
      // a reply is a new message: after a silent button ack it must not overwrite the panel (one member's role
      // result on the public role board), and a private one must stay private
      if (state.ack === "update" && !state.replyId) return orig.followUp(options);
      if (state.auto === "private" && !state.replyId && !wantsPrivate(options)) return publish(options);
      return orig.editReply(state.replyId ? withReplyId(options) : asEdit(options));
    },
    async editReply(options: Body) {
      if (state.acking) await state.acking;
      adopt(options);
      if (publishPending()) return publish(options);
      if (state.replyId && (typeof options === "string" || isOriginal(options.message))) return orig.editReply(withReplyId(options));
      return orig.editReply(options);
    },
    async followUp(options: Body) {
      if (state.acking) await state.acking;
      adopt(options);
      if (publishPending() && !wantsPrivate(options)) return publish(options);
      return orig.followUp(options);
    },
    async fetchReply(message?: string) {
      if (state.acking) await state.acking;
      return orig.fetchReply(state.replyId && isOriginal(message) ? state.replyId : message);
    },
    async deleteReply(message?: string) {
      if (state.acking) await state.acking;
      return orig.deleteReply(state.replyId && isOriginal(message) ? state.replyId : message);
    },
  });
  if (orig.deferUpdate && orig.update) {
    const { deferUpdate, update } = orig;
    Object.assign(interaction, {
      async deferUpdate(options: Options = {}) {
        if (state.acking) await state.acking;
        state.answered = true;
        if (state.auto === "update" && target.deferred) return undefined; // the watchdog already did
        return first("update", () => deferUpdate(options));
      },
      async update(options: Body) {
        if (state.acking) await state.acking;
        state.answered = true;
        // after a silent ack, editing the original message is exactly what update() would have done
        if (state.auto === "update" && target.deferred) return orig.editReply(asEdit(options));
        return first("update", () => update(options));
      },
    });
  }
  if (orig.showModal) {
    const { showModal } = orig;
    Object.assign(interaction, {
      async showModal(modal: unknown, options?: unknown) {
        if (state.acking) await state.acking;
        state.answered = true;
        if (state.auto && target.deferred) {
          // Discord opens a form only as the very first answer, and the watchdog already gave one
          if (state.auto === "update") await orig.followUp({ content: TOO_LATE_FOR_FORM, ephemeral: true });
          else await orig.editReply({ content: TOO_LATE_FOR_FORM });
          return undefined;
        }
        return first("modal", () => showModal(modal, options));
      },
    });
  }

  return {
    autoAck() {
      if (target.deferred || target.replied || state.ack) return;
      // private by default: a reply meant for one member must never become public; a public one is re-posted
      state.auto = isComponent ? "update" : "private";
      state.ack = isComponent ? "update" : "reply";
      const ack = isComponent && orig.deferUpdate ? orig.deferUpdate() : orig.deferReply({ ephemeral: true });
      state.acking = ack.catch(() => {
        // too late or already answered: the handler's own calls behave as if the watchdog never ran
        state.auto = null;
        state.ack = null;
      });
    },
  };
}

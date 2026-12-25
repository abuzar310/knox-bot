// Tools of ZARU's AI that are about one person's own things. One list of each kind for everything that shows or keeps
// what the AI did: the bot, the database package and the website.

/** what someone sets for themselves (reminders, notes, how ZARU answers them): it changes nothing on the server, so only they see that it happened */
export const PERSONAL_TOOLS: ReadonlySet<string> = new Set(["my_memory", "my_reminders", "my_style"]);

/** those whose calls and results hold the person's own private words */
export const PRIVATE_TEXT_TOOLS: ReadonlySet<string> = new Set(["my_memory", "my_reminders"]);

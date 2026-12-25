// The ids of /privacy's buttons, menus and forms. The routers are loaded with the bot and import only this. An id names
// the server and what is wanted, never a person: everything works on whoever pressed.
export const PRIVACY_PREFIX = "knox:privacy:";

const ACTIONS = ["home", "notes", "one", "all", "allyes", "delete", "erase", "memory", "readable", "server"] as const;
export type PrivacyAction = (typeof ACTIONS)[number];
export type PrivacyPress = { action: PrivacyAction; guildId: string; /** a switch carries the state it asks for, so an old panel or a second tap does no harm */ on: boolean };

/** guildId "0": no server is chosen yet (the menu in a DM) */
export const privacyId = (action: PrivacyAction, guildId: string, on?: boolean): string => `${PRIVACY_PREFIX}${action}:${guildId}${on === undefined ? "" : on ? ":on" : ":off"}`;

export function parsePrivacyId(customId: string): PrivacyPress | null {
  const match = /^knox:privacy:([a-z]+):(0|\d{17,20})(?::(on|off))?$/.exec(customId);
  const action = ACTIONS.find((one) => one === match?.[1]);
  if (!match || !action) return null;
  // a switch without a state asks for nothing
  if ((action === "memory" || action === "readable") !== (match[3] !== undefined)) return null;
  return { action, guildId: match[2]!, on: match[3] === "on" };
}

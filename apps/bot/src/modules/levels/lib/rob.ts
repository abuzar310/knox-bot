// /eco rob's odds and loot, kept pure so the risk against the reward stays testable.

/** the best odds any robbery gets: even a nearly broke robber against a huge wallet is caught one time in four */
export const ROB_MAX_CHANCE = 0.75;

/**
 * the chance a robbery works: the victim's cash against the robber's worth plus that cash, so the poor have a better
 * shot at the rich. The robber's worth counts as at least a third of that cash, which caps the odds at 75%: a 100-coin
 * robber against a 10k wallet used to get through 99% of the time.
 */
export function robChance(robberNet: number, victimWallet: number): number {
  if (!(victimWallet > 0)) return 0;
  const worth = Math.max(robberNet, victimWallet * ((1 - ROB_MAX_CHANCE) / ROB_MAX_CHANCE));
  return victimWallet / (worth + victimWallet);
}

/**
 * coins taken on success: 10–35% of the victim's cash (at least 25), but never more than the robber's own wallet,
 * which is what they put at risk, nor more than fits under their cash cap (`room`). `roll` is 0–1.
 */
export function robLoot(victimWallet: number, robberWallet: number, room: number, roll = Math.random()): number {
  const share = Math.max(25, Math.floor(victimWallet * (0.1 + roll * 0.25)));
  return Math.max(0, Math.min(room, robberWallet, share));
}

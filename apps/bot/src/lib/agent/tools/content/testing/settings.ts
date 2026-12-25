// The stand-in for persistGuildSettings in the content tools' tests, on its own so a vi.mock factory can load it
// without loading the tools (which import the very module being replaced).
import type { GuildSettings } from "@knox/config";
import type { KnoxClient } from "../../../../../client.js";

/** the next read of the server's config sees what was saved; contexts made earlier keep what they had */
export async function saveInPlace(client: KnoxClient, guildId: string, next: GuildSettings): Promise<GuildSettings> {
  const config = await client.guildConfig.get(guildId);
  config.settings = structuredClone(next);
  return config.settings;
}

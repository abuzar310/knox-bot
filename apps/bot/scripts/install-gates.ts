/**
 * Close #chat until 18+ or 18- is picked, and keep current members talking.
 * Run: pnpm --filter @knox/bot exec tsx scripts/install-gates.ts <guildId> <memberRoleId>
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { installChatGate } from "../src/modules/community/lib/chat-gate.js";

const guildId = process.argv[2];
const memberRoleId = process.argv[3];
if (!guildId || !memberRoleId) {
  console.error("usage: tsx scripts/install-gates.ts <guildId> <memberRoleId>");
  process.exit(1);
}

/** DISCORD_TOKEN from the repo's .env, read only when the environment doesn't have it (and the file may not exist) */
function tokenFromEnvFile(): string | undefined {
  const file = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../../.env");
  if (!existsSync(file)) return undefined;
  // Node's parser handles quotes, comments and Windows line ends; the \r strip is for older Node versions
  return parseEnv(readFileSync(file, "utf8")).DISCORD_TOKEN?.replace(/\r/g, "").trim() || undefined;
}

const token = process.env.DISCORD_TOKEN?.trim() || tokenFromEnvFile();
if (!token) {
  console.error("DISCORD_TOKEN is required (set it in the environment or in the repo's .env)");
  process.exit(1);
}

const lines = await installChatGate(token, guildId, memberRoleId);
for (const line of lines) console.log(line);

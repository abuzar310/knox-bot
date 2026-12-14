import Link from "next/link";
import { redirect } from "next/navigation";
import { ne } from "drizzle-orm";
import { guilds } from "@knox/db";
import { auth, signOut } from "@/auth";
import { BrandMark } from "@/components/brand-mark";
import { canManageGuild } from "@/lib/guilds";
import { getDb } from "@/lib/db";
import { inviteUrl } from "@/lib/invite";
import { getUserGuilds } from "./_lib/discord";

/**
 * Servers the bot itself has recorded. The dashboard also makes a `guilds` row, with owner "unknown", when someone
 * opens a server's page by URL; the bot writes the real owner when it joins and at every start, so only its rows
 * count. (A server the bot has since left still shows as present: the bot doesn't record leaving yet. Once it sets
 * the owner back to "unknown" when it leaves, no schema change needed, this check picks that up as it is.)
 */
async function fetchBotPresentGuildIds(): Promise<Set<string>> {
  const { db } = getDb();
  const rows = await db.select({ id: guilds.id }).from(guilds).where(ne(guilds.ownerId, "unknown"));
  return new Set(rows.map((r) => r.id));
}

export default async function DashboardPage() {
  const session = await auth();
  if (!session?.accessToken) redirect("/login");

  const [userGuilds, botGuildIds] = await Promise.all([
    getUserGuilds(session.accessToken),
    fetchBotPresentGuildIds().catch(() => new Set<string>()),
  ]);

  const manageable = userGuilds.filter(canManageGuild);

  return (
    <main>
      <div className="nav">
        <p className="brand" style={{ margin: 0 }}>
          <BrandMark />
        </p>
        <form
          action={async () => {
            "use server";
            await signOut({ redirectTo: "/" });
          }}
        >
          <button className="btn secondary" type="submit">
            Sign out
          </button>
        </form>
      </div>
      <h1>Servers</h1>
      <p className="muted">Pick a server ZARU Bot is in. Invite the bot if it is missing.</p>

      <div className="panel grid">
        {manageable.length === 0 ? (
          <p className="muted">No manageable servers found for this Discord account.</p>
        ) : (
          manageable.map((guild) => {
            const present = botGuildIds.has(guild.id);
            const invite = inviteUrl(guild.id);
            return (
              <div key={guild.id} className="guild-link" style={{ display: "grid", gap: "0.5rem" }}>
                <div style={{ display: "flex", justifyContent: "space-between", gap: "1rem" }}>
                  <strong>{guild.name}</strong>
                  <span className="muted">{present ? "bot present" : "bot missing"}</span>
                </div>
                {present ? (
                  <Link href={`/dashboard/${guild.id}`}>Configure →</Link>
                ) : invite ? (
                  <a href={invite} target="_blank" rel="noreferrer">
                    Invite ZARU Bot →
                  </a>
                ) : (
                  <span className="muted">Set DISCORD_CLIENT_ID (or AUTH_DISCORD_ID) to generate invite links</span>
                )}
              </div>
            );
          })
        )}
      </div>
    </main>
  );
}

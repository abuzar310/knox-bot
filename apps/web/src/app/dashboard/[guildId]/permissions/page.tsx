import Link from "next/link";
import { redirect } from "next/navigation";
import { KNOX_RANKS } from "@knox/shared";
import { auth } from "@/auth";
import { BrandMark } from "@/components/brand-mark";
import { DashboardNav } from "@/components/dashboard-nav";
import {
  canManageGuild,
  getPermissionRoles,
} from "@/lib/guilds";
import { checkRankMappingAccess, getUserGuilds } from "@/app/dashboard/_lib/discord";
import { ActionForm } from "@/components/action-form";

export default async function PermissionsPage({
  params,
}: {
  params: Promise<{ guildId: string }>;
}) {
  const { guildId } = await params;
  const session = await auth();
  if (!session?.accessToken) redirect("/login");

  const userGuilds = await getUserGuilds(session.accessToken);
  const guild = userGuilds.find((g) => g.id === guildId);
  if (!guild || !canManageGuild(guild)) redirect("/dashboard");

  const rows = await getPermissionRoles(guildId);
  const map = new Map(rows.map((r) => [r.rank, r.roleId]));
  // the save checks this again; here it only explains why the fields are locked
  const access = await checkRankMappingAccess(guild, session.accessToken, rows);
  const locked = access !== "allowed";

  return (
    <main>
      <DashboardNav guildId={guildId} />
      <p className="brand">
        <BrandMark />
      </p>
      <h1>Permissions</h1>
      <p className="muted">
        Map Discord role IDs to ZARU ranks. Guild owner always has owner rank.
      </p>
      {access === "denied" ? (
        <p className="muted">
          Only the server owner or a ZARU admin can change rank roles. Ask one of them, or have them use{" "}
          <code>/set-rank-role</code> in Discord.
        </p>
      ) : access === "need-roles" ? (
        <p className="muted">
          ZARU couldn&apos;t read your roles in this server, so it can&apos;t tell whether you are a ZARU admin. Sign out
          and sign in again (ZARU now asks Discord for your server roles), or use <code>/set-rank-role</code> in Discord.
        </p>
      ) : null}

      <div className="panel grid">
        {KNOX_RANKS.filter((r) => r !== "owner").map((rank) => (
          <ActionForm key={rank} action="saveRankRoleAction" className="row">
            <input type="hidden" name="guildId" value={guildId} />
            <input type="hidden" name="rank" value={rank} />
            <label style={{ flex: 1 }}>
              {rank}
              <input
                type="text"
                name="roleId"
                placeholder="Discord role snowflake"
                defaultValue={map.get(rank) ?? ""}
                disabled={locked}
                required
              />
            </label>
            <button className="btn secondary" type="submit" disabled={locked}>
              Save
            </button>
          </ActionForm>
        ))}
      </div>
    </main>
  );
}

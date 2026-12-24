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
import { getSaveAccess, getUserGuilds } from "@/app/dashboard/_lib/discord";
import { ActionForm } from "@/components/action-form";
import { SaveAccessNote } from "@/components/save-access-note";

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
  const access = await getSaveAccess(guild, session.accessToken);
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
      <SaveAccessNote access={access} />

      <div className="panel grid">
        {KNOX_RANKS.filter((r) => r !== "owner").map((rank) => (
          <ActionForm key={rank} action="saveRankRoleAction" locked={locked} className="row">
            <input type="hidden" name="guildId" value={guildId} />
            <input type="hidden" name="rank" value={rank} />
            <label style={{ flex: 1 }}>
              {rank}
              <input
                type="text"
                name="roleId"
                placeholder="Discord role snowflake"
                defaultValue={map.get(rank) ?? ""}
                required
              />
            </label>
            <button className="btn secondary" type="submit">
              Save
            </button>
          </ActionForm>
        ))}
      </div>
    </main>
  );
}

import { redirect } from "next/navigation";
import { auth } from "@/auth";
import { BrandMark } from "@/components/brand-mark";
import { DashboardNav } from "@/components/dashboard-nav";
import { canManageGuild, ensureGuildRow, getGuildSettings } from "@/lib/guilds";
import { getDb } from "@/lib/db";
import { getSaveAccess, getUserGuilds } from "@/app/dashboard/_lib/discord";
import { ActionForm } from "@/components/action-form";
import { LockedValue, SaveAccessNote } from "@/components/save-access-note";
import { SavedSelect } from "@/components/saved-select";

export default async function WelcomePage({ params }: { params: Promise<{ guildId: string }> }) {
  const { guildId } = await params;
  const session = await auth();
  if (!session?.accessToken) redirect("/login");
  const guild = (await getUserGuilds(session.accessToken)).find((row) => row.id === guildId);
  if (!guild || !canManageGuild(guild)) redirect("/dashboard");
  const { db } = getDb();
  await ensureGuildRow(db, { id: guild.id, name: guild.name, icon: guild.icon });
  const community = (await getGuildSettings(guildId)).community;
  const access = await getSaveAccess(guild, session.accessToken);
  const locked = access !== "allowed";

  return (
    <main>
      <DashboardNav guildId={guildId} />
      <p className="brand">
        <BrandMark />
      </p>
      <h1>Welcome</h1>
      <p className="muted">The picture card can sit on top of an image you host. Use a direct https link to a png or jpg.</p>
      <SaveAccessNote access={access} />
      <ActionForm action="saveWelcomeAction" locked={locked} className="panel grid">
        <input type="hidden" name="guildId" value={guildId} />
        <label className="toggle">
          <span><strong>Welcome messages</strong></span>
          <input type="checkbox" name="welcomeEnabled" defaultChecked={community.welcomeEnabled} />
        </label>
        <label>
          Welcome channel id
          <input type="text" name="welcomeChannelId" defaultValue={community.welcomeChannelId ?? ""} />
        </label>
        <label className="toggle">
          <span><strong>Picture card</strong></span>
          <input type="checkbox" name="welcomeCardEnabled" defaultChecked={community.welcomeCardEnabled} />
        </label>
        <label>
          Card heading
          <input type="text" name="welcomeCardHeading" defaultValue={community.welcomeCardHeading} maxLength={24} />
        </label>
        <label>
          Subtitle ({`{count}`} is the member number)
          <input type="text" name="welcomeCardSubtitle" defaultValue={community.welcomeCardSubtitle} maxLength={80} placeholder="You are the {count} member" />
        </label>
        <label>
          Avatar side
          <SavedSelect name="welcomeAvatarSide" defaultValue={community.welcomeAvatarSide}>
            <option value="left">Left</option>
            <option value="right">Right</option>
          </SavedSelect>
        </label>
        <label>
          Photo darkness (0–80)
          <input type="text" name="welcomeOverlay" defaultValue={String(community.welcomeOverlay)} />
        </label>
        <label>
          Background image URL
          <input type="text" name="welcomeBackgroundUrl" defaultValue={community.welcomeBackgroundUrl ?? ""} placeholder="https://…" />
          <LockedValue locked={locked} value={community.welcomeBackgroundUrl} />
        </label>
        <button type="submit">Save welcome</button>
      </ActionForm>
    </main>
  );
}

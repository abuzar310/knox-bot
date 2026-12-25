import { redirect } from "next/navigation";
import { auth } from "@/auth";
import { BrandMark } from "@/components/brand-mark";
import { DashboardNav } from "@/components/dashboard-nav";
import { canManageGuild, ensureGuildRow, getGuildSettings } from "@/lib/guilds";
import { getDb } from "@/lib/db";
import { getSaveAccess, getUserGuilds } from "@/app/dashboard/_lib/discord";
import { ActionForm } from "@/components/action-form";
import { SaveAccessNote } from "@/components/save-access-note";

export default async function MusicPage({ params }: { params: Promise<{ guildId: string }> }) {
  const { guildId } = await params;
  const session = await auth();
  if (!session?.accessToken) redirect("/login");
  const guild = (await getUserGuilds(session.accessToken)).find((row) => row.id === guildId);
  if (!guild || !canManageGuild(guild)) redirect("/dashboard");
  const { db } = getDb();
  await ensureGuildRow(db, { id: guild.id, name: guild.name, icon: guild.icon });
  const features = (await getGuildSettings(guildId)).features;
  const access = await getSaveAccess(guild, session.accessToken);
  const locked = access !== "allowed";

  return (
    <main>
      <DashboardNav guildId={guildId} />
      <p className="brand">
        <BrandMark />
      </p>
      <h1>Music</h1>
      <p className="muted">
        <code>?musicroom</code> makes a Music voice channel in the voice category and keeps ZARU there. People type in the music chat and the panel appears in that channel. <code>?play song name</code> also works. A DJ rank on the Permissions page keeps skip votes for everyone else.
      </p>
      <SaveAccessNote access={access} />
      <ActionForm action="saveMusicAction" locked={locked} className="panel grid">
        <input type="hidden" name="guildId" value={guildId} />
        <label>
          Request channel id
          <input type="text" name="musicChannelId" defaultValue={features.musicChannelId ?? ""} placeholder="Typing a song name here plays it" />
        </label>
        <label>
          24/7 voice channel id
          <input type="text" name="alwaysVoiceChannelId" defaultValue={features.alwaysVoiceChannelId ?? ""} placeholder="ZARU stays in this voice channel" />
        </label>
        <label>
          Starting volume (1–100)
          <input type="text" name="musicVolume" defaultValue={String(features.musicVolume)} />
        </label>
        <label>
          Leave an empty channel after (seconds, 0 stays)
          <input type="text" name="musicLeaveSeconds" defaultValue={String(features.musicLeaveSeconds)} />
        </label>
        <button type="submit">Save music</button>
      </ActionForm>
    </main>
  );
}

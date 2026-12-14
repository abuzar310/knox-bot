import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Guild, VoiceBasedChannel } from "discord.js";
import type { KnoxClient } from "../client.js";
import type { KnoxTrack } from "./youtube.js";

vi.mock("../logger.js", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const yt = vi.hoisted(() => ({
  searchByName: vi.fn(),
  downloadTrackAudio: vi.fn(),
  youtubeSearch: vi.fn(),
  soundcloudSearch: vi.fn(),
  deleteCachedFile: vi.fn(),
}));

vi.mock("./youtube.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("./youtube.js")>()), ...yt }));

const { GuildMusic } = await import("./music-session.js");
const { setAlwaysVoice } = await import("./always-voice.js");

type Session = InstanceType<typeof GuildMusic>;

function track(title: string, extra: Partial<KnoxTrack> = {}): KnoxTrack {
  return { title, artist: "", url: `https://www.youtube.com/watch?v=${title}`, duration: 200, platform: "youtube", ...extra };
}

function makeSession() {
  const client = { music: { drop: vi.fn() }, guildConfig: { peek: () => null } } as unknown as KnoxClient;
  const guild = {
    id: "g1",
    members: { me: null },
    // a play that got as far as voice would land here; these tests check it never does
    voiceAdapterCreator: () => {
      throw new Error("no voice in tests");
    },
  } as unknown as Guild;
  const room = { id: "room" } as unknown as VoiceBasedChannel;
  const session = new GuildMusic(client, guild, room, { textChannelId: "text" });
  session.autoplay = true;
  session.history.push(track("seed"));
  return session;
}

/** the autoplay search in flight, and a way to finish it */
function slowRadio() {
  let finish: (tracks: KnoxTrack[]) => void = () => undefined;
  yt.searchByName.mockReturnValueOnce(new Promise<KnoxTrack[]>((resolve) => (finish = resolve)));
  return (tracks: KnoxTrack[]) => finish(tracks);
}

const playNext = (session: Session) => (session as unknown as { playNext(): Promise<void> }).playNext();

describe("autoplay search racing a stop, a leave or a new play", () => {
  let session: Session;

  beforeEach(() => {
    vi.clearAllMocks();
    yt.downloadTrackAudio.mockRejectedValue(new Error("no downloads in tests"));
    yt.soundcloudSearch.mockResolvedValue([]);
    yt.youtubeSearch.mockRejectedValue(new Error("no search in tests"));
    session = makeSession();
  });

  afterEach(() => {
    session.destroy();
    setAlwaysVoice("g1", null);
  });

  it("a stop in the 24/7 room is not followed by the radio song", async () => {
    setAlwaysVoice("g1", "room");
    const finish = slowRadio();
    const next = playNext(session);
    await session.stop();
    finish([track("radio")]);
    await next;
    expect(session.current).toBeNull();
    expect(session.queue).toEqual([]);
    expect(yt.downloadTrackAudio).not.toHaveBeenCalled();
  });

  it("a session that was left does not rejoin voice to play the radio song", async () => {
    const finish = slowRadio();
    const next = playNext(session);
    session.destroy();
    finish([track("radio")]);
    await next;
    expect(session.current).toBeNull();
    expect(session.queue).toEqual([]);
    expect(yt.downloadTrackAudio).not.toHaveBeenCalled();
  });

  it("a play that starts during the search wins; the radio song does not replace it", async () => {
    // a Spotify song needs a YouTube lookup first, which fails here before any voice or download
    session.history.push(track("spotify", { platform: "spotify", url: "https://open.spotify.com/track/x" }));
    const finish = slowRadio();
    const next = playNext(session);
    // stands in for a /play: any new play bumps the run
    await session.previous();
    expect(yt.youtubeSearch).toHaveBeenCalledTimes(1);
    finish([track("radio")]);
    await next;
    expect(session.queue).toEqual([]);
    expect(yt.downloadTrackAudio).not.toHaveBeenCalled();
  });
});

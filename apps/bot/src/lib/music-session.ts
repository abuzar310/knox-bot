import { createRequire } from "node:module";
import fs from "node:fs";
import { Readable, pipeline } from "node:stream";
import {
  AudioPlayerStatus,
  NoSubscriberBehavior,
  StreamType,
  VoiceConnectionDisconnectReason,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  demuxProbe,
  entersState,
  generateDependencyReport,
  joinVoiceChannel,
  type AudioPlayer,
  type AudioResource,
  type VoiceConnection,
} from "@discordjs/voice";
import { ChannelType, Status, type Guild, type VoiceBasedChannel } from "discord.js";
import type { KnoxClient } from "../client.js";
import { logger } from "../logger.js";

/** longest queue a server may build */
const MAX_QUEUE = 250;
import {
  cachePathFor,
  deleteCachedFile,
  downloadTrackAudio,
  isSoundCloudURL,
  isYouTubeURL,
  soundcloudSearch,
  youtubeSearch,
  youtubeStreamUrl,
  searchByName,
  isJunkTrack,
  sweepAudioCache,
  type KnoxTrack,
} from "./youtube.js";
import { isSafePublicUrl } from "./safe-url.js";
import { refreshYtDlp } from "./yt-stream.js";
import { moveQueueItem, stripQueueDupes, fairInsert, isFillerTrack } from "./queue-ops.js";
import { listeners } from "./voice-gate.js";
import {
  alwaysVoiceChannel,
  alwaysVoiceGuilds,
  alwaysVoiceHeld,
  holdAlwaysVoice,
  isAlwaysVoice,
  refreshAlwaysVoice,
  releaseAlwaysVoice,
} from "./always-voice.js";

const require = createRequire(import.meta.url);
const ffmpegPath = require("ffmpeg-static") as string | null;
const prism = require("prism-media") as {
  FFmpeg: new (opts: { command?: string; args: string[] }) => Readable & NodeJS.WritableStream;
  opus: {
    WebmDemuxer: new () => Readable;
    OggDemuxer: new () => Readable & NodeJS.WritableStream;
  };
};

/** webm/ogg Opus can be sent as-is. Anything else, or a filter/seek/volume change, is encoded once to 64 kbps Opus. */
export function opusPassthrough(file: string, opts: { filter: string | null; volume: number; seekMs: number }) {
  if (opts.filter || opts.volume !== 100 || opts.seekMs > 0) return null;
  const ext = file.slice(file.lastIndexOf(".")).toLowerCase();
  if (ext === ".webm" || ext === ".weba") return "webm" as const;
  if (ext === ".ogg" || ext === ".opus") return "ogg" as const;
  return null;
}

/** demux flags that flush the first audio frames instead of waiting on a large probe */
export function lowDelayInputArgs(seekMs = 0): string[] {
  const seek = seekMs > 0 ? ["-ss", (seekMs / 1000).toFixed(3)] : [];
  return ["-fflags", "+nobuffer+flush_packets", "-flags", "low_delay", "-probesize", "32768", "-analyzeduration", "0", ...seek];
}

export function playErrorMessage(error: unknown) {
  const err = error as { message?: string; stderr?: string };
  const raw = `${err?.message ?? ""} ${err?.stderr ?? ""}`;
  if (/Sign in to confirm you're not a bot|403|Forbidden/i.test(raw)) {
    return "YouTube blocked the audio. Try again in a few seconds, or paste a YouTube / SoundCloud link.";
  }
  if (/timeout|ETIMEDOUT|killed/i.test(raw)) {
    return "Download timed out. Try once more.";
  }
  if (/format is not available/i.test(raw)) {
    return "YouTube had no audio for that link. Try the name again.";
  }
  if (/queue is full/i.test(raw)) {
    return `The queue is full (${MAX_QUEUE} songs). Skip or clear some first.`;
  }
  return "Could not play that. Try a YouTube link or another name.";
}

export type MusicLoop = "off" | "track" | "queue";

/** named ffmpeg audio-filter chains for /filter */
export const AUDIO_FILTERS: Record<string, string | null> = {
  off: null,
  bassboost: "bass=g=12",
  nightcore: "asetrate=48000*1.25,aresample=48000",
  slowed: "asetrate=48000*0.85,aresample=48000",
  vaporwave: "asetrate=44100*0.8,aresample=44100",
  daycore: "asetrate=44100*0.72,aresample=44100",
  "8d": "apulsator=hz=0.09",
  karaoke: "pan=stereo|c0=0.5*c0+-0.5*c1|c1=0.5*c1+-0.5*c0",
};

/** clicking the effect that is already on turns the sound back to normal */
export function toggleFilter(current: string, picked: string) {
  return current === picked ? "off" : picked;
}

/** how fast a filter chain plays the song (nightcore 1.25×, slowed 0.85×…); ffmpeg decodes Opus at 48 kHz */
export function filterSpeed(filter: string | null) {
  const rate = filter?.match(/asetrate=(\d+)\*([\d.]+)/);
  if (!rate) return 1;
  const speed = (Number(rate[1]) * Number(rate[2])) / 48_000;
  return Number.isFinite(speed) && speed > 0 ? speed : 1;
}

export type MusicQueueMeta = {
  textChannelId: string;
  color?: string;
  panelMessageId?: string;
};

export class GuildMusic {
  queue: KnoxTrack[] = [];
  current: KnoxTrack | null = null;
  history: KnoxTrack[] = [];
  volume = 100;
  loop: MusicLoop = "off";
  /** the active ffmpeg audio-filter chain (bassboost, nightcore, …), applied to every resource */
  filter: string | null = null;
  filterName = "off";
  meta: MusicQueueMeta;
  onChange?: () => Promise<void> | void;

  private connection: VoiceConnection | null = null;
  private readonly player: AudioPlayer;
  private resource: AudioResource | null = null;
  private startedAt: number | null = null;
  private pausedMs = 0;
  private pauseStarted: number | null = null;
  private transitioning = false;
  /** an end that arrived while the next resource was still being attached */
  private pendingEnd: string | null = null;
  private instantFails = 0;
  private stopRequested = false;
  private skipRequested = false;
  private leaveTimer: ReturnType<typeof setTimeout> | null = null;
  private emptyTimer: ReturnType<typeof setTimeout> | null = null;
  private destroyed = false;
  private lastError: unknown = null;
  private startOffsetMs = 0;
  private currentFile: string | null = null;
  autoplay = false;
  private reconnecting = false;
  private ignoreDisconnect = false;
  private autoReconnectAt: number[] = [];
  /** bumped by every new play, stop and destroy, so an older play still downloading knows it was replaced */
  private playRun = 0;
  /** how fast the playing resource runs against the clock (tempo filters), for the position */
  private speed = 1;
  /** a voice disconnect is being looked at; the silence watchdog must not rejoin under it (that undid a kick) */
  private checkingDisconnect = false;

  constructor(
    readonly client: KnoxClient,
    readonly guild: Guild,
    public voiceChannel: VoiceBasedChannel,
    meta: MusicQueueMeta,
  ) {
    this.meta = meta;
    this.player = createAudioPlayer({
      behaviors: {
        noSubscriber: NoSubscriberBehavior.Play,
        // a short stall used to stop the song after 100ms and leave the panel looking stuck
        maxMissedFrames: 150,
      },
    });
    this.player.on(AudioPlayerStatus.Playing, () => {
      if (!this.startedAt) this.startedAt = Date.now();
      this.instantFails = 0;
    });
    this.player.on(AudioPlayerStatus.Idle, () => {
      void this.handleTrackEnd("idle");
    });
    this.player.on("error", (error) => {
      logger.warn({ err: error }, "music player error");
      void this.handleTrackEnd("error");
    });
    this.player.on(AudioPlayerStatus.AutoPaused, () => {
      setTimeout(() => {
        if (this.destroyed || this.reconnecting || this.checkingDisconnect || !this.current) return;
        if (this.player.state.status !== AudioPlayerStatus.AutoPaused) return;
        logger.warn({ guildId: this.guild.id }, "voice went silent, reconnecting");
        void this.reconnectVoice();
      }, 2_000);
    });
  }

  get paused() {
    return this.player.state.status === AudioPlayerStatus.Paused || this.player.state.status === AudioPlayerStatus.AutoPaused;
  }

  playbackMs() {
    if (!this.startedAt) return this.startOffsetMs;
    const extra = this.pauseStarted ? Date.now() - this.pauseStarted : 0;
    // a tempo filter (nightcore, slowed…) moves through the song faster or slower than the clock
    return this.startOffsetMs + (Date.now() - this.startedAt - this.pausedMs - extra) * this.speed;
  }

  /** a request trimmed to the room left in the queue; a full queue refuses it */
  private fit(tracks: KnoxTrack[]) {
    const room = MAX_QUEUE - this.queue.length;
    if (room <= 0) throw new Error(`The queue is full (${MAX_QUEUE} tracks). Skip or clear some first.`);
    return tracks.length > room ? tracks.slice(0, room) : tracks;
  }

  async addAndPlay(tracks: KnoxTrack[]) {
    if (!tracks.length) throw new Error("No tracks found");
    if (!isFillerTrack(tracks[0])) releaseAlwaysVoice(this.guild.id);
    this.cancelLeave();
    if (this.current && isFillerTrack(this.current) && !isFillerTrack(tracks[0])) {
      this.queue = this.queue.filter((track) => !isFillerTrack(track));
      tracks = this.fit(tracks);
      await this.playSkip(tracks);
      return { alreadyPlaying: false, preview: tracks[0], added: tracks.length };
    }
    // the player is idle while the first song downloads; that song is still "playing", or a second request would
    // start a second download and the two songs would cut each other off
    if (this.current && !this.transitioning && this.player.state.status === AudioPlayerStatus.Idle) this.current = null;
    tracks = this.fit(tracks);
    const alreadyPlaying = Boolean(this.current);
    if (alreadyPlaying) fairInsert(this.queue, tracks);
    else this.queue.push(...tracks);
    if (!alreadyPlaying) {
      await this.playNext();
      if (!this.current) throw this.lastError instanceof Error ? this.lastError : new Error("Could not play that track");
    } else {
      await this.emitChange();
    }
    // `added`: how many songs went in after the queue limit trimmed the request
    return { alreadyPlaying, preview: tracks[0], added: tracks.length };
  }

  async addNext(tracks: KnoxTrack[]) {
    if (!this.current) return this.addAndPlay(tracks);
    if (!tracks.length) throw new Error("No tracks found");
    tracks = this.fit(tracks);
    this.queue.unshift(...tracks);
    await this.emitChange();
    return { alreadyPlaying: true as const, preview: tracks[0] };
  }

  async enqueue(tracks: KnoxTrack[]) {
    if (!tracks.length) throw new Error("No tracks found");
    // a queue has a ceiling: a 2,000-track playlist must not eat the memory of a small host
    tracks = this.fit(tracks);
    if (!isFillerTrack(tracks[0])) releaseAlwaysVoice(this.guild.id);
    this.cancelLeave();
    if (!this.current) {
      this.queue.push(...tracks);
      await this.playNext();
      if (!this.current) throw this.lastError instanceof Error ? this.lastError : new Error("Could not play that track");
      return { alreadyPlaying: false, preview: tracks[0] };
    }
    this.queue.push(...tracks);
    await this.emitChange();
    return { alreadyPlaying: true, preview: tracks[0] };
  }

  removeAt(position: number) {
    const index = position - 1;
    if (index < 0 || index >= this.queue.length) return null;
    return this.queue.splice(index, 1)[0] ?? null;
  }

  move(from: number, to: number) {
    return moveQueueItem(this.queue, from, to);
  }

  removeDupes() {
    return stripQueueDupes(this.queue, this.current);
  }

  async playSkip(tracks: KnoxTrack[]) {
    if (!this.current) return this.addAndPlay(tracks);
    if (!tracks.length) throw new Error("No tracks found");
    this.cancelLeave();
    this.queue = this.queue.filter((track) => !isFillerTrack(track));
    tracks = this.fit(tracks);
    this.queue.unshift(...tracks);
    this.skipRequested = true;
    this.player.stop(true);
    return { alreadyPlaying: true as const, preview: tracks[0] };
  }

  async join() {
    this.cancelLeave();
    try {
      // connected somewhere else is not "joined": move to the channel that was asked for
      const conn = this.connection;
      if (conn?.state.status === VoiceConnectionStatus.Ready && conn.joinConfig.channelId === this.voiceChannel.id) return true;
      if (this.current) return this.reconnectVoice(true);
      await this.connect(true);
      return true;
    } catch (error) {
      logger.warn({ err: error, guildId: this.guild.id }, "join failed");
      return false;
    }
  }

  async reconnectVoice(force = false) {
    if (this.destroyed || this.reconnecting) return false;
    if (!force && !this.allowAutoReconnect()) {
      logger.warn({ guildId: this.guild.id }, "voice reconnect skipped (too many tries)");
      return false;
    }
    this.reconnecting = true;
    const offsetMs = this.playbackMs();
    try {
      this.dropConnection();
      await this.connect();
      if (this.current && this.currentFile) {
        const ok = await this.seekTo(offsetMs / 1000);
        if (!ok && this.player.state.status === AudioPlayerStatus.AutoPaused) this.player.unpause();
      } else if (this.player.state.status === AudioPlayerStatus.AutoPaused) {
        this.player.unpause();
      }
      logger.info({ guildId: this.guild.id, offsetMs }, "voice reconnected");
      await this.emitChange();
      return true;
    } catch (error) {
      logger.warn({ err: error, guildId: this.guild.id }, "voice reconnect failed");
      return false;
    } finally {
      this.reconnecting = false;
    }
  }

  async notThis() {
    const track = this.current;
    if (!track) return false;
    const query = track.query || `${track.title} ${track.artist}`.trim();
    const exclude = [track.url, track.youtubeUrl].filter((url): url is string => Boolean(url));
    const found = await searchByName(query, exclude);
    const next = found[0];
    if (!next) return false;
    this.queue.unshift({ ...next, requestedBy: track.requestedBy });
    this.skipRequested = true;
    this.player.stop(true);
    return true;
  }

  async skipTo(position: number) {
    const index = position - 1;
    if (index < 0 || index >= this.queue.length) return false;
    const target = this.queue.splice(index, 1)[0];
    if (!target) return false;
    // the skip below files the current song in history; pushing it here too listed it twice
    this.queue.unshift(target);
    this.skipRequested = true;
    this.player.stop(true);
    return true;
  }

  clearQueue() {
    this.queue = [];
  }

  async seekTo(seconds: number) {
    if (!this.current || !this.currentFile) return false;
    const duration = this.current.duration || 0;
    const clamped = Math.max(0, duration ? Math.min(seconds, Math.max(0, duration - 1)) : seconds);
    const run = this.playRun;
    const file = this.currentFile;
    let resource: AudioResource;
    try {
      resource = await this.resourceFromFile(file, clamped * 1000);
    } catch (error) {
      // nothing was swapped yet, so the song keeps playing where it was
      logger.warn({ err: error, guildId: this.guild.id }, "seek failed");
      return false;
    }
    // a stop or another song came in while the file was opening
    if (run !== this.playRun || this.destroyed || this.currentFile !== file) {
      resource.playStream.destroy();
      return false;
    }
    this.startOffsetMs = clamped * 1000;
    this.pausedMs = 0;
    this.pauseStarted = null;
    this.startedAt = null;
    this.transitioning = true;
    this.resource = resource;
    this.speed = filterSpeed(this.filter);
    try {
      resource.volume?.setVolume(this.volume / 100);
      this.player.play(resource);
      await entersState(this.player, AudioPlayerStatus.Playing, 15_000);
    } catch (error) {
      logger.warn({ err: error, guildId: this.guild.id }, "seek failed");
      if (run !== this.playRun || this.destroyed) return false;
      // the restarted audio never began. Left "transitioning", the player ignored every later skip, so move on.
      this.transitioning = false;
      this.pendingEnd = null;
      this.skipRequested = true;
      if (this.player.state.status === AudioPlayerStatus.Idle) await this.handleTrackEnd("skip");
      else this.player.stop(true);
      return false;
    }
    if (run !== this.playRun) return false;
    this.startedAt = Date.now();
    this.transitioning = false;
    this.pendingEnd = null;
    await this.emitChange();
    return true;
  }

  async seekBy(deltaSeconds: number) {
    const next = this.playbackMs() / 1000 + deltaSeconds;
    return this.seekTo(next);
  }

  /** switches the audio filter; "now" when the playing track restarted with it, "next" when it waits for the next track */
  async setFilter(name: string): Promise<"now" | "next" | "unknown"> {
    if (!(name in AUDIO_FILTERS)) return "unknown";
    this.filter = AUDIO_FILTERS[name] ?? null;
    this.filterName = name;
    if (this.current && this.currentFile) {
      await this.seekTo(this.playbackMs() / 1000).catch(() => undefined);
      return "now";
    }
    return "next";
  }

  setLoop(mode: MusicLoop) {
    this.loop = mode;
    return this.loop;
  }

  async skip() {
    if (!this.current) return false;
    this.skipRequested = true;
    this.player.stop(true);
    return true;
  }

  async previous() {
    const prev = this.history.pop();
    if (!prev) return false;
    this.transitioning = true;
    if (this.current) this.queue.unshift(this.current);
    this.current = prev;
    await this.playCurrent();
    return true;
  }

  pauseToggle() {
    if (this.paused) {
      this.player.unpause();
      if (this.pauseStarted) {
        this.pausedMs += Date.now() - this.pauseStarted;
        this.pauseStarted = null;
      }
      return "resumed";
    }
    const ok = this.player.pause();
    if (ok) this.pauseStarted = Date.now();
    return ok ? "paused" : "paused";
  }

  shuffle() {
    for (let i = this.queue.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [this.queue[i], this.queue[j]] = [this.queue[j], this.queue[i]];
    }
  }

  cycleLoop() {
    this.loop = this.loop === "off" ? "track" : this.loop === "track" ? "queue" : "off";
    return this.loop;
  }

  setVolume(value: number) {
    this.volume = Math.max(0, Math.min(100, Math.round(value)));
    if (this.resource?.volume) {
      this.resource.volume.setVolume(this.volume / 100);
      return;
    }
    // Opus packets have no volume knob, so a change restarts the file at the same moment.
    if (this.currentFile && this.current) void this.seekTo(this.playbackMs() / 1000).catch(() => undefined);
  }

  async stop() {
    const stay = isAlwaysVoice(this.guild.id, this.voiceChannel.id);
    // a song still downloading must not start after the stop (in the 24/7 room it used to)
    this.cancelPlay();
    this.stopRequested = true;
    this.queue = [];
    this.player.stop(true);
    if (stay) {
      this.stopRequested = false;
      if (this.current) this.dropFiles(this.current);
      this.current = null;
      await this.emitChange();
      return;
    }
    holdAlwaysVoice(this.guild.id);
    this.ignoreDisconnect = true;
    this.destroy();
  }

  destroy() {
    if (this.destroyed) return;
    this.ignoreDisconnect = true;
    this.destroyed = true;
    this.cancelLeave();
    this.cancelPlay();
    this.stopRequested = true;
    this.queue = [];
    const last = this.current;
    this.current = null;
    try {
      this.player.stop(true);
    } catch {
      /* ignore */
    }
    try {
      this.connection?.destroy();
    } catch {
      /* ignore */
    }
    this.connection = null;
    if (last) this.dropFiles(last);
    this.client.music?.drop(this.guild.id);
    void this.emitChange();
  }

  onVoiceState() {
    const mine = this.guild.members.me?.voice.channel;
    if (mine) this.voiceChannel = mine;
    const channel = mine ?? this.voiceChannel;
    const humans = channel.members.filter((member) => !member.user.bot).size;
    if (humans === 0) {
      if (isAlwaysVoice(this.guild.id, channel.id)) return;
      if (this.emptyTimer) return;
      const seconds = this.client.guildConfig.peek(this.guild.id)?.settings.features.musicLeaveSeconds ?? 60;
      if (seconds <= 0) return;
      this.emptyTimer = setTimeout(() => this.destroy(), seconds * 1000);
      return;
    }
    if (this.emptyTimer) {
      clearTimeout(this.emptyTimer);
      this.emptyTimer = null;
    }
  }

  private async playNext() {
    if (!this.queue.length && this.autoplay) {
      // the radio search takes seconds; a stop, a leave or a new /play in that gap wins over the radio song
      const run = this.playRun;
      await this.enqueueRadio(run);
      if (run !== this.playRun || this.destroyed) return;
    }
    const next = this.queue.shift();
    if (!next) {
      await this.idleOut();
      return;
    }
    this.current = next;
    await this.playCurrent();
  }

  /** nothing left to play: free the player, leave in a minute unless this is the 24/7 room, grey out the panel */
  private async idleOut() {
    this.current = null;
    this.transitioning = false;
    if (!isAlwaysVoice(this.guild.id, this.voiceChannel.id)) this.scheduleLeave();
    await this.emitChange();
  }

  /** a play that is still downloading or opening gives up at its next step */
  private cancelPlay() {
    this.playRun += 1;
    this.transitioning = false;
    this.pendingEnd = null;
  }

  /** deletes a song's cached audio under every link it was fetched by (a SoundCloud stand-in too), unless it is next */
  private dropFiles(track: KnoxTrack) {
    const next = this.queue[0];
    const nextUrls = new Set([next?.youtubeUrl, next?.url]);
    for (const url of new Set([track.youtubeUrl, track.url])) {
      if (url && !nextUrls.has(url)) deleteCachedFile(url);
    }
  }

  /** cache files this session may still play, which the periodic sweep must leave alone */
  cachedFiles() {
    const files = this.currentFile ? [this.currentFile] : [];
    for (const track of [this.current, ...this.queue]) {
      if (track?.youtubeUrl) files.push(cachePathFor(track.youtubeUrl));
      if (track?.url) files.push(cachePathFor(track.url));
    }
    return files;
  }

  /** `run`: the play this search is for; a stop or another play since then leaves the queue alone */
  private async enqueueRadio(run = this.playRun) {
    const seed = this.current || this.history.at(-1);
    if (!seed) return;
    const exclude = [seed.url, seed.youtubeUrl, ...this.history.map((track) => track.url)].filter(
      (url): url is string => Boolean(url),
    );
    try {
      const found = await searchByName(seed.query || seed.title, exclude);
      if (found[0] && run === this.playRun && !this.destroyed) this.queue.push({ ...found[0], requestedBy: "autoplay" });
    } catch (error) {
      logger.warn({ err: error }, "autoplay search failed");
    }
  }

  private async playCurrent() {
    // a session that was left (or switched off) is out of the manager; playing would rejoin voice with no way to stop it
    if (this.destroyed) return;
    const track = this.current;
    if (!track) return;
    // two plays at once cut each other off; the newest one wins and an older one stops at its next step
    const run = ++this.playRun;
    this.stopRequested = false;
    this.skipRequested = false;
    this.transitioning = true;
    this.startedAt = null;
    this.startOffsetMs = 0;
    this.pausedMs = 0;
    this.pauseStarted = null;
    this.currentFile = null;
    try {
      const playUrl = await this.resolvePlayUrl(track);
      if (run !== this.playRun) return;
      if (this.skipRequested || this.stopRequested) {
        this.transitioning = false;
        this.skipRequested = false;
        if (this.stopRequested) return;
        this.current = null;
        await this.playNext();
        return;
      }

      const connecting = this.connect();
      const backup = isYouTubeURL(playUrl)
        ? soundcloudSearch(`${track.title} ${track.artist}`.trim() || track.title, 5).catch(() => [] as KnoxTrack[])
        : Promise.resolve([] as KnoxTrack[]);
      let file: string | null = null;
      try {
        file = await downloadTrackAudio(playUrl, isYouTubeURL(playUrl));
        logger.info({ title: track.title, bytes: fs.statSync(file).size }, "audio cached");
      } catch (error) {
        this.lastError = error;
        logger.warn({ err: error, url: playUrl }, "yt-dlp download failed, trying SoundCloud");
        if (run === this.playRun && !isSoundCloudURL(playUrl)) {
          try {
            const alt = await backup;
            const pick = alt.find(
              (t) => !isJunkTrack(t, track.query || track.title) && !/slowed|reverb|sped up|nightcore|8d/i.test(t.title),
            );
            if (pick?.url) {
              file = await downloadTrackAudio(pick.url, false);
              track.platform = "soundcloud";
              track.url = pick.url;
              logger.info({ title: track.title, bytes: fs.statSync(file).size }, "audio cached from SoundCloud");
            }
          } catch (scError) {
            this.lastError = scError;
            logger.warn({ err: scError }, "SoundCloud fallback failed");
          }
        }
      }
      if (run !== this.playRun) {
        void connecting.catch(() => undefined);
        return;
      }
      if (this.skipRequested || this.stopRequested) {
        void connecting.catch(() => undefined);
        this.transitioning = false;
        this.skipRequested = false;
        if (this.stopRequested) return;
        this.dropFiles(track);
        this.current = null;
        await this.playNext();
        return;
      }

      await connecting;
      if (run !== this.playRun) return;
      let resource: AudioResource;
      if (file) {
        this.currentFile = file;
        resource = await this.resourceFromFile(file);
      } else if (!isYouTubeURL(playUrl)) {
        resource = await this.resourceFromStream(playUrl);
      } else {
        throw this.lastError instanceof Error ? this.lastError : new Error("YouTube blocked this download (403)");
      }
      if (run !== this.playRun) {
        resource.playStream.destroy();
        return;
      }
      this.resource = resource;
      this.speed = filterSpeed(this.filter);
      resource.volume?.setVolume(this.volume / 100);
      this.player.play(resource);
      await entersState(this.player, AudioPlayerStatus.Playing, 20_000);
      if (run !== this.playRun) return;
      this.transitioning = false;
      const endedEarly = this.pendingEnd;
      this.pendingEnd = null;
      logger.info({ title: track.title }, "now playing");
      this.prefetchNext();
      void this.emitChange();
      if (endedEarly || this.player.state.status === AudioPlayerStatus.Idle) {
        await this.handleTrackEnd(endedEarly ?? "idle");
      }
    } catch (error) {
      if (run !== this.playRun) return;
      this.transitioning = false;
      this.pendingEnd = null;
      this.lastError = error;
      logger.warn({ err: error, title: track.title }, "track play failed");
      // a broken download must not be reused on the next try
      this.dropFiles(track);
      this.current = null;
      // with nothing queued, leave later and clear the panel instead of sitting in voice showing the dead song
      if (this.queue.length) await this.playNext();
      else await this.idleOut();
    }
  }

  /** the next song downloads while this one plays, so the gap between tracks is just the file open */
  private prefetchNext() {
    const next = this.queue[0];
    const url = next?.youtubeUrl || (next && (isYouTubeURL(next.url) || isSoundCloudURL(next.url)) ? next.url : null);
    if (!url) return;
    void downloadTrackAudio(url, isYouTubeURL(url)).catch((error: unknown) => {
      logger.warn({ err: error }, "prefetch failed");
    });
  }

  private async resolvePlayUrl(track: KnoxTrack) {
    if (track.youtubeUrl) return track.youtubeUrl;
    if (track.platform === "youtube" || isYouTubeURL(track.url) || isSoundCloudURL(track.url) || track.platform === "direct") {
      return track.url;
    }
    const results = await youtubeSearch(`${track.title} ${track.artist}`, 1);
    const url = results[0]?.url;
    if (!url) throw new Error("Could not find YouTube equivalent");
    track.youtubeUrl = url;
    return url;
  }

  private async resourceFromFile(file: string, seekMs = 0) {
    if (!fs.existsSync(file) || fs.statSync(file).size < 1000) {
      throw new Error("Cached audio file is missing");
    }
    if (opusPassthrough(file, { filter: this.filter, volume: this.volume, seekMs })) {
      const { stream, type } = await demuxProbe(fs.createReadStream(file));
      if (type === StreamType.OggOpus || type === StreamType.WebmOpus) {
        return createAudioResource(stream, {
          inputType: type,
          inlineVolume: false,
          metadata: this.current,
        });
      }
      stream.destroy();
    }
    const ffmpeg = new prism.FFmpeg({
      command: ffmpegPath ?? undefined,
      args: this.opusEncodeArgs(["-i", file], seekMs),
    });
    return this.opusResource(ffmpeg);
  }

  private async resourceFromStream(url: string) {
    const info = await youtubeStreamUrl(url);
    if (!(await isSafePublicUrl(info.url))) throw new Error("The stream link is not on the public internet");
    const response = await fetch(info.url, {
      headers: {
        "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        ...info.headers,
      },
    });
    if (!response.ok || !response.body) throw new Error(`Failed to fetch stream: ${response.status}`);
    const audioStream =
      typeof Readable.fromWeb === "function" ? Readable.fromWeb(response.body as never) : (response.body as unknown as Readable);
    const ffmpeg = new prism.FFmpeg({
      command: ffmpegPath ?? undefined,
      args: this.opusEncodeArgs(["-i", "pipe:0"]),
    });
    return this.opusResource(audioStream, ffmpeg);
  }

  /** One 64 kbps Opus encode. Discord voice cannot carry the raw PCM the old path produced. */
  private opusEncodeArgs(input: string[], seekMs = 0) {
    const filters = [this.filter, this.volume !== 100 ? `volume=${(this.volume / 100).toFixed(2)}` : null].filter(
      (item): item is string => Boolean(item),
    );
    return [
      ...lowDelayInputArgs(seekMs),
      ...input,
      "-vn",
      "-loglevel", "0",
      ...(filters.length ? ["-af", filters.join(",")] : []),
      "-c:a", "libopus",
      "-b:a", "64k",
      "-vbr", "on",
      "-frame_duration", "20",
      "-f", "ogg",
    ];
  }

  private opusResource(...stages: Array<NodeJS.ReadableStream | NodeJS.ReadWriteStream>) {
    const demuxer = new prism.opus.OggDemuxer();
    // pipeline hands an error from any stage on and closes the rest: a dropped download or a dead ffmpeg ends the
    // song instead of throwing an unhandled stream error (which exits the bot), and a skipped song's ffmpeg is stopped
    pipeline([...stages, demuxer], (error) => {
      if (error && error.code !== "ERR_STREAM_PREMATURE_CLOSE") logger.warn({ err: error }, "audio stream failed");
    });
    return createAudioResource(demuxer, {
      inputType: StreamType.Opus,
      inlineVolume: false,
      metadata: this.current,
    });
  }

  private async handleTrackEnd(reason: string) {
    if (this.destroyed) return;
    if (this.transitioning) {
      this.pendingEnd = reason;
      return;
    }
    if (this.stopRequested) {
      this.stopRequested = false;
      if (this.current) this.dropFiles(this.current);
      this.current = null;
      this.queue = [];
      if (isAlwaysVoice(this.guild.id, this.voiceChannel.id)) {
        await this.emitChange();
        return;
      }
      this.destroy();
      return;
    }
    if (this.player.state.status !== AudioPlayerStatus.Idle && reason === "idle") return;
    const finished = this.current;
    if (!finished) return;
    if (!this.startedAt && reason !== "skip" && !this.skipRequested) {
      this.instantFails += 1;
      logger.warn({ title: finished.title, reason, instantFails: this.instantFails }, "track ended before playback started");
      this.dropFiles(finished);
      this.current = null;
      if (this.instantFails >= 3) {
        await this.idleOut();
        return;
      }
      await this.playNext();
      return;
    }
    this.transitioning = true;
    if (this.skipRequested) {
      this.skipRequested = false;
      this.history.push(finished);
      if (this.history.length > 20) this.history.shift();
      // skipped songs used to keep their download forever
      this.dropFiles(finished);
      this.current = null;
      await this.playNext();
      return;
    }
    if (this.loop === "track") {
      await this.playCurrent();
      return;
    }
    this.history.push(finished);
    if (this.history.length > 20) this.history.shift();
    this.dropFiles(finished);
    if (this.loop === "queue") this.queue.push(finished);
    this.current = null;
    await this.playNext();
  }

  // ponytail: 3 auto-reconnects / 30s; raise if Discord voice flaps more than that
  private allowAutoReconnect() {
    const now = Date.now();
    this.autoReconnectAt = this.autoReconnectAt.filter((t) => now - t < 30_000);
    if (this.autoReconnectAt.length >= 3) return false;
    this.autoReconnectAt.push(now);
    return true;
  }

  private dropConnection() {
    this.ignoreDisconnect = true;
    const conn = this.connection;
    this.connection = null;
    try {
      conn?.destroy();
    } catch {
      /* ignore */
    }
  }

  private watchConnection(conn: VoiceConnection) {
    conn.on("stateChange", (_old, next) => {
      if (this.ignoreDisconnect || this.destroyed || this.stopRequested || this.reconnecting) return;
      if (next.status !== VoiceConnectionStatus.Disconnected) return;
      // 4014: the voice server closed on us, which is what a moderator's "Disconnect" (or a deleted channel) looks like
      const closed4014 = next.reason === VoiceConnectionDisconnectReason.WebSocketClose && next.closeCode === 4014;
      void this.recoverDisconnect(conn, closed4014);
    });
    conn.on("error", (error) => {
      logger.warn({ err: error, guildId: this.guild.id }, "voice connection error");
      if (this.ignoreDisconnect || this.destroyed || this.reconnecting || this.checkingDisconnect) return;
      void this.reconnectVoice();
    });
  }

  private async recoverDisconnect(conn: VoiceConnection, closed4014 = false) {
    this.checkingDisconnect = true;
    try {
      const recovering = [
        entersState(conn, VoiceConnectionStatus.Signalling, 5_000),
        entersState(conn, VoiceConnectionStatus.Connecting, 5_000),
      ];
      // the one that loses the race rejects later; without a handler that is an "unhandled rejection" in the log
      for (const wait of recovering) wait.catch(() => undefined);
      await Promise.race(recovering);
    } catch {
      // not a move to another channel, the gateway is fine, and Discord says ZARU is in no voice channel: someone
      // disconnected it on purpose. That is final; rejoining would undo a moderator (and the 24/7 room waits for a play).
      if (closed4014 && this.client.ws.status === Status.Ready && !this.guild.members.me?.voice.channelId) {
        logger.info({ guildId: this.guild.id }, "disconnected from voice by someone in the server; not rejoining");
        holdAlwaysVoice(this.guild.id);
        this.destroy();
        return;
      }
      this.checkingDisconnect = false;
      await this.reconnectVoice();
    } finally {
      this.checkingDisconnect = false;
    }
  }

  /** `move`: a connection in another channel does not count, so the bot moves to this.voiceChannel */
  private async connect(move = false) {
    const conn = this.connection;
    if (conn?.state.status === VoiceConnectionStatus.Ready && (!move || conn.joinConfig.channelId === this.voiceChannel.id)) {
      conn.subscribe(this.player);
      return;
    }
    if (this.connection) this.dropConnection();
    this.ignoreDisconnect = false;
    this.connection = joinVoiceChannel({
      channelId: this.voiceChannel.id,
      guildId: this.guild.id,
      adapterCreator: this.guild.voiceAdapterCreator,
      selfDeaf: true,
    });
    this.watchConnection(this.connection);
    this.connection.subscribe(this.player);
    await entersState(this.connection, VoiceConnectionStatus.Ready, 30_000);
    // the channel's voice region is the server's choice; ZARU used to quietly set every channel it joined to "india"
    const ping = this.connection.ping;
    logger.info({ guildId: this.guild.id, channelId: this.voiceChannel.id, udpMs: ping.udp, wsMs: ping.ws }, "voice connected");
  }

  voicePing(): { udp?: number; ws?: number } {
    const ping = this.connection?.ping;
    return { udp: ping?.udp, ws: ping?.ws };
  }

  /** Discord can still show the bot in the channel after a restart, with no audio socket in this process */
  hasVoiceLink() {
    return this.connection?.state.status === VoiceConnectionStatus.Ready;
  }

  private scheduleLeave() {
    this.cancelLeave();
    this.leaveTimer = setTimeout(() => this.destroy(), 60_000);
  }

  private cancelLeave() {
    if (this.leaveTimer) clearTimeout(this.leaveTimer);
    this.leaveTimer = null;
    if (this.emptyTimer) clearTimeout(this.emptyTimer);
    this.emptyTimer = null;
  }

  private async emitChange() {
    try {
      await this.onChange?.();
    } catch {
      /* ignore */
    }
  }
}

export class MusicManager {
  private readonly sessions = new Map<string, GuildMusic>();

  constructor(private readonly client: KnoxClient) {
    this.client.on("voiceStateUpdate", (oldState, newState) => {
      const session = this.sessions.get(oldState.guild.id) ?? this.sessions.get(newState.guild.id);
      session?.onVoiceState();
    });
  }

  get(guildId: string) {
    return this.sessions.get(guildId) ?? null;
  }

  all() {
    return [...this.sessions.values()];
  }

  /** every cache file a session may still play */
  cachedFiles() {
    return this.all().flatMap((session) => session.cachedFiles());
  }

  /** sessions with a song on, so the panel progress can move without a button press */
  playing() {
    return [...this.sessions.values()].filter((session) => session.current && !session.paused);
  }

  voicePing(): { udp?: number; ws?: number } | null {
    for (const session of this.sessions.values()) {
      const ping = session.voicePing();
      if (ping.udp != null || ping.ws != null) return ping;
    }
    return null;
  }

  /** a new Discord login invalidates the voice session, so drop it and join again */
  rejoinAfterGateway() {
    return Promise.all([...this.sessions.values()].map((session) => session.reconnectVoice(true)));
  }

  getOrCreate(guild: Guild, voiceChannel: VoiceBasedChannel, meta: MusicQueueMeta) {
    const existing = this.sessions.get(guild.id);
    if (existing) {
      existing.voiceChannel = voiceChannel;
      existing.meta = { ...existing.meta, ...meta, panelMessageId: existing.meta.panelMessageId ?? meta.panelMessageId };
      return existing;
    }
    const session = new GuildMusic(this.client, guild, voiceChannel, meta);
    const volume = this.client.guildConfig.peek(guild.id)?.settings.features.musicVolume;
    if (typeof volume === "number") session.setVolume(volume);
    session.onChange = async () => {
      const panel = await import("./music-panel.js");
      if (!session.current) await panel.disableMusicPanel(session);
      else await panel.upsertMusicPanel(session);
    };
    this.sessions.set(guild.id, session);
    return session;
  }

  drop(guildId: string) {
    this.sessions.delete(guildId);
  }
}

let voiceReport: string | null = null;

/** loads the encryption backend and probes ffmpeg once; both are synchronous and slow on a cold antivirus, so index.ts calls this before logging in */
export function warmUpVoice() {
  if (voiceReport !== null) return voiceReport;
  if (ffmpegPath) process.env.FFMPEG_PATH = ffmpegPath;
  try {
    require("libsodium-wrappers");
  } catch {
    /* optional encryption backend */
  }
  voiceReport = generateDependencyReport();
  return voiceReport;
}

export async function attachPlayer(client: KnoxClient) {
  logger.info({ ffmpeg: ffmpegPath, voice: warmUpVoice() }, "music player ready (Beatra yt-dlp cache + ffmpeg)");
  client.music = new MusicManager(client);
  void refreshYtDlp();
  // skipped, prefetched and half-downloaded songs are not always deleted one by one (a file still open on Windows
  // can't be), so the cache is cleared at boot and old files that no session needs are swept every 20 minutes
  const swept = sweepAudioCache(0);
  if (swept) logger.info({ files: swept }, "audio cache cleared");
  setInterval(() => sweepAudioCache(60 * 60_000, client.music?.cachedFiles() ?? []), 20 * 60_000);
  // every minute: mirror each server's 24/7 setting and make sure the bot is sitting where it should
  const tick = () => void keepAlwaysVoice(client);
  tick();
  setInterval(tick, 60_000);
  // the now-playing card is posted once at the start, so the bar stays at 0:00 unless something else edits it
  setInterval(() => void refreshPlayingPanels(client), 8_000);
}

let panelTick: Promise<void> | null = null;

async function refreshPlayingPanels(client: KnoxClient) {
  if (panelTick || !client.music) return;
  const sessions = client.music.playing().filter((session) => session.meta.panelMessageId);
  if (!sessions.length) return;
  panelTick = (async () => {
    const panel = await import("./music-panel.js");
    for (const session of sessions) await panel.upsertMusicPanel(session);
  })().finally(() => {
    panelTick = null;
  });
}

let alwaysTick: Promise<void> | null = null;

export function keepAlwaysVoice(client: KnoxClient) {
  if (alwaysTick) return alwaysTick;
  alwaysTick = runAlwaysVoice(client).finally(() => {
    alwaysTick = null;
  });
  return alwaysTick;
}

async function runAlwaysVoice(client: KnoxClient) {
  if (!client.music) return;
  await refreshAlwaysVoice(client);
  // the Music switch turned off on the dashboard: /music is blocked then, so nobody could stop what is still playing
  for (const session of client.music.all()) {
    const cached = client.guildConfig.peek(session.guild.id);
    if (cached && !cached.degraded && cached.settings.moduleFlags.music === false) session.destroy();
  }
  for (const guildId of alwaysVoiceGuilds()) {
    if (alwaysVoiceHeld(guildId)) continue;
    const channelId = alwaysVoiceChannel(guildId);
    if (!channelId || !isAlwaysVoice(guildId, channelId)) continue;
    const guild = client.guilds.cache.get(guildId);
    const channel = guild?.channels.cache.get(channelId);
    if (!guild || !channel?.isVoiceBased()) continue;
    if (channel.type !== ChannelType.GuildVoice && channel.type !== ChannelType.GuildStageVoice) continue;
    const cached = client.guildConfig.peek(guildId);
    const textId = cached?.settings.features.musicChannelId || channelId;
    let session = client.music.get(guildId);
    // join() really moves the bot: music playing to people in another channel (a moderator dragged ZARU there, or
    // /reconnect) is not pulled into the room mid-song. The room takes the bot back once the music stops or they leave.
    // voiceChannel is left alone too, so a later auto-reconnect stays where the listeners are.
    const here = guild.members.me?.voice.channel;
    if (session?.current && here && here.id !== channelId && listeners(here) > 0) continue;
    if (!session) {
      session = client.music.getOrCreate(guild, channel, { textChannelId: textId, color: cached?.settings.embedColor });
    } else {
      session.voiceChannel = channel;
      if (!session.current && cached?.settings.features.musicChannelId) session.meta.textChannelId = textId;
    }
    if (guild.members.me?.voice.channelId !== channelId || !session.hasVoiceLink()) {
      const ok = await session.join();
      if (!ok) continue;
    }
    const panel = await import("./music-panel.js");
    if (!session.meta.panelMessageId) await panel.upsertMusicPanel(session, true);
    else await panel.upsertMusicPanel(session);
  }
}

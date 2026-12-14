import { describe, expect, it } from "vitest";
import { isFinishedAudioName, isSoundCloudURL, isSpotifyURL, isYouTubePlaylist, isYouTubeURL } from "./youtube.js";

describe("music links", () => {
  it("knows real YouTube, SoundCloud and Spotify links", () => {
    expect(isYouTubeURL("https://www.youtube.com/watch?v=abc")).toBe(true);
    expect(isYouTubeURL("https://youtu.be/abc")).toBe(true);
    expect(isYouTubeURL("https://m.youtube.com/watch?v=abc")).toBe(true);
    expect(isYouTubeURL("  https://youtu.be/abc  ")).toBe(true);
    expect(isYouTubePlaylist("https://www.youtube.com/playlist?list=PL1")).toBe(true);
    expect(isSoundCloudURL("https://soundcloud.com/artist/song")).toBe(true);
    expect(isSpotifyURL("https://open.spotify.com/track/abc")).toBe(true);
    expect(isSpotifyURL("https://open.spotify.com/intl-de/album/abc")).toBe(true);
    expect(isSpotifyURL("spotify:track:abc")).toBe(true);
  });

  it("does not let another address borrow their name", () => {
    expect(isSoundCloudURL("http://192.168.1.1/?x=https://soundcloud.com/a")).toBe(false);
    expect(isYouTubeURL("http://127.0.0.1:8080/?u=https://www.youtube.com/watch?v=abc")).toBe(false);
    expect(isYouTubeURL("https://youtube.com.evil.example/watch")).toBe(false);
    expect(isYouTubeURL("https://youtu.be/abc http://10.0.0.1/")).toBe(false);
    expect(isSpotifyURL("http://169.254.169.254/latest?open.spotify.com/track/abc")).toBe(false);
  });
});

describe("isFinishedAudioName", () => {
  const base = "opus64_abc";
  it("takes finished downloads of any extension", () => {
    expect(isFinishedAudioName(`${base}.webm`, base)).toBe(true);
    expect(isFinishedAudioName(`${base}.opus`, base)).toBe(true);
    expect(isFinishedAudioName(`${base}.m4a`, base)).toBe(true);
  });

  it("skips half-written files and other songs", () => {
    expect(isFinishedAudioName(`${base}.webm.part`, base)).toBe(false);
    expect(isFinishedAudioName(`${base}.webm.ytdl`, base)).toBe(false);
    expect(isFinishedAudioName(`${base}.webm.part-Frag3`, base)).toBe(false);
    expect(isFinishedAudioName(`${base}.temp.webm`, base)).toBe(false);
    expect(isFinishedAudioName("opus64_abcdef.webm", base)).toBe(false);
  });
});

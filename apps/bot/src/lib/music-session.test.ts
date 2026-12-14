import { describe, expect, it } from "vitest";
import { AUDIO_FILTERS, filterSpeed, playErrorMessage } from "./music-session.js";

describe("filterSpeed", () => {
  it("is 1 for filters that keep the tempo", () => {
    expect(filterSpeed(null)).toBe(1);
    expect(filterSpeed(AUDIO_FILTERS.bassboost ?? null)).toBe(1);
    expect(filterSpeed(AUDIO_FILTERS["8d"] ?? null)).toBe(1);
    expect(filterSpeed(AUDIO_FILTERS.karaoke ?? null)).toBe(1);
  });

  it("reads the tempo from the asetrate step", () => {
    expect(filterSpeed(AUDIO_FILTERS.nightcore ?? null)).toBeCloseTo(1.25);
    expect(filterSpeed(AUDIO_FILTERS.slowed ?? null)).toBeCloseTo(0.85);
    // these two are written for 44.1 kHz, but ffmpeg hands them 48 kHz Opus
    expect(filterSpeed(AUDIO_FILTERS.vaporwave ?? null)).toBeCloseTo((44100 * 0.8) / 48000);
    expect(filterSpeed(AUDIO_FILTERS.daycore ?? null)).toBeCloseTo((44100 * 0.72) / 48000);
  });
});

describe("playErrorMessage", () => {
  it("says the queue is full instead of a vague failure", () => {
    expect(playErrorMessage(new Error("The queue is full (250 tracks). Skip or clear some first."))).toMatch(/queue is full/i);
  });

  it("reads a yt-dlp timeout as a timeout", () => {
    expect(playErrorMessage(new Error("yt-dlp timeout after 25s"))).toBe("Download timed out. Try once more.");
  });
});

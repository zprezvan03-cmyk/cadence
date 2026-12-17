/**
 * Regression test for the gapless ended-vs-transition race.
 *
 * A gapless cut is armed ~0.35 s before the outgoing track ends. If deck promotion has not
 * landed by then, the outgoing element fires `ended`; `handleEnded` used to start a legacy
 * load immediately, which bumped the engine generations, cancelled the in-flight cut, and
 * reloaded the next track from scratch on the active deck — an audible gap. The store must
 * let the pending transition settle first and only fall back to the legacy path when the
 * cut genuinely failed.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/renderer/audio/engine", () => ({
  audioEngine: {
    load: vi.fn().mockResolvedValue(true),
    play: vi.fn().mockResolvedValue(undefined),
    pause: vi.fn(),
    seek: vi.fn(),
    prewarm: vi.fn(),
    preloadNext: vi.fn().mockResolvedValue(true),
    prepareTransition: vi.fn().mockResolvedValue(true),
    transitionTo: vi.fn().mockResolvedValue(true),
    setVolume: vi.fn(),
    setMuted: vi.fn(),
    setRate: vi.fn(),
    setTrackGain: vi.fn(),
    applyEqualizer: vi.fn(),
    paused: false,
    element: { src: "cadence-media:///music/1.flac", error: null },
  },
}));

import { useHistory } from "../../src/renderer/state/historyStore";
import { useIntelligence } from "../../src/renderer/state/intelligenceStore";
import { useLibrary } from "../../src/renderer/state/libraryStore";
import { currentTrackId, usePlayer } from "../../src/renderer/state/playerStore";
import { useSettings } from "../../src/renderer/state/settingsStore";
import { setTrackRegistry } from "../../src/renderer/state/trackRegistry";
import { audioEngine } from "../../src/renderer/audio/engine";
import { DEFAULT_SETTINGS } from "../../src/main/settingsCore";
import type { Track } from "../../src/shared/types";

function makeTrack(id: number, title: string, duration: number): Track {
  return {
    id,
    path: `/music/${title}.flac`,
    streamUrl: `cadence-media:///music/${id}.flac`,
    title,
    artist: "Artist",
    albumArtist: "Artist",
    album: "Album",
    genre: "",
    year: null,
    trackNo: null,
    discNo: null,
    duration,
    bitrate: 900_000,
    sampleRate: 44_100,
    channels: 2,
    codec: "FLAC",
    container: "FLAC",
    fileSize: 20_000_000,
    mtimeMs: 0,
    artworkUrl: null,
    animatedArtUrl: null,
    mvUrl: null,
    accentColor: null,
    hasEmbeddedLyrics: false,
    favorite: false,
    addedAt: 1_700_000_000_000,
    lastPlayedAt: null,
    playCount: 0,
    replayGainTrackDb: null,
    replayGainAlbumDb: null,
    replayGainTrackPeak: null,
    replayGainAlbumPeak: null,
    hasSidecarLyrics: false,
    playable: true,
  };
}

const libraryTracks = [makeTrack(1, "First", 200), makeTrack(2, "Second", 180)];

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const flushMicrotasks = async () => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

beforeEach(() => {
  setTrackRegistry(new Map(libraryTracks.map((t) => [t.id, t])));
  useLibrary.setState({
    snapshot: {
      tracks: libraryTracks,
      folders: ["/music"],
      playlists: [],
      scan: {
        running: false,
        phase: "done",
        filesSeen: 2,
        filesIndexed: 2,
        currentFile: null,
        startedAt: 0,
        finishedAt: 0,
        errors: [],
      },
    },
    tracksById: new Map(libraryTracks.map((t) => [t.id, t])),
    recordPlay: vi.fn().mockResolvedValue(undefined),
  } as never);
  useHistory.setState({
    entries: [],
    add: vi.fn().mockResolvedValue(undefined),
  } as never);
  useIntelligence.getState().resetForTests();
  useSettings.setState({
    settings: {
      ...structuredClone(DEFAULT_SETTINGS),
      playback: {
        ...structuredClone(DEFAULT_SETTINGS.playback),
        gaplessPlayback: true,
        autoPlay: false,
        smartShufflePopularity: false,
      },
    },
    loaded: true,
  } as never);
});

afterEach(() => {
  vi.clearAllMocks();
  usePlayer.getState().clearQueue();
  setTrackRegistry(new Map());
});

/** Starts track 1 playing and drives the clock into the gapless window with a stuck cut. */
async function startStuckGaplessCut() {
  const cut = deferred<boolean>();
  vi.mocked(audioEngine.transitionTo).mockImplementation(() => cut.promise);
  await usePlayer.getState().playQueue([1, 2], 0);
  // In the real app the engine's state events set this; the syncTime gate reads it.
  usePlayer.setState({ isPlaying: true });
  vi.mocked(audioEngine.load).mockClear();

  usePlayer.getState().syncTime(199.8, 200, 200);
  await flushMicrotasks();
  expect(audioEngine.transitionTo).toHaveBeenCalledTimes(1);
  expect(usePlayer.getState().orderPosition).toBe(0);
  return cut;
}

describe("gapless standby warm-up arming", () => {
  it("warms the next deck once per track when the end approaches, and re-arms after a restart from zero", async () => {
    await usePlayer.getState().playQueue([1, 2], 0);
    usePlayer.setState({ isPlaying: true });
    vi.mocked(audioEngine.prepareTransition).mockClear();
    vi.mocked(audioEngine.transitionTo).mockClear();

    // Outside the warm-up window yet: nothing happens.
    usePlayer.getState().syncTime(100, 200, 200);
    await flushMicrotasks();
    expect(audioEngine.prepareTransition).not.toHaveBeenCalled();

    usePlayer.getState().syncTime(198, 200, 200);
    usePlayer.getState().syncTime(198.5, 200, 200);
    await flushMicrotasks();
    expect(audioEngine.prepareTransition).toHaveBeenCalledTimes(1);
    expect(audioEngine.prepareTransition).toHaveBeenCalledWith(
      expect.objectContaining({ id: 2 }),
    );
    expect(audioEngine.transitionTo).not.toHaveBeenCalled();

    // Returning near zero (repeat/seek back) clears the arming, so the next approach re-warms.
    usePlayer.getState().syncTime(0.5, 200, 200);
    usePlayer.getState().syncTime(198, 200, 200);
    await flushMicrotasks();
    expect(audioEngine.prepareTransition).toHaveBeenCalledTimes(2);
  });
});

describe("gapless transition vs natural ended", () => {
  it("lets an in-flight gapless cut finish when the outgoing track ends underneath it", async () => {
    const cut = await startStuckGaplessCut();

    const ended = usePlayer.getState().handleEnded();
    await flushMicrotasks();

    // While the cut is still landing, no legacy load may start competing with it.
    expect(audioEngine.load).not.toHaveBeenCalled();
    expect(usePlayer.getState().orderPosition).toBe(0);

    cut.resolve(true);
    await ended;
    await flushMicrotasks();

    expect(usePlayer.getState().orderPosition).toBe(1);
    expect(currentTrackId(usePlayer.getState())).toBe(2);
    expect(audioEngine.load).not.toHaveBeenCalled();
  });

  it("falls back to the legacy ended path when the in-flight cut fails", async () => {
    const cut = await startStuckGaplessCut();

    const ended = usePlayer.getState().handleEnded();
    await flushMicrotasks();
    expect(audioEngine.load).not.toHaveBeenCalled();

    cut.resolve(false);
    await ended;
    await flushMicrotasks();

    expect(usePlayer.getState().orderPosition).toBe(1);
    expect(currentTrackId(usePlayer.getState())).toBe(2);
    expect(audioEngine.load).toHaveBeenCalledTimes(1);
  });
});

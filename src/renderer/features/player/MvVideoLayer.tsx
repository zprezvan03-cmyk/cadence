/**
 * Music-video Now Playing background.
 *
 * Built-in Chromium decoding only: a single muted `<video>` follows the audio engine's clock.
 * The audio element remains the sole source of truth — this layer never drives playback. Small
 * drift is absorbed by nudging `playbackRate`; it only seeks on an explicit audio seek or when
 * the drift grows large, because seeking a playing video is what made the background stutter.
 */

import { useEffect, useRef, useState } from "react";
import { audioEngine } from "../../audio/engine";

export interface MvVideoLayerProps {
  url: string;
  playing: boolean;
  rate: number;
  scrimOpacity: number;
  songDuration: number;
  onError?: (url: string) => void;
}

const SOFT_DRIFT_SECONDS = 0.08;
const HARD_DRIFT_SECONDS = 1.25;
const SEEK_COOLDOWN_MS = 1000;
const MAX_RATE_NUDGE = 0.08;
const SYNC_INTERVAL_MS = 250;

function clampOpacity(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0.45;
}

export function MvVideoLayer({
  url,
  playing,
  rate,
  scrimOpacity,
  songDuration,
  onError,
}: MvVideoLayerProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const playingRef = useRef(playing);
  const rateRef = useRef(rate);
  const songDurationRef = useRef(songDuration);
  const failedUrlRef = useRef<string | null>(null);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const failed = failedUrl === url;

  playingRef.current = playing;
  rateRef.current = rate;
  songDurationRef.current = songDuration;

  useEffect(() => {
    const video = videoRef.current;
    if (!video || failed) return;
    video.muted = true;
    video.volume = 0;
    video.src = url;
    video.load();
    return () => {
      video.pause();
      video.removeAttribute("src");
      video.load();
    };
  }, [url, failed]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || failed) return;
    video.playbackRate = rate > 0 ? rate : 1;
  }, [rate, failed]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || failed) return;

    const targetTime = (audioTime: number): number => {
      const videoDuration = video.duration;
      if (
        Number.isFinite(videoDuration) &&
        videoDuration > 0 &&
        songDurationRef.current > videoDuration + 0.5
      ) {
        return audioTime % videoDuration;
      }
      return audioTime;
    };

    let lastSeekAt = -SEEK_COOLDOWN_MS;
    const baseRate = (): number => {
      const value = rateRef.current;
      return value > 0 ? value : 1;
    };
    const applySoftRate = (drift: number): void => {
      const base = baseRate();
      if (Math.abs(drift) <= SOFT_DRIFT_SECONDS) {
        if (Math.abs(video.playbackRate - base) > 0.001) video.playbackRate = base;
        return;
      }
      const nudge = Math.max(-MAX_RATE_NUDGE, Math.min(MAX_RATE_NUDGE, drift * 0.2));
      const desired = base * (1 + nudge);
      if (Math.abs(video.playbackRate - desired) > 0.001) video.playbackRate = desired;
    };
    const seekTo = (bounded: number): void => {
      try {
        video.currentTime = bounded;
        lastSeekAt = performance.now();
        video.playbackRate = baseRate();
      } catch {
        // A video that cannot seek yet will resync on loadedmetadata or the next tick.
      }
    };

    const correct = (force = false): void => {
      const audio = audioEngine.element;
      if (!audio || !Number.isFinite(audio.currentTime)) return;
      // A seek is already in flight. Restarting it on every 100 ms tick is what turned small
      // clock drift into a repeating freeze: the demuxer kept jumping back to a keyframe
      // instead of just playing. Let the in-flight seek land; the next tick re-evaluates.
      if (video.seeking) return;
      const target = targetTime(audio.currentTime);
      const videoDuration = video.duration;
      const bounded =
        Number.isFinite(videoDuration) && videoDuration > 0
          ? Math.min(target, Math.max(0, videoDuration - 0.02))
          : Math.max(0, target);
      const drift = bounded - video.currentTime;
      if (force) {
        if (Math.abs(drift) > 0.02) seekTo(bounded);
        else video.playbackRate = baseRate();
        return;
      }
      if (Math.abs(drift) <= SOFT_DRIFT_SECONDS) {
        applySoftRate(drift);
        return;
      }
      if (Math.abs(drift) > HARD_DRIFT_SECONDS && performance.now() - lastSeekAt >= SEEK_COOLDOWN_MS) {
        seekTo(bounded);
        return;
      }
      // Between the soft band and a hard jump, nudge the rate instead of seeking. Seeking a
      // playing video is by far the most expensive correction and is what made the
      // full-screen background stutter whenever the two media clocks wandered apart.
      applySoftRate(drift);
    };

    const sync = (force = false): void => {
      const shouldPlay = playingRef.current && document.visibilityState === "visible";
      if (shouldPlay) {
        correct(force);
        void video.play().catch(() => undefined);
      } else {
        video.pause();
      }
    };

    let detachAudio: () => void = () => undefined;
    const bindAudio = (audio: HTMLAudioElement): void => {
      detachAudio();
      const onSeeked = () => correct(true);
      const onPlay = () => {
        playingRef.current = true;
        sync(false);
      };
      const onPause = () => {
        playingRef.current = false;
        video.pause();
      };
      const onEnded = () => video.pause();
      const onRateChange = () => {
        video.playbackRate = rateRef.current > 0 ? rateRef.current : 1;
      };
      audio.addEventListener("seeked", onSeeked);
      audio.addEventListener("play", onPlay);
      audio.addEventListener("pause", onPause);
      audio.addEventListener("ended", onEnded);
      audio.addEventListener("ratechange", onRateChange);
      detachAudio = () => {
        audio.removeEventListener("seeked", onSeeked);
        audio.removeEventListener("play", onPlay);
        audio.removeEventListener("pause", onPause);
        audio.removeEventListener("ended", onEnded);
        audio.removeEventListener("ratechange", onRateChange);
      };
      correct(true);
    };

    const onLoadedMetadata = () => {
      correct(true);
      sync(false);
    };
    const onVisibility = () => sync(false);
    video.addEventListener("loadedmetadata", onLoadedMetadata);
    document.addEventListener("visibilitychange", onVisibility);

    bindAudio(audioEngine.element);
    const unsubSource = audioEngine.on("source", ({ element }) => bindAudio(element));
    const unsubState = audioEngine.on("state", (state) => {
      playingRef.current = state.playing;
      sync(false);
    });
    const unsubTime = audioEngine.on("time", () => {
      if (!video.paused) correct();
    });
    const timer = window.setInterval(() => {
      if (!video.paused) correct();
    }, SYNC_INTERVAL_MS);

    sync(false);

    return () => {
      window.clearInterval(timer);
      unsubTime();
      unsubState();
      unsubSource();
      detachAudio();
      document.removeEventListener("visibilitychange", onVisibility);
      video.removeEventListener("loadedmetadata", onLoadedMetadata);
      video.pause();
    };
  }, [url, failed, playing]);

  const handleError = (): void => {
    if (failedUrlRef.current === url) return;
    failedUrlRef.current = url;
    setFailedUrl(url);
    onError?.(url);
  };

  if (failed) return null;

  return (
    <div className="np-bg np-mv-bg" data-testid="mv-video-background" data-mode="mv" aria-hidden="true">
      <video
        ref={videoRef}
        className="np-mv-video"
        muted
        playsInline
        preload="auto"
        disablePictureInPicture
        tabIndex={-1}
        aria-hidden="true"
        onError={handleError}
      />
      <div className="np-mv-scrim" style={{ opacity: clampOpacity(scrimOpacity) }} />
    </div>
  );
}

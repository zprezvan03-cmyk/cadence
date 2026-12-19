/**
 * The Android sticky mini-player — a thin bar pinned above the bottom navigation that stands in
 * for the desktop player bar. Shows the artwork, title/artist and a play/pause button; a slim
 * progress hairline rides the top edge. Tapping anywhere except the play button opens the Now
 * Playing overlay, so the navigation never needs a lyrics tab.
 *
 * The test ids mirror the desktop bar (`player-bar`, `open-now-playing`, `play-toggle`) so layout
 * checks and the Now Playing focus-return keep working on either surface.
 * Written for Cadence.
 */

import { Pause, Play } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { Artwork } from "../../components/Artwork";
import { useCurrentMediaItem, useCurrentTrack } from "../../app/hooks";
import { usePlayer } from "../../state/playerStore";
import { useUi } from "../../state/uiStore";

export function MobileMiniPlayer() {
  const track = useCurrentTrack();
  const item = useCurrentMediaItem();
  const { isPlaying, position, duration, toggle } = usePlayer(
    useShallow(state => ({
      isPlaying: state.isPlaying,
      position: state.position,
      duration: state.duration,
      toggle: state.toggle,
    }))
  );
  const openNowPlaying = useUi(state => state.openNowPlaying);

  // Nothing playing: no bar at all — the content keeps the full height (the shell zeroes
  // --player-height when the bar is absent, so the queue and toasts follow).
  if (!item) return null;

  const progress = duration > 0 ? Math.min(1, Math.max(0, position / duration)) : 0;

  return (
    <footer className="mobile-mini" data-testid="player-bar" onClick={openNowPlaying}>
      <span className="mobile-mini-progress" aria-hidden="true">
        <span style={{ transform: `scaleX(${progress})` }} />
      </span>
      <button type="button" className="mobile-mini-open" data-testid="open-now-playing" aria-label="Open Now Playing">
        <Artwork src={item.artworkUrl} alt="" size="xs" />
        <span className="mobile-mini-meta">
          <span className="mobile-mini-title">{track?.title ?? item.title}</span>
          <span className="mobile-mini-artist">{track?.artist ?? item.artistLabel}</span>
        </span>
      </button>
      <button
        type="button"
        className="mobile-mini-play"
        data-testid="play-toggle"
        aria-label={isPlaying ? "Pause" : "Play"}
        onClick={event => {
          event.stopPropagation();
          void toggle();
        }}
      >
        {isPlaying ? <Pause size={22} /> : <Play size={22} />}
      </button>
    </footer>
  );
}

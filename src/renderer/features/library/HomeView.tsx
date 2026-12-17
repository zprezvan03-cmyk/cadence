/**
 * Home: featured albums, listening history and discovery shelves. Written for Cadence.
 */

import { useEffect, useMemo, useState } from "react";
import { ArrowRight, ChevronRight, FolderPlus, Play, Shuffle } from "lucide-react";
import { trackSourceKey } from "../../../shared/media";
import type { HistoryPayload } from "../../../shared/types";
import { useLibrary } from "../../state/libraryStore";
import { useHistory } from "../../state/historyStore";
import { usePlayer } from "../../state/playerStore";
import { useSettings } from "../../state/settingsStore";
import { useUi } from "../../state/uiStore";
import { AlbumCard } from "../../components/Cards";
import { Artwork } from "../../components/Artwork";
import { SourceBadge } from "../../components/SourceBadge";
import { MarqueeText } from "../../components/MarqueeText";
import { computeListeningStats, onRepeatTracks, rediscoverTracks } from "../stats/listeningStats";
import { formatTime } from "../../player/queue";
import { HomeShelf, HomeTrackShelf, type HomeShelfTrackItem } from "./HomeShelves";
import { localDayKey, pickFeaturedAlbums, resolveFeaturedSeed } from "./homeSelection";

function greeting(): string {
  const hour = new Date().getHours();
  if (hour < 5) return "Still up?";
  if (hour < 12) return "Good morning";
  if (hour < 18) return "Good afternoon";
  return "Good evening";
}

function formatLastPlayed(timestamp: number | null): string {
  if (timestamp === null) return "Played before";
  return `Last played ${new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  }).format(new Date(timestamp))}`;
}

export function HomeView() {
  const snapshot = useLibrary(state => state.snapshot);
  const addFolder = useLibrary(state => state.addFolder);
  const scanning = useLibrary(state => state.scanning);
  const navigate = useUi(state => state.navigate);
  const showToast = useUi(state => state.showToast);
  const playQueue = usePlayer(state => state.playQueue);
  const playShuffled = usePlayer(state => state.playShuffled);
  const playTrack = usePlayer(state => state.playTrack);
  const { entries: historyEntries, loadAll: loadHistoryAll } = useHistory(state => state);
  const homeSettings = useSettings(state => state.settings?.home);
  const settingsLoaded = useSettings(state => state.loaded);
  const [now] = useState(() => Date.now());

  // Recently played is a read-only view of the same persistent listening history the History tab
  // uses. Both views share the useHistory store, so a new play start or a clear-history updates
  // both automatically without a reload.
  useEffect(() => {
    // Top Tracks ranks from the full history log, exactly like Stats, so the two screens can
    // never disagree. The store pages lazily (250 rows at a time) and repeated Home mounts
    // reuse the already-loaded log instead of refetching it.
    void loadHistoryAll();
  }, [loadHistoryAll]);

  const recentlyPlayed = useMemo(() => {
    const seen = new Set<string>();
    const result: HistoryPayload[] = [];
    for (const entry of [...historyEntries].sort(
      (a, b) => b.playedAt - a.playedAt || b.id - a.id,
    )) {
      const key = trackSourceKey(entry.source);
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(entry.payload);
      if (result.length >= 6) break;
    }
    return result;
  }, [historyEntries]);

  // The view remounts on every navigation; the seed (not the mount) decides the rotation so the
  // featured album and "Explore your albums" stay put until the next day or a manual refresh.
  // Wait for settings before the first pick so a stored manual seed cannot reshuffle mid-paint.
  const featuredSeed = resolveFeaturedSeed(settingsLoaded ? homeSettings : undefined, localDayKey());
  const albums = useMemo(
    () => pickFeaturedAlbums(snapshot?.albums ?? [], featuredSeed),
    [featuredSeed, snapshot?.albums],
  );

  // Same computation (and therefore same order) as Stats' "Top tracks": play starts aggregated
  // from the full history log, most plays first, then most recent, then title.
  const topTracks = useMemo(
    () => computeListeningStats(historyEntries, snapshot?.tracks ?? [], { now, topLimit: 10 }).topTracks,
    [historyEntries, now, snapshot?.tracks],
  );

  const topShelfItems = useMemo<HomeShelfTrackItem[]>(
    () =>
      topTracks.map(ranked => ({
        key: ranked.sourceKey,
        track: ranked.track,
        mediaItem: ranked.mediaItem,
        title: ranked.title,
        artist: ranked.artist,
        artworkUrl: ranked.artworkUrl,
        detail: formatTime(ranked.duration),
        unavailable: ranked.source.kind === "local" ? !ranked.track : !ranked.mediaItem,
      })),
    [topTracks],
  );

  const onRepeat = useMemo(
    () => onRepeatTracks(snapshot?.tracks ?? [], historyEntries, { now, limit: 6 }),
    [historyEntries, now, snapshot?.tracks],
  );

  const onRepeatItems = useMemo<HomeShelfTrackItem[]>(
    () =>
      onRepeat.map(item => ({
        key: `track-${item.track.id}`,
        track: item.track,
        mediaItem: null,
        title: item.track.title,
        artist: item.track.artist,
        artworkUrl: item.track.artworkUrl,
        detail: `${item.recentPlayCount} plays`,
        unavailable: false,
      })),
    [onRepeat],
  );

  const rediscover = useMemo(
    () => rediscoverTracks(snapshot?.tracks ?? [], historyEntries, { now, limit: 6 }),
    [historyEntries, now, snapshot?.tracks],
  );

  if (!snapshot || !settingsLoaded) {
    return <div className="view-loading" role="status">Loading your library…</div>;
  }

  if (snapshot.tracks.length === 0) {
    return (
      <div className="home-empty" data-testid="home-empty">
        <Artwork src={null} alt="" size="lg" className="home-empty-art" />
        <p className="eyebrow">Your library</p>
        <h1>Bring your music home</h1>
        <p className="home-empty-copy">
          Add a folder to listen to the music you already own. Your files stay on this device.
        </p>
        <div className="empty-actions">
          <button type="button" className="primary" onClick={() => void addFolder()} disabled={scanning}>
            <FolderPlus size={18} /> {scanning ? "Scanning…" : "Add music folder"}
          </button>
        </div>
        {snapshot.scan.errors.length > 0 ? (
          <p className="error-text">{snapshot.scan.errors.length} files could not be read during the last scan.</p>
        ) : null}
      </div>
    );
  }

  const spotlight = albums.find(album => album.artworkUrl) ?? albums[0];
  const playSpotlight = () => {
    if (!spotlight) return;
    const tracks = snapshot.tracks
      .filter(track => `${track.albumArtist || track.artist}\u0000${track.album}` === spotlight.id)
      .sort((a, b) => (a.discNo ?? 0) - (b.discNo ?? 0) || (a.trackNo ?? 0) - (b.trackNo ?? 0));
    void playQueue(tracks.map(track => track.id), 0);
  };

  return (
    <div className="home-view view" data-testid="home-view">
      <header className="view-heading has-rule">
        <div>
          <p className="eyebrow">{greeting()}</p>
          <h1>Home</h1>
        </div>
        <div className="heading-actions">
          <button
            type="button"
            className="primary"
            onClick={() => void playQueue(snapshot.tracks.map(track => track.id), 0)}
          >
            <Play size={16} fill="currentColor" /> Play library
          </button>
          <button
            type="button"
            onClick={() => {
              const start = Math.floor(Math.random() * snapshot.tracks.length);
              void playShuffled(snapshot.tracks.map(track => track.id), start);
            }}
          >
            <Shuffle size={16} /> Shuffle
          </button>
        </div>
      </header>

      <div className="home-lead">
        {spotlight ? (
          <section className="home-spotlight" aria-labelledby="featured-album-heading">
            <div className="shelf-heading"><h2 id="featured-album-heading">Featured album</h2></div>
            <div className="spotlight-feature">
              <Artwork src={spotlight.artworkUrl} alt={spotlight.name} />
              <div className="spotlight-copy">
                <MarqueeText as="h3" auto title={spotlight.name}>{spotlight.name}</MarqueeText>
                <MarqueeText as="p" className="spotlight-artist" title={spotlight.albumArtist}>{spotlight.albumArtist}</MarqueeText>
                <p className="muted">{spotlight.year ? `${spotlight.year} · ` : ""}{spotlight.trackCount} {spotlight.trackCount === 1 ? "song" : "songs"}</p>
                <div className="heading-actions">
                  <button type="button" className="primary" onClick={playSpotlight}>
                    <Play size={15} fill="currentColor" /> Play album
                  </button>
                  <button type="button" onClick={() => navigate({ name: "album", albumId: spotlight.id })}>
                    View album <ArrowRight size={14} />
                  </button>
                </div>
              </div>
            </div>
          </section>
        ) : null}
        {recentlyPlayed.length > 0 ? (
          <section className="home-recents" data-testid="home-recently-played">
            <div className="shelf-heading">
              <h2>Recently played</h2>
              <button type="button" className="link" onClick={() => navigate({ name: "history" })}>History <ChevronRight size={14} /></button>
            </div>
            <div className="home-recent-list">
              {recentlyPlayed.map(track => (
                <button
                  type="button"
                  key={trackSourceKey(track.source)}
                  className="quick-track"
                  data-testid="recently-played-item"
                  data-source-kind={track.source.kind}
                  onClick={() => {
                    if (track.source.kind === "local") {
                      void playTrack(track.source.trackId);
                      return;
                    }
                    void showToast("Remote playback is not available in this build.");
                  }}
                >
                  <Artwork src={track.artworkUrl ?? null} alt={track.album || track.title} size="xs" />
                  <span>
                    <MarqueeText as="strong">{track.title}</MarqueeText>
                    <MarqueeText as="em">{track.artist}</MarqueeText>
                  </span>
                  <SourceBadge source={track.source} compact />
                  <Play size={15} className="recent-play" aria-hidden="true" />
                </button>
              ))}
            </div>
          </section>
        ) : null}
      </div>

      {albums.length > 0 ? (
        <HomeShelf
          className="home-albums"
          testId="home-albums"
          title="Explore your albums"
          aside={<button type="button" className="link" onClick={() => navigate({ name: "library", tab: "albums" })}>All albums <ChevronRight size={15} /></button>}
        >
          {albums.map(album => <AlbumCard key={album.id} album={album} />)}
        </HomeShelf>
      ) : null}

      {topTracks.length > 0 ? (
        <HomeTrackShelf
          title="Your top tracks"
          testId="home-top-tracks"
          items={topShelfItems}
          rankedQueue
          aside={<button type="button" className="link" onClick={() => navigate({ name: "stats" })}>See stats</button>}
        />
      ) : null}

      {onRepeat.length > 0 ? (
        <HomeTrackShelf
          title="On repeat"
          testId="home-on-repeat"
          items={onRepeatItems}
          aside={<span className="muted">Past 14 days</span>}
        />
      ) : null}

      {rediscover.length > 0 ? (
        <section className="shelf" data-testid="home-rediscover">
          <div className="shelf-heading">
            <h2>Rediscover</h2>
            <span className="muted">Old favourites you have not played in a while</span>
          </div>
          <div className="quick-grid">
            {rediscover.map(item => (
              <button
                type="button"
                key={item.track.id}
                className="quick-track"
                data-testid="rediscover-item"
                onClick={() => void playTrack(item.track.id)}
              >
                <Artwork src={item.track.artworkUrl ?? null} alt={item.track.album || item.track.title} size="xs" />
                <span>
                  <MarqueeText as="strong">{item.track.title}</MarqueeText>
                  <MarqueeText as="em">{item.track.artist} · {formatLastPlayed(item.lastPlayedAt)}</MarqueeText>
                </span>
              </button>
            ))}
          </div>
        </section>
      ) : null}
    </div>
  );
}
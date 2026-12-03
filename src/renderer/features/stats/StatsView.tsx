/**
 * Listening statistics: a read-only view over the same persistent history that feeds
 * History and Home's Recently Played shelf. Written for Cadence.
 */

import { useEffect, useMemo, useState } from "react";
import { ChartColumn, Clock3, Flame, History, Music2, Play } from "lucide-react";
import { Artwork } from "../../components/Artwork";
import { ArtistAvatar } from "../../components/ArtistAvatar";
import { SourceBadge } from "../../components/SourceBadge";
import { MarqueeText } from "../../components/MarqueeText";
import { getActualPlaySeconds } from "../../audio/playTimeService";
import { useHistory } from "../../state/historyStore";
import { useLibrary } from "../../state/libraryStore";
import { usePlayer } from "../../state/playerStore";
import { useUi } from "../../state/uiStore";
import {
  computeListeningStats,
  type RankedAlbum,
  type RankedArtist,
  type RankedHistoryTrack,
} from "./listeningStats";

const numberFormat = new Intl.NumberFormat();

function formatCount(value: number): string {
  return numberFormat.format(Math.max(0, Math.round(value)));
}

function formatStartedTime(seconds: number): string {
  const totalMinutes = Math.floor(Math.max(0, seconds) / 60);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours >= 24) {
    const days = Math.floor(hours / 24);
    const remainingHours = hours % 24;
    return `${formatCount(days)}d ${remainingHours}h`;
  }
  if (hours > 0) return `${formatCount(hours)}h ${minutes}m`;
  return `${minutes}m`;
}

function formatDate(timestamp: number): string {
  return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(
    new Date(timestamp)
  );
}

function formatFullDate(date: Date): string {
  return new Intl.DateTimeFormat(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
  }).format(date);
}

function playLabel(count: number): string {
  return `${formatCount(count)} ${count === 1 ? "play" : "plays"}`;
}

function BarChart({
  values,
  labels,
  testId,
  ariaLabel,
}: {
  values: number[];
  labels: string[];
  testId: string;
  ariaLabel: string;
}) {
  const max = Math.max(1, ...values);
  return (
    <div className="stats-chart" data-testid={testId} role="img" aria-label={ariaLabel}>
      <div className="stats-bars">
        {values.map((value, index) => (
          <div className="stats-bar-column" key={`${labels[index]}-${index}`} title={`${labels[index]}: ${playLabel(value)}`}>
            <span
              className={`stats-bar${value === 0 ? " stats-bar-empty" : ""}`}
              style={{ height: `${value === 0 ? 3 : Math.max(7, (value / max) * 100)}%` }}
            />
          </div>
        ))}
      </div>
      <div className="stats-chart-axis">
        <span>{labels[0]}</span>
        <span>{labels[Math.floor(labels.length / 2)]}</span>
        <span>{labels[labels.length - 1]}</span>
      </div>
    </div>
  );
}

export function StatsView() {
  const snapshot = useLibrary(state => state.snapshot);
  const { entries, loading, error, load } = useHistory(state => state);
  const navigate = useUi(state => state.navigate);
  const playQueue = usePlayer(state => state.playQueue);
  const playTrack = usePlayer(state => state.playTrack);
  const playMediaItem = usePlayer(state => state.playMediaItem);
  const showToast = useUi(state => state.showToast);
  const [now] = useState(() => Date.now());
  const [playSeconds, setPlaySeconds] = useState<number | null>(null);

  useEffect(() => {
    let active = true;
    const refresh = () => { void getActualPlaySeconds().then(value => { if (active) setPlaySeconds(value); }); };
    refresh();
    const timer = window.setInterval(refresh, 5000);
    return () => { active = false; window.clearInterval(timer); };
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const tracks = useMemo(() => snapshot?.tracks ?? [], [snapshot?.tracks]);
  const stats = useMemo(
    () => computeListeningStats(entries, tracks, { now, topLimit: 10, days: 30 }),
    [entries, now, tracks]
  );

  const openArtist = (ranked: RankedArtist) => {
    const artist = snapshot?.artists.find(
      candidate => candidate.name.toLocaleLowerCase() === ranked.artist.toLocaleLowerCase()
    );
    if (artist) navigate({ name: "artist", artistId: artist.id });
    else showToast("This artist is no longer in your library.");
  };

  const openAlbum = (ranked: RankedAlbum) => {
    const album = snapshot?.albums.find(
      candidate =>
        candidate.id === ranked.key ||
        (candidate.name.toLocaleLowerCase() === ranked.album.toLocaleLowerCase() &&
          candidate.albumArtist.toLocaleLowerCase() === ranked.albumArtist.toLocaleLowerCase())
    );
    if (album) navigate({ name: "album", albumId: album.id });
    else showToast("This album is no longer in your library.");
  };

  const playRankedTrack = (ranked: RankedHistoryTrack) => {
    if (ranked.source.kind !== "local") {
      if (!ranked.mediaItem) {
        showToast("This remote history entry is incomplete.");
        return;
      }
      void playMediaItem(ranked.mediaItem);
      useUi.getState().openNowPlaying();
      return;
    }
    if (!ranked.track) {
      showToast("This track is no longer in your library.");
      return;
    }
    void playTrack(ranked.track.id);
  };

  if (loading || !snapshot) {
    return <div className="view-loading" role="status">Loading your listening stats…</div>;
  }

  if (error && entries.length === 0) {
    return (
      <div className="empty-state" data-testid="stats-error">
        <p>Unable to load listening statistics.</p>
        <p className="muted">{error}</p>
      </div>
    );
  }

  if (entries.length === 0) {
    return (
      <div className="view stats-view" data-testid="stats-view">
        <div className="empty-state stats-empty" data-testid="stats-empty">
          <ChartColumn size={44} aria-hidden="true" />
          <h1>No listening patterns yet</h1>
          {playSeconds !== null ? <p>Actual play time: {formatStartedTime(playSeconds)} (measured since this feature was introduced)</p> : null}
          <p>Play a few songs and Cadence will chart what you reach for, when you listen, and what keeps coming back.</p>
          {tracks.length > 0 ? (
            <button
              type="button"
              className="primary"
              onClick={() => void playQueue(tracks.map(track => track.id), 0)}
            >
              <Play size={16} fill="currentColor" /> Play your library
            </button>
          ) : (
            <button type="button" className="primary" onClick={() => navigate({ name: "home" })}>
              Add music from Home
            </button>
          )}
        </div>
      </div>
    );
  }

  const maxGenrePlays = Math.max(1, ...stats.genres.map(genre => genre.playCount));

  return (
    <div className="view stats-view" data-testid="stats-view">
      <header className="view-heading has-rule">
        <div>
          <p className="eyebrow">Listening activity</p>
          <h1>Listening stats</h1>
        </div>
        <div className="heading-actions">
          <button type="button" onClick={() => navigate({ name: "history" })}>
            <History size={16} /> History
          </button>
        </div>
      </header>

      {error ? (
        <div className="empty-state stats-error-banner" data-testid="stats-error">
          <p>Some listening history could not be refreshed.</p>
          <p className="muted">{error}</p>
        </div>
      ) : null}

      <section className="stats-summary" data-testid="stats-summary" aria-label="Listening summary">
        <article className="stat-card">
          <Music2 size={19} aria-hidden="true" />
          <span>Recorded plays</span>
          <strong>{formatCount(stats.historyPlayCount)}</strong>
          <em>
            {stats.libraryPlayCount > stats.historyPlayCount
              ? `${formatCount(stats.libraryPlayCount)} all-time library plays`
              : `${playLabel(stats.playsLast7Days)} in the last 7 days`}
          </em>
        </article>
        <article className="stat-card">
          <Clock3 size={19} aria-hidden="true" />
          <span>Actual play time</span>
          <strong>{playSeconds === null ? "Unavailable" : formatStartedTime(playSeconds)}</strong>
          <em>Measured since this feature was introduced</em>
        </article>
        <article className="stat-card">
          <ChartColumn size={19} aria-hidden="true" />
          <span>Unique tracks</span>
          <strong>{formatCount(stats.uniqueTrackCount)}</strong>
          <em>from {formatCount(stats.uniqueArtistCount)} artists</em>
        </article>
        <article className="stat-card">
          <Flame size={19} aria-hidden="true" />
          <span>Listening streak</span>
          <strong>
            {formatCount(stats.currentStreakDays)} {stats.currentStreakDays === 1 ? "day" : "days"}
          </strong>
          <em>{playLabel(stats.playsLast30Days)} in the last 30 days</em>
        </article>
      </section>

      <section className="stats-grid stats-grid-charts">
        <article className="stat-panel">
          <div className="stat-panel-heading">
            <div>
              <h2>Plays by day</h2>
              <p>Last 30 days</p>
            </div>
            <strong>{playLabel(stats.playsLast30Days)}</strong>
          </div>
          <BarChart
            testId="stats-day-chart"
            ariaLabel="Bar chart of plays by day for the last 30 days"
            values={stats.playsByDay.map(day => day.count)}
            labels={stats.playsByDay.map(day => formatFullDate(day.date))}
          />
        </article>

        <article className="stat-panel">
          <div className="stat-panel-heading">
            <div>
              <h2>When you listen</h2>
              <p>Plays by hour of day</p>
            </div>
            <strong>
              Peak {String(stats.playsByHour.indexOf(Math.max(...stats.playsByHour))).padStart(2, "0")}:00
            </strong>
          </div>
          <BarChart
            testId="stats-hour-chart"
            ariaLabel="Bar chart of plays by hour of day"
            values={stats.playsByHour}
            labels={stats.playsByHour.map((_, hour) => `${String(hour).padStart(2, "0")}:00`)}
          />
        </article>
      </section>

      <section className="stats-grid stats-grid-rankings">
        <article className="stat-panel">
          <div className="stat-panel-heading">
            <div>
              <h2>Top tracks</h2>
              <p>Most started songs</p>
            </div>
          </div>
          <div className="stats-rank-list" data-testid="stats-top-tracks">
            {stats.topTracks.map((ranked, index) => {
              const available = ranked.source.kind === "local" ? ranked.track : ranked.mediaItem;
              return (
              <button
                type="button"
                className={`stats-rank-row${available ? "" : " stats-rank-row-unavailable"}`}
                key={ranked.sourceKey}
                disabled={!available}
                onClick={() => playRankedTrack(ranked)}
                title={available ? `Play ${ranked.title}` : "Unavailable"}
                data-source-kind={ranked.source.kind}
              >
                <span className="stats-rank-number">{index + 1}</span>
                <Artwork src={ranked.artworkUrl} alt={ranked.album || ranked.title} size="xs" />
                <span className="stats-rank-copy">
                  <MarqueeText as="strong">{ranked.title}</MarqueeText>
                  <MarqueeText as="em">{ranked.artist}</MarqueeText>
                </span>
                <SourceBadge source={ranked.source} />
                <span className="stats-rank-count">
                  <strong>{playLabel(ranked.playCount)}</strong>
                  <em>{formatDate(ranked.lastPlayedAt)}</em>
                </span>
              </button>
              );
            })}
          </div>
        </article>

        <article className="stat-panel">
          <div className="stat-panel-heading">
            <div>
              <h2>Top artists</h2>
              <p>Across your recorded plays</p>
            </div>
          </div>
          <div className="stats-rank-list" data-testid="stats-top-artists">
            {stats.topArtists.map((ranked, index) => (
              <button
                type="button"
                className="stats-rank-row"
                key={ranked.artist.toLocaleLowerCase()}
                onClick={() => openArtist(ranked)}
              >
                <span className="stats-rank-number">{index + 1}</span>
                <ArtistAvatar name={ranked.artist} size="xs" />
                <span className="stats-rank-copy">
                  <MarqueeText as="strong">{ranked.artist}</MarqueeText>
                  <MarqueeText as="em">
                    {formatCount(ranked.uniqueTrackCount)} tracks · last {formatDate(ranked.lastPlayedAt)}
                  </MarqueeText>
                </span>
                <span className="stats-rank-count">
                  <strong>{playLabel(ranked.playCount)}</strong>
                </span>
              </button>
            ))}
          </div>
        </article>

        <article className="stat-panel">
          <div className="stat-panel-heading">
            <div>
              <h2>Top albums</h2>
              <p>Records you keep returning to</p>
            </div>
          </div>
          <div className="stats-rank-list" data-testid="stats-top-albums">
            {stats.topAlbums.map((ranked, index) => (
              <button
                type="button"
                className="stats-rank-row"
                key={ranked.key}
                onClick={() => openAlbum(ranked)}
              >
                <span className="stats-rank-number">{index + 1}</span>
                <Artwork src={ranked.artworkUrl} alt={ranked.album} size="xs" />
                <span className="stats-rank-copy">
                  <MarqueeText as="strong">{ranked.album}</MarqueeText>
                  <MarqueeText as="em">
                    {ranked.albumArtist} · {formatCount(ranked.uniqueTrackCount)} tracks
                  </MarqueeText>
                </span>
                <span className="stats-rank-count">
                  <strong>{playLabel(ranked.playCount)}</strong>
                  <em>{formatDate(ranked.lastPlayedAt)}</em>
                </span>
              </button>
            ))}
          </div>
        </article>
      </section>

      <section className="stat-panel stats-genres" data-testid="stats-genres">
        <div className="stat-panel-heading">
          <div>
            <h2>Genres</h2>
            <p>From the tags on tracks in your library</p>
          </div>
        </div>
        <div className="stats-genre-list">
          {stats.genres.map(genre => (
            <div className="stats-genre-row" key={genre.genre.toLocaleLowerCase()}>
              <MarqueeText>{genre.genre}</MarqueeText>
              <span className="stats-genre-track" aria-hidden="true">
                <span style={{ width: `${Math.max(3, (genre.playCount / maxGenrePlays) * 100)}%` }} />
              </span>
              <strong>{playLabel(genre.playCount)}</strong>
            </div>
          ))}
        </div>
      </section>

      <p className="muted stats-footnote">
        Actual play time is measured from playback and does not include older listening history.
        Legacy started-track time in the recent history is {formatStartedTime(stats.startedTrackSeconds)}
        (the full lengths of tracks started, not measured listening).
      </p>
    </div>
  );
}

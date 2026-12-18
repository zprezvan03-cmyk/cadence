/**
 * Mobile bottom navigation (Android port).
 *
 * Rendered inside the app shell but hidden by CSS on desktop — Cadence's desktop window has a
 * 1040px minimum width, so the `max-width: 860px` media query that reveals it can only ever
 * trigger inside the phone-sized WebView (or a devtools-responsive browser).
 */

import { AudioLines, Home, Library, Search, Settings } from "lucide-react";
import type { ReactNode } from "react";
import { useUi, type Route } from "../state/uiStore";

interface Destination {
  label: string;
  icon: ReactNode;
  route: Route;
  matches: (route: Route) => boolean;
  action?: "now-playing";
}

const DESTINATIONS: Destination[] = [
  { label: "Home", icon: <Home size={20} />, route: { name: "home" }, matches: route => route.name === "home" },
  {
    label: "Search",
    icon: <Search size={20} />,
    route: { name: "search", query: "" },
    matches: route => route.name === "search",
  },
  {
    label: "Songs",
    icon: <Library size={20} />,
    route: { name: "library", tab: "songs" },
    matches: route => route.name === "library",
  },
  {
    label: "Lyrics",
    icon: <AudioLines size={20} />,
    route: { name: "lyrics" },
    matches: route => route.name === "lyrics",
    action: "now-playing",
  },
  {
    label: "Settings",
    icon: <Settings size={20} />,
    route: { name: "settings" },
    matches: route => route.name === "settings",
  },
];

export function BottomNav() {
  const route = useUi(state => state.route);
  const nowPlayingOpen = useUi(state => state.nowPlayingOpen);
  return (
    <nav className="bottom-nav" aria-label="Primary">
      {DESTINATIONS.map(destination => {
        const active =
          destination.matches(route) ||
          (destination.action === "now-playing" && nowPlayingOpen);
        return (
          <button
            key={destination.label}
            type="button"
            className={active ? "active" : undefined}
            aria-current={active ? "page" : undefined}
            onClick={() => {
              const ui = useUi.getState();
              if (destination.action === "now-playing") ui.openNowPlaying();
              else ui.navigate(destination.route);
            }}
          >
            {destination.icon}
            <span>{destination.label}</span>
          </button>
        );
      })}
    </nav>
  );
}

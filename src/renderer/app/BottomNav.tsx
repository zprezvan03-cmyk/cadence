/**
 * Mobile bottom navigation (Android port).
 *
 * Rendered inside the app shell but hidden by CSS on desktop — Cadence's desktop window has a
 * 1040px minimum width, so the `max-width: 860px` media query that reveals it can only ever
 * trigger inside the phone-sized WebView (or a devtools-responsive browser).
 *
 * Four destinations: the Now Playing overlay opens from the mini-player tap instead of a fifth
 * lyrics tab, keeping every tab a real browsing destination within the 3–4 tab budget.
 */

import { Home, Library, Search, Settings } from "lucide-react";
import type { ReactNode } from "react";
import { useUi, type Route } from "../state/uiStore";

interface Destination {
  label: string;
  icon: ReactNode;
  route: Route;
  matches: (route: Route) => boolean;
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
    label: "Settings",
    icon: <Settings size={20} />,
    route: { name: "settings" },
    matches: route => route.name === "settings",
  },
];

export function BottomNav() {
  const route = useUi(state => state.route);
  return (
    <nav className="bottom-nav" aria-label="Primary">
      {DESTINATIONS.map(destination => {
        const active = destination.matches(route);
        return (
          <button
            key={destination.label}
            type="button"
            className={active ? "active" : undefined}
            aria-current={active ? "page" : undefined}
            onClick={() => useUi.getState().navigate(destination.route)}
          >
            {destination.icon}
            <span>{destination.label}</span>
          </button>
        );
      })}
    </nav>
  );
}

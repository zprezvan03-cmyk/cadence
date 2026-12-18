/**
 * Interface-mode contract: one shared component tree, two visual layers. Legacy is the
 * unscoped base stylesheet; New is a single override layer keyed on `:root[data-ui-mode]`,
 * so switching modes repaints tokens and accent surfaces without touching playback state,
 * layout geometry or any component.
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const globalCss = readFileSync(new URL("../../src/renderer/styles/global.css", import.meta.url), "utf8");
const bootstrapTs = readFileSync(new URL("../../src/renderer/app/useBootstrap.ts", import.meta.url), "utf8");
const settingsViewTsx = readFileSync(
  new URL("../../src/renderer/features/settings/SettingsView.tsx", import.meta.url),
  "utf8"
);
const indexHtml = readFileSync(new URL("../../src/renderer/index.html", import.meta.url), "utf8");
const playerLayoutMotionTsx = readFileSync(
  new URL("../../src/renderer/features/player/PlayerLayoutMotion.tsx", import.meta.url),
  "utf8"
);
const fullscreenControlsTsx = readFileSync(
  new URL("../../src/renderer/features/lyrics/FullscreenControls.tsx", import.meta.url),
  "utf8"
);

describe("interface mode wiring", () => {
  it("paints the new interface on the first frame, before settings load", () => {
    expect(indexHtml).toContain('<html lang="en" data-ui-mode="new">');
  });

  it("applies the persisted mode to the document root on every settings change", () => {
    expect(bootstrapTs).toContain(
      'root.dataset.uiMode = settings.appearance.uiMode === "legacy" ? "legacy" : "new";'
    );
  });

  it("offers the mode switch in Settings → Appearance", () => {
    expect(settingsViewTsx).toContain('data-testid="ui-mode-select"');
    expect(settingsViewTsx).toContain("appearance: { uiMode: event.target.value as UiMode }");
    expect(settingsViewTsx).toContain('<option value="new">New</option>');
    expect(settingsViewTsx).toContain('<option value="legacy">Legacy</option>');
  });

  it("scopes every New-only rule to the new mode so Legacy keeps the base styles", () => {
    expect(globalCss).toMatch(/:root\[data-ui-mode="new"\]\s*\{[^}]*--bg:/);
    expect(globalCss).not.toMatch(/\[data-ui-mode="legacy"\][^{]*\{/);
    // The accent surfaces follow the user accent token, never a baked-in channel set.
    const newLayer = globalCss.slice(globalCss.indexOf('[data-ui-mode="new"]'));
    const layerEnd = newLayer.indexOf("/* Reduced motion");
    const layer = layerEnd === -1 ? newLayer : newLayer.slice(0, layerEnd);
    expect(layer).not.toContain("255, 61, 113");
    expect(layer).toContain("var(--accent-soft)");
    expect(layer).toContain("var(--accent)");
  });

  it("gives the main sidebar the same blur treatment as the queue panel", () => {
    const supportsStart = globalCss.indexOf("@supports (backdrop-filter: blur(1px))");
    const supports = globalCss.slice(supportsStart, globalCss.indexOf("@media (prefers-reduced-transparency: reduce)"));
    const sidebar = supports.match(/\[data-ui-mode="new"\] \.sidebar\s*\{([^}]+)\}/)?.[1] ?? "";
    const queue = supports.match(/\[data-ui-mode="new"\] \.queue-panel\s*\{([^}]+)\}/)?.[1] ?? "";
    expect(sidebar).toContain("color-mix(in srgb, var(--bg-elevated) 72%, transparent)");
    expect(sidebar).toContain("backdrop-filter: blur(18px) saturate(1.25)");
    expect(sidebar).toContain(queue.match(/backdrop-filter: blur\(18px\) saturate\(1\.25\)/)?.[0] ?? "");
  });

  it("keeps title bar and player bar on translucent tint only (no backdrop blur)", () => {
    const playerBar = globalCss.match(/\[data-ui-mode="new"\] :is\(\.window-title-bar, \.player-bar\)\s*\{([^}]+)\}/)?.[1] ?? "";
    expect(playerBar).not.toContain("backdrop-filter");
    // The chrome token itself is translucent in New mode; title bar and player bar consume it.
    expect(globalCss).toMatch(
      /:root\[data-ui-mode="new"\]\s*\{[^}]*--chrome-surface:\s*color-mix\(in srgb,\s*var\(--bg-elevated\)\s+84%,\s*transparent\);/
    );
  });

  it("reserves real backdrop blur for transient overlays behind @supports", () => {
    expect(globalCss).toContain("@supports (backdrop-filter: blur(1px))");
    const blurUses = globalCss.match(/^\s*(?:-webkit-)?backdrop-filter:\s*blur\(/gm) ?? [];
    expect(blurUses.length).toBeGreaterThan(0);
    expect(blurUses.length).toBeLessThanOrEqual(22);
  });

  it("gives Now Playing menus the queue panel's glass, in every presentation", () => {
    const supportsStart = globalCss.indexOf("@supports (backdrop-filter: blur(1px))");
    const supports = globalCss.slice(supportsStart, globalCss.indexOf("@media (prefers-reduced-transparency: reduce)"));
    // No immersive carve-out: the queue blurs over the lyrics exactly like everywhere else.
    expect(supports).not.toContain("is-immersive");
    expect(supports).toContain(".dock-popover");
    expect(supports).toContain(".fs-mode-tabs");
    expect(supports).toContain(".lyrics-view.is-fullscreen .fs-dock .lyrics-dock");
    // The fullscreen bottom bar and the Lyrics On/Off tabs + collapse button match too.
    expect(supports).toContain(".lyrics-view.is-fullscreen .fs-controls");
    expect(supports).toContain('[data-ui-mode="new"] .fs-mode-tabs');
    expect(supports).toContain('[data-ui-mode="new"] .fs-page-actions .fs-exit');
    const queueBlur = supports.match(/backdrop-filter: blur\(18px\) saturate\(1\.25\)/g) ?? [];
    // Sidebar + queue + Now Playing surfaces + fullscreen pill, webkit and standard each.
    expect(queueBlur.length).toBeGreaterThanOrEqual(8);
  });

  it("floats the player bar as a permanent overlay in New mode only", () => {
    const floating = globalCss.match(/\[data-ui-mode="new"\] \.player-bar\s*\{([^}]+)\}/)?.[1] ?? "";
    expect(floating).toContain("position: fixed;");
    // The bar starts after the sidebar instead of covering its footer.
    expect(floating).toContain("left: calc(var(--sidebar-width) + 12px);");
    expect(floating).toContain("border-radius: 16px;");
    expect(globalCss).toContain("calc(var(--sidebar-expanded-width) + 12px)");
    // The shell stops reserving a row for the bar; content scrolls underneath with clearance.
    expect(globalCss).toContain('[data-ui-mode="new"] .app-shell:not(.is-immersive)');
    // Clearance sits on the views, never on .content-scroll: padding there would shrink the
    // container's content box and every cqh height inside Now Playing with it.
    expect(globalCss).not.toMatch(/\[data-ui-mode="new"\] \.content-scroll\s*\{[^}]*padding-bottom/s);
    expect(globalCss).toMatch(/\[data-ui-mode="new"\] \.view\s*\{\s*padding-bottom:\s*calc\(clamp\(36px, 3\.6cqi, 72px\) \+ var\(--player-height\) \+ 24px\);/s);
    expect(globalCss).toMatch(/\[data-ui-mode="new"\] \.lyrics-view:not\(\.is-fullscreen\)\s*\{\s*height:\s*calc\(100cqh - var\(--player-height\) - 24px\);/s);
    // The queue drawer floats inset from the window edges, docking above the floating bar.
    expect(globalCss).toMatch(/\[data-ui-mode="new"\] \.app-shell:not\(\.is-immersive\) \.queue-panel\s*\{[^}]*right:\s*12px;/s);
    expect(globalCss).toMatch(/\[data-ui-mode="new"\] \.app-shell:not\(\.is-immersive\) \.queue-panel\s*\{[^}]*bottom:\s*calc\(var\(--player-height\) \+ 24px\);/s);
    expect(globalCss).toMatch(/\[data-ui-mode="new"\] \.app-shell:not\(\.is-immersive\) \.queue-panel\s*\{[^}]*border-radius:\s*16px;/s);
  });

  it("floats the fullscreen transport with the homescreen bar's frame in New mode only", () => {
    // Geometry is the first .fs-controls block for the New layer, ahead of the @supports glass.
    const bar = globalCss.match(/\[data-ui-mode="new"\] \.lyrics-view\.is-fullscreen \.fs-controls\s*\{([^}]+)\}/)?.[1] ?? "";
    expect(bar).toContain("width: calc(100% - 24px);");
    // The 12px bottom margin is part of the measured footer height, so the dock follows.
    expect(bar).toContain("margin: 0 auto 12px;");
    expect(bar).toContain("border: 1px solid var(--border);");
    expect(bar).toContain("border-radius: 16px;");
    expect(bar).toContain("box-shadow: 0 12px 32px rgba(0, 0, 0, 0.35);");
    // The fullscreen bar is the homescreen bar's own form, so only its length changes sides.
    expect(bar).toContain("height: var(--player-height);");
    expect(bar).toContain("padding: 0 clamp(18px, 1.8vw, 32px);");
    expect(globalCss).toMatch(/\[data-ui-mode="new"\] \.lyrics-view\.is-fullscreen \.fs-player-track > \.playback-cover\s*\{[^}]*width:\s*56px;/s);
    expect(globalCss).toMatch(/\[data-ui-mode="new"\] \.lyrics-view\.is-fullscreen \.fs-controls :is\(\.fs-bar-play, \.play-button\)\s*\{[^}]*width:\s*38px;/s);
    // The contents are the homescreen bar's shared controls, not the fullscreen bar's own discs.
    expect(fullscreenControlsTsx).toContain("<TransportButtons />");
    expect(fullscreenControlsTsx).toContain("<VolumeControl />");
    expect(globalCss).toContain('[data-ui-mode="new"] .lyrics-view.is-fullscreen .fs-controls input[type="range"].seek');
  });

  it("resizes the transport card between windowed and fullscreen like the sidebar, New only", () => {
    // The card animates its real box (`--dur-4`/`layout` 320ms ease-in-out, the sidebar's
    // timing) instead of popping in final; the transport cluster rides the resize.
    expect(playerLayoutMotionTsx).toContain('document.documentElement.dataset.uiMode === "new"');
    expect(playerLayoutMotionTsx).toContain('"player-card-handoff"');
    expect(playerLayoutMotionTsx).toContain("MOTION_DURATION_MS.layout");
    expect(playerLayoutMotionTsx).toContain("MOTION_EASING.inOut");
    expect(playerLayoutMotionTsx).toContain("if (cardResize && cardNode && cardNode.contains(end.node)) continue;");
    // Cover and the heading under it share one timing in New; Legacy keeps the 48ms stagger.
    expect(playerLayoutMotionTsx).toContain("!newMode && sharedHeadingAndCover");
  });

  it("unblocks popover blur from the dock pill's Backdrop Root while a popover is open", () => {
    // Chromium clips a descendant's backdrop blur to its Backdrop Root ancestor's box; the
    // dock popover extends outside the pill, so the pill must drop its own blur while open.
    expect(globalCss).toContain('[data-ui-mode="new"] .lyrics-view:has(.dock-popover) :is(.lyrics-dock, .lyrics-tools)');
    expect(globalCss).toContain('[data-ui-mode="new"] .lyrics-view.is-fullscreen .fs-dock:has(.dock-popover) .lyrics-dock');
  });

  it("opts out of transparency entirely under prefers-reduced-transparency", () => {
    expect(globalCss).toContain("@media (prefers-reduced-transparency: reduce)");
    expect(globalCss).toMatch(/prefers-reduced-transparency: reduce\)[\s\S]*backdrop-filter:\s*none/);
  });

  it("keeps the queue an overlay in New mode while Legacy reserves layout width", () => {
    // Base (Legacy) presentation reserves the drawer's width at wide sizes.
    expect(globalCss).toContain("margin-inline-end: var(--queue-width);");
    // New mode cancels the reservation so its queue overlays without reflowing the page.
    expect(globalCss).toContain(
      '[data-ui-mode="new"] .app-shell:not(.is-immersive, [data-route="lyrics"]):has(> .queue-panel) .content-scroll'
    );
    expect(globalCss).toMatch(
      /\[data-ui-mode="new"\] \.app-shell:not\(\.is-immersive, \[data-route="lyrics"\]\):has\(> \.queue-panel\) \.content-scroll\s*\{\s*margin-inline-end:\s*0;/s
    );
  });

  it("adds no motion in the New layer", () => {
    const start = globalCss.indexOf('[data-ui-mode="new"]');
    const layer = globalCss.slice(start, globalCss.indexOf("/* Reduced motion"));
    expect(layer).not.toContain("animation:");
  });
});

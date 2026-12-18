/**
 * Global accent propagation contract: the bootstrap writes only `--accent` inline on
 * `:root`, so `--accent-soft` / `--accent-strong` must derive from it in CSS. Baking the
 * default accent's channels into those tokens left every soft/strong surface (active
 * icons, current track/queue row, links, settings tabs, studio primary button) on the
 * default pink after the user picked another accent colour.
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS } from "../../src/main/settings";

const globalCss = readFileSync(new URL("../../src/renderer/styles/global.css", import.meta.url), "utf8");
const bootstrapTs = readFileSync(new URL("../../src/renderer/app/useBootstrap.ts", import.meta.url), "utf8");

describe("global accent tokens", () => {
  it("derives the soft and strong tokens from --accent instead of hardcoding the default", () => {
    expect(globalCss).toMatch(/--accent-soft:\s*color-mix\(in srgb,\s*var\(--accent\)\s+16%,\s*transparent\);/);
    expect(globalCss).toMatch(/--accent-strong:\s*color-mix\(in srgb,\s*var\(--accent\)\s+84%,\s*#fff\);/);
    expect(globalCss).not.toContain("255, 61, 113");
    expect(globalCss).not.toContain("255 61 113");
    expect(globalCss).not.toContain("#ff5c86");
  });

  it("keeps the :root default in sync with the settings default accent", () => {
    expect(globalCss).toContain(`--accent: ${DEFAULT_SETTINGS.appearance.accent};`);
  });

  it("propagates a settings change through the single --accent token", () => {
    // One write on :root; the derived tokens above follow it, so surfaces driven by
    // --accent-soft/--accent-strong recolour immediately, with no restart.
    expect(bootstrapTs).toContain('root.style.setProperty("--accent", settings.appearance.accent)');
  });

  it("keeps semantic colours independent of the accent", () => {
    expect(globalCss).toContain("--danger: #ff7777;");
    expect(globalCss).toContain("--success: #35d07f;");
    // The error banner stays a fixed danger wash, never the (user-chosen) accent.
    const errorBanner = globalCss.match(/\.error-banner\s*\{([^}]+)\}/)?.[1] ?? "";
    expect(errorBanner).toContain("rgba(255, 93, 93,");
    expect(errorBanner).not.toContain("var(--accent");
  });
});

/**
 * Regression guard for long no-space Japanese lines overflowing the Now Playing measure.
 *
 * The upstream Braccato renderer only marks a word group wrappable ("long") past a
 * character-count threshold, so a CJK line under that threshold stayed in a nowrap
 * inline-block and overflowed at large type sizes. Cadence's override in `lyrics.css`
 * lets main-line word groups wrap at their natural break opportunities and asks for
 * strict CJK line breaking; the layout itself is asserted in the browser harness
 * (`lyrics-decorations`), this test pins the declarations so they cannot silently drop.
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("../../src/renderer/styles/lyrics.css", import.meta.url), "utf8");

/** Declarations of every rule whose selector list mentions `needle`. */
function declarationsFor(needle: string): string[] {
  return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter(([, selector]) => selector.includes(needle))
    .map(([, , body]) => body);
}

describe("Now Playing lyric line wrapping", () => {
  it("lets main-line word groups wrap instead of forcing nowrap", () => {
    const bodies = declarationsFor(".blyrics-line-main .blyrics-word-group");
    expect(bodies.length).toBeGreaterThan(0);
    expect(bodies.join("\n")).toContain("white-space: normal");
    expect(declarationsFor(".blyrics-background-line .blyrics-word-group").join("\n")).toContain(
      "white-space: normal",
    );
  });

  it("caps timed word spans at the group width so an over-wide group wraps internally", () => {
    expect(declarationsFor(".blyrics-line-main .blyrics--word").join("\n")).toContain("max-width: 100%");
    expect(declarationsFor(".blyrics-background-line .blyrics--word").join("\n")).toContain(
      "max-width: 100%",
    );
  });

  it("uses strict line breaking for CJK lyric lines", () => {
    for (const lang of ["ja", "zh", "ko", "yue"]) {
      const bodies = declarationsFor(`.blyrics--line:lang(${lang})`);
      expect(bodies.join("\n"), lang).toContain("line-break: strict");
    }
  });

  it("does not arbitrarily break every character or restyle decorations", () => {
    expect(css).not.toContain("word-break: break-all");
    // The wrapping override is scoped to the main/background content lines; romanization and
    // translation blocks keep the upstream rules untouched.
    const wrappingSelectors = [...css.matchAll(/([^{}]+)\{([^{}]*white-space: normal[^{}]*)\}/g)]
      .map(([, selector]) => selector)
      .filter(selector => selector.includes(".blyrics-word-group"));
    expect(wrappingSelectors.length).toBeGreaterThan(0);
    for (const selector of wrappingSelectors) {
      expect(selector).not.toContain(".blyrics--romanized");
      expect(selector).not.toContain(".blyrics--translated");
    }
  });
});

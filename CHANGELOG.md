# Changelog

Branch: `feat/ui-3`
Date: 2026-12-18

## `4660e9d` fix(window): clear DWM accent border and caption tint on Windows

- Windows 11 paints an accent-coloured frame around the active window when accent-on-borders is enabled, and tints the caption strip along the top independently — the blue edge visible around the whole window in screenshots, which no CSS could remove. At startup the main window now sets `DWMWA_BORDER_COLOR` to `DWMWA_COLOR_NONE` via `DwmSetWindowAttribute`, and pins `DWMWA_CAPTION_COLOR`/`DWMWA_TEXT_COLOR` to the window background (`#08080b`) and the app foreground (`#f5f4f3`), so no accent line survives on any side while the native frame stays.
- Verification: `cargo check` passes; the desktop build recompiled the release executable and NSIS installer (the MSI bundle still fails on the pre-existing `1.2.0-beta.2` version format), and the portable ZIP was repackaged (sha256 `aa766f18e511eb8c737af2ef9a59689c2f607b9cd02ab208bcfdd7e8798ceb04`).

## `ae6c2ae` feat(ui): persistent New/Legacy interface mode with a restrained glass layer in New

- The shell now has two selectable presentations over the same components, stores and playback: **Legacy** is the previous appearance exactly (the unscoped base styles, untouched), and **New** is a visual layer keyed on `:root[data-ui-mode]` — a deeper canvas with a clearer surface ladder, slightly rounder corners, the accent reserved for the current item, and a hairline ring on artwork. The mode lives in `appearance.uiMode`, defaults to `new` (settings files written before it existed, or with an unknown value, normalize to `new`, so upgrading users keep today's interface), is chosen in Settings → Appearance, applies instantly through the existing settings subscription, and never resets playback, queue or lyrics. The document ships with `data-ui-mode="new"` so the first frame already paints the right layer.
- In the New interface the windowed transport bar is a permanent floating overlay instead of a docked grid row: inset 12px from the window edges with a 16px radius, hairline border and shadow, carrying the queue's glass (72% elevated tint, `blur(18px) saturate(1.25)`) so content scrolling beneath it frosts rather than being cut off by a solid strip. The shell grid no longer reserves a row for it in New mode (Legacy keeps the docked bar), the views gain bottom clearance inside the scrollport (deliberately on the views themselves: padding on the scroll container would shrink its content box and with it every `cqh` height in Now Playing, leaving a bar-shaped void under the fullscreen transport), the windowed lyrics view shortens by the bar's zone, the bar starts after the sidebar (following its width through compact toggles and hover peeks) instead of covering the rail's footer, and the queue drawer docks to the floating bar's top edge. The animation audit's layout/queue geometry checks now expect the floating inset instead of a full-width docked bar.
- In the New interface the queue is a floating overlay panel at every window size: a New-only override cancels the wide-window rule that reserved layout width for it (shrinking the page beside it), so opening the drawer never reflows the content underneath, and the panel insets 12px from the window's top/right edges with the transport bar's 16px radius, border and shadow, docking above the floating bar instead of sitting flush. Legacy keeps the reservation and flush drawer exactly as before (an earlier revision of this change removed the reservation unscoped; restored for Legacy).
- New-mode glass is dosed by surface lifetime for Intel UHD 620-class GPUs. Title bar, player bar and mini player get a translucent tint via `color-mix` over the surface tokens plus one static top light-catch gradient, with no `backdrop-filter` — they sit over the uniform canvas, where blur would be paid for but never seen. The main sidebar shares the queue panel's treatment exactly (72% elevated tint, `blur(18px) saturate(1.25)`), and the remaining blur (14–18px) is reserved for transient overlays — context menu, modal, toast, and the queue panel in every presentation — gated behind `@supports (backdrop-filter: …)` so unsupported engines keep the solid base surfaces, and fully opted out under `prefers-reduced-transparency`. Now Playing's floating surfaces take the queue parameters too in New mode (72% elevated tint, `blur(18px) saturate(1.25)`): the lyrics dock, its popovers, the fullscreen mode-tabs/tools/exit pills, the immersive queue (previously the one solid outlier) and the fullscreen bottom bar, which gives up its solid strip so the lyrics blur through it like every other floating surface — and which now floats with the homescreen bar's 12px inset, 16px radius, border and shadow instead of spanning edge to edge, using the homescreen bar's own 80px height, padding and control sizes — the shared transport, seek and volume controls with the white play button and accent seek fill — so nothing but its length changes sides, its bottom margin travelling with the measured footer height so the dock and scroll padding follow, and on entry/exit the card lengthens or shortens between its windowed and fullscreen widths over 320ms with the sidebar's ease-in-out instead of popping in final, carrying the parts that land inside it — transport on entry, artwork/heading/transport on exit — instead of flying them separately into the card, where the bar's overflow clipping made the cover look tugged in (Legacy keeps the old pop-in and flights). The dock popovers initially still rendered sharp in Chromium despite the computed blur: a popover is a child of the dock pill, whose own `backdrop-filter` makes it a Backdrop Root that clips the child's blur sample to the pill's box (reproduced and verified by screenshot). While a popover is open the pill now drops its backdrop blur (keeping its tint), so the popover samples the real backdrop and visibly frosts over the lyrics; the pill regains its blur on close. All glass colours derive from the existing surface/accent tokens (the shell is dark-only today), so text contrast and accent inheritance are unchanged and in Legacy mode nothing is overridden at all.
- Auto-scrolling bar/mini titles keep their scroll phase across remounts and container resizes: the loop is rebuilt at the same normalized position when its measured distance changes, and the phase is saved from the layout-effect cleanup so a replacement instance mounted in the same commit (the duplicate track identity in the lyrics footer, the bar remounting after fullscreen) reads the fresh phase instead of snapping to its start — moving between Home, windowed Lyrics and fullscreen no longer resets a partly-scrolled title or shows the two titles at different offsets.
- The scrollport's WebView2 focus outline is removed globally (`.content-scroll:focus`): clicking a view focuses the scroller, which drew a blue auto outline around the whole page; focusable controls keep their rings.
- Verification: `npm run typecheck` and `npm run build` passed; full unit suite 668 passed / 3 failed (the pre-existing baseline), including 12 new tests (settings migration/persistence for `uiMode`; the `uiMode` contract that New-only rules stay scoped, backdrop blur stays reserved for overlays behind `@supports`, permanent chrome stays blur-free, reduced-transparency opts out, and the New layer adds no animation). Runtime-verified with the system Chrome against the real built renderer at 1480×900 and 1040×680: New sidebar/player sit at 86%/84% alpha with no backdrop blur and zero blurred elements at idle, the queue panel and context menu pick up blur(18px)/blur(16px) only in New mode while Legacy stays solid, switching persists across the settings round trip, no horizontal overflow at either size, and rAF held 49fps idle / 61fps with the queue open under SwiftShader (headless figures, not a measurement of the target iGPU).

---

## `8b8258b` fix(ui): derive accent-soft/strong and the Neon lyrics glow from the global accent token

- Changing the accent colour only recoloured part of the UI: the bootstrap writes `--accent` inline on `:root`, but `--accent-soft` (`rgba(255, 61, 113, 0.16)`) and `--accent-strong` (`#ff5c86`) were hardcoded to the default accent's channels, so every surface consuming those tokens — active icon buttons, current track/queue row, links, settings-tab icons, the mini-player drag icon, dock/studio toggles and the studio primary button — stayed on the default pink after picking e.g. blue. Both tokens now derive from `var(--accent)` via `color-mix` (16% transparent, and 84% towards white, which reproduces the original strong tint at the default accent), so the single existing token write recolours everything immediately with no restart and no new theme variable.
- The same baked-in default pink lived in a separate layer: the Cadence-original Neon lyrics theme set its glow to `rgb(255 61 113 / 0.55)` (and a matching pink translated-line tint). Its glow and tint now derive from `var(--accent)` too — identical at the default accent, recoloured with the global accent otherwise — while Midnight keeps its identity blue. Icons needed no changes (Lucide strokes and the one inline SVG already use `currentColor`; their colour comes from the CSS tokens above), and portals/mini-player inherit the `:root` tokens.
- Semantic colours are deliberately untouched: `--danger`/`error-banner`/error texts, decode error kinds, the studio Delete button, Last.fm errors, the conventional Windows close-button reds, and the intentionally white fullscreen progress all stay as they were. Artwork-derived colours (Kawarp shader, Now Playing track accent with the app accent as fallback) are per-album by design and unchanged.
- Verification: `npm run typecheck` and `npm run build` passed; full unit suite 656 passed / 3 failed (the pre-existing baseline), including 5 new tests (`accentTokens.test.ts` contracts the derived tokens, the absence of the default's channels, and the semantic-colour independence; `themes.test.ts` contracts the Neon wiring). Runtime-verified in the system Chrome against the real `global.css`: writing `--accent: #2563eb` inline recolours soft/strong, links, the active icon button and a body-appended (portal-like) node, plus the Neon glow, while the error banner stays `rgba(255, 93, 93, 0.13)`. Portable Windows build produced and relaunched (`package:win:portable`).

---

Branch: `feat/ui-3`
Date: 2026-12-17

## `b23f08e` fix(home): rank Home Top Tracks by the same history aggregate as Stats

- Home's "Your top tracks" ranked library tracks by `max(per-track play counter, history aggregate over a 30-day loaded window)`, while Stats ranks purely by the full history log. The two sources drift apart (the counter is not reset when history is cleared, and is not incremented on replaying the current track), so Home could keep stale favourites on top indefinitely and visibly disagree with Stats — reproduced with Fixture Opus (7 plays) ranked below Fixture AAC (6 plays) on Home while Stats had them the right way round. Home now loads the full log like Stats (`loadAll`) and renders `computeListeningStats(...).topTracks` directly: same play counts, same ordering (plays, then recency, then title), same entries.
- The Home shelf items were generalized (`HomeShelfTrackItem`) so Stats-ranked entries render correctly as cards: local tracks keep the ranked-queue/favourite/menu behaviour, remote entries play via their media item, and entries whose local track is gone render disabled — mirroring Stats' unavailable rows. On Repeat keeps its discovery-track source, mapped onto the same item shape. An earlier attempt to fix the counter drift at the source (resetting counters on clear across both backends) was reverted in favour of this single-source ranking.
- Verification: `npm run typecheck` passed; full unit suite 651 passed / 3 failed (the pre-existing baseline). `history-persistence` gained `launch5-home-top-tracks-match-stats` (Home order must equal Stats order exactly); the bundled-Chromium harnesses cannot launch here (`spawn ...\chromium ENOENT`), so the harness was run with the system Chrome: the new alignment check passes, and after repeated UI plays Home and Stats again agree item-for-item (the only failure is the pre-existing `launch6-duplicates-panel` check in this environment). Portable Windows build produced and relaunched (`package:win:portable`).

---

Branch: `feat/ui-3`
Date: 2026-12-17

## `0cbed1b` fix(mv,lyrics): stop MV background stutter and wrap long Japanese lyric lines

- MV background stutter: the muted `<video>` layer corrected drift from the audio clock by forcing `currentTime` seeks whenever the two media clocks wandered more than 0.25 s apart. Corrections ran on every ~100 ms audio tick plus a 250 ms interval, and a seek that was still in flight kept being re-triggered before it landed, so the demuxer repeatedly jumped back to a keyframe instead of playing. Sync is now layered: no correction while the video is seeking; drift up to 1.25 s is absorbed by nudging `playbackRate` (max ±8%, back to normal inside a 0.08 s band); only larger drift hard-seeks, with a 1 s cooldown, while explicit audio seeks and new-track metadata still align immediately. Routine play/state/visibility events no longer force a seek, and the layer preloads `auto` instead of `metadata`.
- Japanese lyric wrapping: the upstream Braccato renderer marks a word group wrappable ("long") only past a character-count threshold (>20 chars), so a no-space Japanese line at or under that length stayed in a `nowrap` inline-block and overflowed the measure at large type sizes (reproduced at 984 px of content in a 320 px container). Cadence's `lyrics.css` now lets main/background word groups wrap at their natural break opportunities when wider than the measure (word spans capped at the group width) and applies `line-break: strict` to `ja`/`zh`/`ko`/`yue` lines. Ordinary Latin words remain atomic inline-blocks that move whole to the next line, and romanization/translation blocks keep the upstream rules. Alignment, typography, animation and sync are unchanged; no `word-break: break-all` anywhere.
- Verification: `npm run typecheck` passed; full unit suite 651 passed / 3 failed (the pre-existing baseline), including 4 new CSS-contract tests in `lyricsWrapping.test.ts`. The browser harness gained a layout check (`japanese-no-space-line-wraps-within-measure` in `lyrics-decorations.mjs`); the bundled-Chromium harnesses cannot launch in this environment (`spawn ...\chromium ENOENT`), so the same mount was verified with the system Chrome — the 20-character line now wraps (scrollWidth equals the container instead of overflowing ~3×). Portable Windows build produced and relaunched (`package:win:portable`) for manual verification of both fixes.

---

Branch: `feat/ui-3`
Date: 2026-12-17

## `d627be9` fix(playback,mv): gapless cuts, rescan MV detection, manual MV restore across restarts

- Gapless playback: the dual-deck cut raced the outgoing track's natural `ended` event — a legacy reload starting underneath an in-flight promotion cancelled it and reloaded the next track from scratch, leaving the audible gap the preload was meant to close. `handleEnded` now lets a pending transition settle first and only falls back when the cut genuinely failed; the engine no longer forces a seek-to-zero on an already-parked standby deck and accepts `HAVE_CURRENT_DATA` as ready instead of waiting for a possibly-missed `canplay`.
- Gapless warm-up: ~2.5 s before the end, the standby deck is briefly played muted, rewound to a ready-at-zero state, and the audible start is then timed to land on the outgoing track's end, so the cut pays warm-pipeline latency instead of a cold `play()`. Warming is skipped without a built Web Audio graph (where it could be audible) and aborts hands-off when any competing transport action supersedes it. Manual skips and crossfades keep their existing paths.
- Automatic MV detection: the scanner's unchanged-file fast path only refreshed the sidecar-lyrics flag, discarding the walk's `mvPath`/`animatedArtPath`, so an MV added beside an already-indexed track was never detected even after a manual rescan (no startup rescan exists). Both the Tauri core scanner and the legacy Node scanner now refresh (or clear) the sidecar video associations on rescan via `LibraryStoreCore.setSidecarVideoPaths`.
- Manual MV persistence: picked files outside the library folders were allowlisted only in memory by `cmd_pick_mv_file`, so after a restart the media protocol 403'd the persisted binding and the override looked lost. `cmd_bootstrap` now re-seeds the allowlist from the persisted `mvBackground.bindings` (media-URL decoded, video-extension checked). Bindings are also dual-written under a stable path key (`local-path:<path>`) next to the legacy `local:<id>` key, so an override survives track re-indexing under a new id; the settings key-length limit was raised for path keys, and clearing an override now sends the empty tombstone that survives the host's deep-merge instead of resurrecting after restart.
- Drive-by: annotated an ambiguous integer in the `fonts.rs` test fixture (`(12 + 16)` → `12u32 + 16`) so `cargo test` compiles at all.
- Verification: `npm run typecheck` and `npm run build` passed; full unit suite 647 passed / 3 failed tests in 4 files (the pre-existing baseline failures: `library.test.ts` suite lock, the `providerOrder` classification test, the `tauriBridge` version expectation, and the live-AI `_matasaburo_full` test). New regression tests cover the ended-vs-transition race and warm-up arming (`gaplessTransition.test.ts`), rescan MV detection in both scanners (`sidecarDiscovery.test.ts`), and path-keyed binding persistence/tombstone clearing (`settings.test.ts`); the browser audio harness gained a warmed-deck assertion but could not run here (Chromium binary unavailable, `spawn ...\chromium ENOENT`). `cargo test`: the 3 new `commands` tests pass; 2 pre-existing failures remain in fonts-collection and ALAC-precision tests that previously never compiled. Portable Windows build produced and manually verified (`package:win:portable`); gapless behaviour spot-checked on ALAC playback.

---

Branch: `arena/6e456882-cadence` (branched from `main` @ `4d531f2`)
Date: 2026-12-10

## `1.2.0-beta.2` — unlimited playback history (`4b7cacc`, `ce06dc5`)

- Removed the 1,000-play retention cap and automatic pruning from the Tauri and Node SQLite stores. The no-SQLite fallback now preserves the full log in an append-only JSONL file.
- Added stable keyset pagination with a snapshot ID boundary. The History screen loads older pages on demand; Home loads only its recent window, while Stats reads the full history when opened. Existing `history.list()` compatibility remains.
- Kept the existing SQLite ordering index and added offscreen row rendering hints. Per-track play counts and stats calculations were not changed.
- Verification: TypeScript typecheck and web build passed; 636 unit tests passed (excluding the machine-local API-key test). The history browser audit passed its history checks; one unrelated duplicate-panel assertion failed. Rust tests were added but could not be run locally because Cargo was unavailable.

---

Branch: `arena/de076361-cadence` (branched from `main` @ `4d56cbe`)
Date: 2026-12-03

## Actual play time

- Measure active playback using the audio engine's media events, a monotonic clock and media progress rather than summing started-track durations. Pause, buffering, seeking and track transitions are handled separately.
- Persist idempotent per-session high-water marks in the library SQLite database; flush periodically and attempt a final flush on page hide. The statistics view displays measured play time and labels the separate legacy started-track estimate.
- Play time is displayed as total whole minutes only, even beyond one hour or day.
- Added a GitHub Actions release build for Windows and Linux, without committing build artifacts to the repository.
- Existing play history remains unchanged; historical started-track durations cannot be converted to actual listening time. Measurement begins with this version.
- Verification: typecheck and web build passed; 10 focused tests passed, including simulated 30-minute playback and session persistence. The full suite was blocked by missing audio fixtures and a machine-local API-key file. Cargo was unavailable, so Rust compilation and desktop integration were not verified. Shutdown flushing is best-effort; an abrupt exit can lose time since the last flush.

---

Branch: `arena/f3cb8f17-cadence` (dibuat dari `main` @ `cc35df7`)
Tanggal: 2026-11-22 — 2026-11-23

## `c3f42f9` — feat(now-playing): chrome fullscreen hanya muncul saat hover

- Bar bawah, dock lirik, dan aksi kanan-atas (tab mode + tombol exit) kini **hanya muncul saat pointer berada di atasnya**. Tidak ada lagi sinyal global: menggerakkan pointer di atas artwork atau lirik tidak memunculkan apa pun, jadi tampilan istirahat fullscreen bersih.
- Setiap permukaan chrome ditandai `.fs-chrome` dan rect-nya dipakai sebagai zona hover dengan kelonggaran 8px, sehingga bar terbit saat pointer mendekat di tepi bawah dan tab mode/exit terbit di sudut kanan-atas. Chrome yang tersembunyi tetap punya box, jadi areanya tetap bisa ditemukan walau `pointer-events: none`.
- Waktu tunggu dipendekkan dari 3 detik ke **2 detik** (`CHROME_IDLE_MS = 2000`): chrome memudar 2 detik setelah pointer meninggalkannya. Popover/queue yang terbuka, tombol mouse yang ditekan, fokus keyboard, dan sembarang keypress tetap menahannya. Masuk fullscreen memunculkan chrome sekali lalu istirahat sendiri.
- Kursor tidak lagi disembunyikan (`cursor: none` dibuang): di chrome yang hover-only, kursor adalah cara menemukan bar lagi.
- Perbaikan bug dari refactor sebelumnya: `.fs-page-actions.is-concealed` hilang bersama kontrol kolom, sehingga tab mode dan tombol exit tidak pernah ikut memudar. Aturan fade-nya dikembalikan bersama `.fs-controls`/`.lyrics-dock`.
- Harness disesuaikan ke perilaku baru: `run-app.mjs` kini menguji `chrome-hidden-over-lyrics`, `hover-lyrics-roam-keeps-chrome-hidden`, `cursor-stays-visible-over-lyrics`, hover tepi kiri/kanan bar, dan fade 2 detik; klik di fullscreen lebih dulu memindahkan pointer ke band bar (atau ke tombol exit) karena wake global sudah tidak ada. `audit-ui.mjs`, `now-playing-layout.ts`, dan `animation-audit.ts` memakai helper yang sama (hover ke sasaran, bukan sekadar menggerakkan pointer).
- Verifikasi: `npm run typecheck` lolos; `npm test -- --exclude tests/unit/_matasaburo_full.test.ts` **628/628**; `npm run build:web` lolos; `tests/browser/run-app.mjs` **153/153**; `tests/browser/audit-ui.mjs` **296 pass, 0 fail** (4 blocked, 3 not tested); `now-playing-layout.ts` 37 cek lolos lalu berhenti di probe `openProfileSwitcher` (gagal juga di base); `animation-audit.ts` 117 cek dengan 4 kegagalan yang identik di base (`lyric-follow-…`, `mini-expansion-…`, `mini-handoff-…`, `layout-stable`), sementara `fs-controls-hide-on-leave` kini lolos.

## `1defecf` — feat(now-playing): satu playbar, kontrol kolom dibuang

- Kontrol di bawah artwork dihapus. `FullscreenColumnControls`, `FullscreenColumnTransport`, dan `FullscreenInfoActions` hilang dari `FullscreenControls.tsx`; kolom `.fs-side` kini hanya memuat cover plus heading info lagu, jadi tidak ada lagi progress bar dan transport kedua di sisi lirik.
- Transport tinggal di bar bawah: baris identity (`judul` + `artist · album`) dengan heart di kanan, baris transport di atas seek row, lalu volume dan tool tampilan. Favourite pindah ke bar sebagai `.icon-button.heart` tanpa kehilangan feedback-nya (pop 640ms, iris reveal 900ms, burst ray/dot 460–480ms).
- CSS kolom ikut dibersihkan: `.fs-info-row*`, `.fs-info-actions*`, `.fs-col-transport*`, `.fs-col-controls`, `.fs-col-shuffle/.fs-col-repeat`, dan `.fs-disc` varian panel lirik dihapus; `.fs-page-actions.is-concealed` kini berdiri sendiri dan daftar reduced-motion dipangkas.
- Pengaman di `tests/browser/run-app.mjs`: `fsParts.noColumnControls` memastikan tidak ada `[data-testid="fullscreen-column-controls"]` maupun `.fs-info-row` di fullscreen, dan heart diperiksa lewat `.fs-player-track button.heart`.
- Verifikasi: `npm run typecheck` lolos; `npm test -- --exclude tests/unit/_matasaburo_full.test.ts` **628/628**; `npm run build:web` lolos; `tests/browser/run-app.mjs` **153/153**; `tests/browser/audit-ui.mjs` **295 pass, 1 fail** (4 blocked, 3 not tested) — `instrumental-setting-completes` gagal juga di base dan lolos saat dijalankan sendiri, jadi itu flake lama, bukan regresi.
- Dokumentasi: `docs/now-playing-parity.md` diperbarui ke layout satu bar — catatan "transport sengaja diduplikasi" diganti penjelasan bahwa Cadence hanya memakai bar bawah.

## `d5fda88` — feat(now-playing): Better Lyrics fullscreen parity

- Layout fullscreen mengikuti halaman player Better Lyrics (`#blyrics-fs-column`): artwork → baris info lagu → progress bar 4px → baris transport. Baris info memuat judul (weight 700) dan `artist · album` (opacity 0.5) plus aksi 28px: favourite, volume, queue, dan mini player. Baris transport berisi disc 52px mengapit tombol play putih 68px, dengan shuffle dan repeat di slot terluar.
- Feedback klik disamakan dengan referensi: pop 280ms, nudge ikon ±22% 300ms pada tombol skip, ripple 480ms (`scale(2.6)`) yang muncul dari titik klik, serta favourite dengan pop 640ms, iris reveal 900ms, dan burst ray/dot 460–480ms.
- `ProgressBar` baru (`features/player/ProgressBar.tsx`): track 4px, knob 10px, fill digerakkan `transform` dengan glide 260ms saat seek, scrub mem-preview posisi sebelum release, klik-untuk-seek, dan step keyboard (5 detik, 30 detik dengan Shift, Home/End). Waktu kanan bisa dibalik antara total dan sisa (`-0:04`) lewat klik, dengan animasi 420ms `cubic-bezier(.22,1,.36,1)`.
- Setting baru `playback.showRemainingTime` (default `false`) dipakai bersama oleh kolom fullscreen dan bar bawah, tersimpan lewat settings store sehingga bertahan setelah restart.
- Volume memakai slider hover-expand referensi: bar 4px yang meluncur keluar sampai `clamp(72px, 7vw, 104px)` saat hover/focus, menutup 350ms setelah pointer pergi, wheel 4% per notch, panah 5%, Home/End ekstrem, dan Escape menutup. Glyph berganti sesuai level (muted/low/high).
- Bar player fullscreen kini edge-to-edge dengan permukaan matte `#1b1b1d` dan progress putih (menggantikan accent), meniru bar YouTube Music yang tetap hidup di fullscreen versi Better Lyrics. Zona kiri/tengah/kanan tetap dipertahankan.
- `useFullscreenChrome` menggantikan `useControlsHover`: chrome (bar, aksi info lagu, kontrol kolom, tab mode, tombol exit, dock) muncul saat ada gerakan pointer, keyboard, atau fokus, lalu sembunyi setelah **3 detik** diam (aturan idle Better Lyrics). Pointer yang berhenti di atas chrome, popover/queue yang terbuka, dan fokus keyboard menahannya; klik mouse tidak. Saat chrome sembunyi, kursor ikut disembunyikan (`cursor: none`), dan fade memakai `--dur-3` dengan `visibility` mengikuti di akhir agar kontrol keluar dari hit-testing dan urutan fokus.
- Dock lirik pindah dari baris inline kanan-atas ke pill mengambang di kanan-bawah kolom lirik seperti `.blyrics-dock__inner`: padding 8px, gap 4px, radius 14px, `hsla(0,0%,100%,0.06)`, `blur(12px)`, hairline inset, plus state hidden `scale(0.85)` + `blur(8px)`.
- Loader mengikuti `#blyrics-loader`: mark 3.5rem berputar 1.5s dengan teks 2.2rem bold bergradien shimmer 3s, masuk dengan `cubic-bezier(.22,1,.36,1)`. "Lyrics not found" jadi pesan inline tenang (tanpa kartu berbingkai) dengan aksi pemulihan yang sudah ada; Lyrics Off tanpa lirik tetap menampilkan progress bar dan transport di kartu artwork.
- Profile tetap menentukan segalanya: `metadataSlot`/`metadataVisible` memindahkan heading, `artworkVisible` menyembunyikan cover, `controlsVisible: false` kembali ke presentasi lama (kontrol hanya di bar bawah), dan `artwork-right` memirror kolom.
- Verifikasi: `npm run typecheck` lolos; `npm test -- --exclude tests/unit/_matasaburo_full.test.ts` **628/628**; `npm run build:web` lolos; `tests/browser/run-app.mjs` **153/153** (termasuk cek baru untuk wake pointer, idle 3 detik, kursor tersembunyi, popover yang mem-pin, bar matte full-width, dan kontrol kolom); `tests/browser/audit-ui.mjs` **296 pass, 0 fail** (4 blocked, 3 not tested, sama seperti base). `tests/browser/animation-audit.ts` lolos 61 cek lalu berhenti pada `InvalidStateError` saat menyelesaikan animasi shimmer infinite — kegagalan yang sama terjadi di base. `tests/browser/now-playing-layout.ts` lolos 37 cek; probe `openProfileSwitcher` gagal juga di base, sementara tiga assertion yang disesuaikan di sini lolos.
- Dokumentasi: `docs/now-playing-parity.md` memetakan tiap elemen referensi ke implementasi Cadence, mencatat verifikasi, dan menyebut selisih yang disengaja — duplikasi transport saat itu sengaja mengikuti referensi (lalu disederhanakan ke satu bar di entri di atas), like/dislike voting tidak punya padanan (heart = favourite library, shuffle/repeat menempati slot terluar), dan artist/album bukan anchor link.

## `e2342c6` — feat(settings): enumerasi font sistem untuk font selector global

- Daftar font hard-coded diganti pemindaian langsung font yang terpasang. Host Tauri (`src-tauri/src/fonts.rs`, baru) membaca name table sfnt setiap font di direktori font platform — `%WINDIR%\Fonts` + `%LOCALAPPDATA%\Microsoft\Windows\Fonts` di Windows, empat direktori di macOS, dan `fc-list` dengan fallback pemindaian direktori di Linux — lewat `spawn_blocking` sehingga UI thread tidak terblokir. Format ttf/otf/ttc/otc, ID tipografis 16/17 didahulukan, nama Inggris diutamakan lewat `name_rank`, dengan batas ukuran/kedalaman file.
- ID font: `"system"`, `"monospace"`, atau nama family persis dari mesin. ID lama dimigrasi lewat `LEGACY_FONT_PRESETS`, dan `fontStack(id, target)` menghasilkan dua stack: `SYSTEM_FONT_STACK` untuk shell UI dan `LYRICS_DEFAULT_FONT_STACK` (Satoshi-led) untuk lirik. `applyFontFamily` menulis `--font`, `--blyrics-font-family`, dan `data-font-family`.
- `fontsStore` (baru) menyimpan hasil scan dengan `maxAgeMs`, mendukung pencarian, dan refresh saat window kembali fokus atau lewat tombol Refresh (dibatasi 30 detik). Settings → Appearance dan Studio Now Playing menampilkan seluruh family yang terpasang tanpa perubahan kode.
- Family yang tidak tersedia atau sudah dihapus tetap terpilih, dengan hint "“X” is not installed on this device. Cadence falls back to the system font." dan fallback stack yang aman; pilihan bertahan setelah restart karena tersimpan di settings store.
- Satoshi Variable (ITF Free Font License) dibundel beserta `NOTICE.txt` dan atribusi di `UPSTREAM.md`, supaya tipografi default lirik sama dengan Better Lyrics; shell tetap memakai font UI platform untuk `"system"`.
- Verifikasi: `npm run typecheck` lolos; `npm test -- --exclude tests/unit/_matasaburo_full.test.ts` **628/628**; `npm run build:web` lolos; audit UI lolos 86/86 lalu 38/38 termasuk `appearance-font-system-preset-stacks`, `appearance-font-satoshi-bundled`, dan `appearance-font-missing-stays-selected`. **Keterbatasan**: toolchain Rust tidak tersedia di environment ini sehingga `fonts.rs` hanya di-review dan belum pernah dikompilasi — dicatat di `docs/system-fonts.md`.

---

Branch: `feat/ui` (dibuat dari `main` @ `1615d5b`)
Tanggal: 2026-11-19 — 2026-11-21

## `0bdd36d` — feat(ui): MV sebagai background fullscreen Now Playing (early development)

- Video lokal (`.mp4/.webm/.mov/.m4v`) kini bisa jadi background full-bleed di balik UI Now Playing. Decode memakai `<video>` bawaan Chromium, selalu mute, dan tidak menambah dependency. Audio tetap memakai engine yang ada.
- Asosiasi video: sidecar otomatis `<base>-mv.*` didahulukan, lalu `<base>.*`, plus override manual per lagu lewat `trackSourceKey`. Sidecar video tidak lagi ikut terindeks sebagai lagu. MV aktif menggantikan background Kawarp/artwork (termasuk animated art), jadi hanya satu decoder video yang hidup.
- Posisi video mengikuti clock audio: seek, pause/resume, perubahan tab, dan playback rate. Video lebih pendek dari lagu di-loop; video lebih panjang berhenti bareng audio. Scrim gelap bisa diatur lewat setting `mvBackground.scrimOpacity` (default `0.45`), tanpa blur pada video.
- Toggle ada di dock fullscreen (tombol clapperboard) dan di Settings, memakai satu setting yang sama. File rusak/auto-detect gagal fallback ke background lama dengan satu toast per lagu.
- Verifikasi: `npm run typecheck`, `npm run build`, `cargo check` lolos. `npm test` 622 lolos dengan dua failure baseline (benchmark `smartShuffleBenchmark` dan lock `library.test.ts`). Harness browser `tests/browser/mv-background.ts` sudah ditambahkan tapi belum bisa dijalankan karena binary Chromium tidak tersedia (`spawn ...\chromium ENOENT`).

## `4889d60` — feat(ui): dropdown pilih file di lyrics dock (early development)

- Tombol pilih file di dock kini membuka dropdown berisi **Lyrics file** dan **Music video**, mengikuti pola popover tombol Save (satu tombol berisi ikon folder + chevron).
- Opsi **Music video** memanggil picker MV, menyimpan binding `local:<id>`, mengaktifkan background MV, lalu menampilkan toast. User tidak perlu membuka Settings hanya untuk mengganti/attach MV.
- Dropdown mengikuti pola popover dock yang ada: tertutup saat klik di luar, ikut expanded state toolbar fullscreen, dan tidak menimpa tombol Save.
- Harness `tests/browser/mv-background.ts` mendapat asersi untuk menu dua opsi dan binding dari dock. `npm run typecheck` dan `npm run build` lolos.

## Belum di-commit — unify tombol pilih file di lyrics dock

- Split button (folder + chevron terpisah) disatukan jadi satu tombol, supaya tidak ada dua kontrol berdampingan. Klik tombol membuka dropdown dua opsi seperti tombol Save.
- Test browser yang memakai `Open a lyrics file` kini masuk lewat dropdown (`Choose file` → **Lyrics file**). `npm run typecheck` dan `npm run build` lolos.

## `b271dc7` — fix(ui): match fullscreen header buttons to glass material

- Tombol di baris atas fullscreen (`.fs-mode-tabs`, `.fs-exit`, dan pill `.lyrics-tools`) sekarang memakai material glass yang sama dengan footer dan popover: `color-mix(in srgb, var(--bg-elevated) 58%, transparent)`, `backdrop-filter: blur(18px) saturate(1.3)`, border `var(--border)`, dan `box-shadow: var(--shadow-lg)`.
- State hover (`78%`) dan tab terpilih (`82%`) juga ikut glass, tidak lagi memakai `var(--surface-3)` yang solid.
- Playbar jendela utama (`.player-bar`) sengaja **tidak** diubah: masih solid `var(--chrome-surface)` dengan `border-top`, jadi glass ini khusus permukaan melayang di fullscreen.
- Verifikasi: `npm run build` lolos. Computed style background, border, dan shadow ketiga tombol identik dengan popover/footer. `backdropFilter` terbaca `none` di browser headless, tapi popover dan footer lama juga begitu — keterbatasan environment render, bukan CSS.

## `936348e` — Removed that one Linux artifact

- Menghapus artifact build `Cadence-7-linux.zip` (~95 MB) dari repository.

## `1f43597` — fix(ui): refine lyrics tools hover expansion and animation

- Toolbar lyrics Now Playing sekarang **expand saat hover**, bukan klik: trigger tetap di posisinya dan kontrol muncul di dalam pill yang sama. Klik pada trigger tidak lagi dipakai untuk toggle.
- Ada grace period `180ms` supaya pointer bisa menyeberang dari pill ke popover tanpa langsung collapse; popover yang terbuka dan fokus keyboard (`:focus-visible`) menahan pill tetap expanded, sedangkan klik mouse tidak.
- Animasi expand/collapse memakai satu permukaan: grid `0fr → 1fr` selama `300ms` (`--dur-pill`) untuk dua arah. `width → max-content` ditinggalkan karena Chromium meloncat langsung, dan `translateX` slide dihapus.
- Konten tetap **ter-clip** di tepi pill saat animasi (ada area invisible dekat tombol) sehingga tidak terlihat berantakan; `overflow: visible` hanya dinyalakan lewat class `has-popover` kalau ada popover dock yang terbuka.
- Audit browser (`animation-audit.ts`, `now-playing-layout.ts`) kini membuka toolbar lewat `hover` alih-alih klik; assertion yang ada tidak dilemahkan.
- Verifikasi: `npm run typecheck` dan `npm run build` lolos; `npm test` tidak berubah dari baseline (615 lolos, failure lama pada benchmark `smartShuffleBenchmark` dan lock `library.test.ts`). Sampling browser mengonfirmasi lebar pill naik `40 → 580px` dan turun lagi secara halus ~300ms, dengan popover tetap terlihat dan bisa diklik.

## `78cba44` — fix(ui): keep lyrics tools inside the inline bubble

- Toolbar lyrics yang terbuka tidak lagi memotong tombol di ujung kanan: `max-width` warisan `.lyrics-dock` dinonaktifkan di baris header dan batas lebar row diperlebar, sehingga `scrollWidth` pill sama dengan kontennya.
- Jarak antar grup dan tombol diperketat supaya semua kontrol tetap muat dalam satu baris tanpa tombol keluar dari bubble.
- Tinggi pill, wrapper, dan trigger kini sama persis `38px`, dengan tombol di dalamnya tetap tercentre; popover tetap jatuh ke bawah dan tidak keluar viewport.
- Verifikasi: `npm run typecheck`, `npm run build`, dan `npm test` statusnya tidak berubah dari commit sebelumnya (dua failure lama yang unrelated). Pemeriksaan browser: pill `w=547`, `h=38`, tombol terjauh `right=697` masih di dalam pill `right=706`.

## `5b56df9` — feat(ui): expand lyrics tools inline in fullscreen header

- Kontrol lyrics Now Playing sekarang jadi **satu baris di ujung kanan header**: tombol trigger tetap di posisinya, lalu toolbar dock-nya melebar ke kiri lewat transisi `max-width` + `opacity` + `translateX`. Tidak ada permukaan popup baru.
- `LyricsView` memasang satu instance `LyricsDock`: di header saat fullscreen, di footer saat windowed / studio preview. State `dockExpanded` di-reset saat mode berubah, dan playbar bawah tetap memakai hover visibility seperti sebelumnya.
- Popover dock (Source, Profile, Translate, dll.) kini jatuh ke bawah baris header, dan reservasi ruang header disesuaikan supaya judul tidak tertimpa saat toolbar terbuka.
- Area hover playbar fullscreen sekarang mencakup **seluruh lebar viewport** sampai tepi bawah, bukan hanya strip tengah. Pemeriksaan di browser (`http://localhost:4792/?v=5`) mengonfirmasi bar muncul dari ujung kiri/kanan dan tetap sembunyi saat pointer di area lirik.
- Audit browser diperbarui untuk membuka trigger terlebih dahulu sebelum memakai tombol dock, plus assertion baru `hover-full-width-edge-reveals-controls`; assertion lama tidak dilemahkan.
- Verifikasi: `npm run typecheck` dan `npm run build` lolos. `npm test` lolos 615/616 dengan dua kegagalan yang sudah ada sebelumnya (lock file DB di `library.test.ts` dan benchmark `smartShuffleBenchmark`); audit browser nyata masih terblokir karena binary Chromium tidak tersedia.

## `e41e7f6` — fix(ui): decouple title bar brand from sidebar

- Segmen brand titlebar memakai lebar tetap `256px` dan tidak lagi mengikuti `--sidebar-width`.
- Ikon dan tulisan **Cadence** di titlebar selalu tampil, walau sidebar dalam mode compact atau hover-expand.
- Aturan compact dan transisi yang menyelaraskan brand titlebar dengan sidebar dihapus.

## `760d5d9` — feat(ui): simplify sidebar header and tune compact tiles

- Tombol brand sidebar (logo + tulisan **Cadence**) dihapus. Navigasi Home tetap tersedia lewat item **Home**.
- Label **LISTEN** di bawah search bar dihapus, termasuk CSS `.nav-group` yang hanya dipakai label tersebut.
- Ukuran tile nav untuk jendela pendek (`@media (max-height: 720px)`) digedein sedikit: `min-height` `29px` → `31px`, `padding-block` `5px` → `6px`. Masih di bawah ukuran jendela normal (`34px` / `7px`).
- Audit keyboard: test yang sebelumnya menargetkan `.brand` dialihkan ke item nav **Home**, sehingga cakupan test tetap ada.

## `2d984e2` feat(ui): rename Listen Now heading to Home and add changelog

- Menambahkan dan commit CHANGELOG ini beserta isinya.
- Judul halaman Home diubah dari **Listen Now** menjadi **Home** (`HomeView.tsx`), termasuk komentar section CSS-nya.

## Perubahan pada commit ini — feat(ui): animate Now Playing background from player bar

- Background fullscreen Now Playing (`.kawarp-bg` untuk mode *fluid*, `.np-bg` untuk mode lain) ikut naik penuh dari bawah (`translateY(100%) → 0`) berbarengan dengan artwork, judul, dan transport saat masuk fullscreen.
- Saat keluar fullscreen, node background aslinya di-pin ke rect lama lalu turun (`translateY(0) → 100%`). Kalau `LyricsView` ikut unmount, node dipindahkan sementara ke `body` dan dibuang setelah animasi — canvas shader tetap hidup selama transisi, bukan diganti snapshot.
- Kedua arah memakai satu jalur WAAPI dengan id `player-background-handoff`, durasi `MOTION_DURATION_MS.scene` (300ms / `--dur-scene`), dan easing `MOTION_EASING.settle`; animasi turunan `view-in` / `fs-in` tidak diubah.
- `.lyrics-view.is-fullscreen` diberi warna dasar `#05050a` supaya area yang belum tertutup layer yang masih naik tidak menampilkan app di belakangnya.
- Audit animasi browser mendapat assertion masuk dan keluar untuk `player-background-handoff`; assertion yang sudah ada tidak dilemahkan.

## `f3a4ce0` — fix(ui): compact and frost Now Playing footer bars

- `.lyrics-dock` diperkecil sekitar sepertiga: variabel `--dock-control-size` (`clamp(26px, 2.9cqh, 38px)`) menggantikan `min-height` tombol bawaan `~38px`, padding vertikal `~13px → ~8px` per sisi, dan ikon dock mengikuti ukuran tombol. Di viewport 900px tinggi bar `~65px → ~44px`.
- `.lyrics-dock` dan `.fs-controls` tidak lagi memakai isian solid `var(--bg-elevated)`: keduanya jadi `color-mix(in srgb, var(--bg-elevated) 58%, transparent)` dengan `backdrop-filter: blur(18px) saturate(1.3)` (plus prefiks `-webkit-`), supaya shader/artwork di belakang tetap terbaca.
- Warna dasar `#05050a` di `.lyrics-view.is-fullscreen` dari commit sebelumnya tetap dipertahankan — itu hanya menutup area selagi layer background masih naik, bukan mengganti background Now Playing.
- Mode panel (`.fs-controls.is-panel`) sengaja tidak disentuh: tetap transparan tanpa blur sesuai perilaku sebelumnya.

## `884a22d` — feat(ui): animate Lyrics On/Off tab switch in Now Playing

- Perpindahan tab **Lyrics On / Lyrics Off** di fullscreen tidak lagi polos: artwork, judul, dan transport diukur sebelum commit React lalu dianimasikan dari posisi lama ke slot baru (FLIP via WAAPI), memakai id `lyrics-mode-artwork-handoff`, `lyrics-mode-metadata-handoff`, dan `lyrics-mode-transport-handoff` dengan durasi `MOTION_DURATION_MS.scene` (300ms) serta easing `MOTION_EASING.settle`.
- Judul diberi jeda 40ms supaya artwork/transport memimpin gerakan dan teks menyusul; node asli yang dipakai, jadi cover dissolve dan state hover tetap hidup.
- Lirik tidak di-unmount saat mode berubah: hanya paint-nya yang fade + geser 12px. Keluar memakai `MOTION_DURATION_MS.fast` (120ms, ease-in) dengan `visibility` dipin sementara agar fade tidak terpotong oleh `.lyrics-body.is-hidden`; masuk memakai `MOTION_DURATION_MS.surface` (180ms, ease-out, delay 60ms) dengan id `lyrics-mode-body`.
- Animasi dibatalkan otomatis lewat `finishMotion` saat selesai, resize, pergantian tab cepat, atau reduced motion; inline style dikembalikan ke CSS setelahnya. Komponen baru `LyricsModeMotion.tsx` hanya membungkus children, tidak menambah DOM node.
- Studio preview dan transisi masuk/keluar fullscreen tidak tersentuh — keduanya punya jalur animasi sendiri.

## `ddf785e` — fix(ui): keep Home album rotation stable until daily or manual refresh

- Akar masalah: `HomeView` memilih 10 album dengan `shuffle(unique)` memakai `Math.random` saat mount. Karena `App.tsx` mengganti `key` `.content-scroll` tiap pindah route, Home di-unmount/remount dan **Featured album** plus **Explore your albums** ikut teracak ulang.
- Seleksi dipindah ke helper murni `homeSelection.ts`: dedup By `album.name` (sama seperti sebelumnya), Fisher–Yates dengan RNG ber-seed mulberry32, lalu `slice(0, 10)`. Seed yang sama selalu menghasilkan urutan yang sama, jadi nav bolak-balik tidak mengubah apa pun.
- Seed harian berasal dari hash FNV-1a atas kunci tanggal lokal `YYYY-MM-DD`, sehingga rotasi berganti otomatis tiap hari tanpa perlu write pengaturan saat tengah malam.
- Tombol **Refresh featured albums** ditambahkan di Settings → Library (dekat *Rescan now*). Tombol menyimpan seed acak 32-bit + hari pembuatannya lewat `useSettings.patch`, lalu toast; seed manual hanya berlaku di hari itu, besok kembali ke seed tanggal.
- Field `AppSettings.home` (`featuredSeed`, `featuredSeedDay`) ditambahkan ke default dan dinormalisasi saat load/patch (seed harus finite, day key `YYYY-MM-DD`), jadi file settings lama atau hasil edit manual tidak bikin crash. Home menunggu settings termuat sebelum pick pertama agar seed manual yang tersimpan tidak memicu shuffle ulang saat startup.
- Shelf lain yang bergantung pada waktu (`topTracks`, `onRepeat`, `rediscover`) sengaja tidak disentuh; scope perubahan hanya dua shelf album.

## `b5f54f8` — feat(ui): add General settings section for featured refresh

- Tab **General** baru ditambahkan di `SettingsView` (setelah **Appearance**), dengan `SettingsSection = "general"` di `uiStore`. Default buka Settings sengaja tetap **Appearance** supaya perilaku cold-start tidak berubah.
- Tombol **Refresh featured albums** dipindah dari Settings → Library ke Settings → General (`data-testid="settings-refresh-featured"` tetap dipakai). Logika seed, toast, dan penanganan error tidak berubah; Library kembali hanya berisi folder, rescan, dan Decode Tester.
- Section General memakai styling `.settings-section` / `.heading-actions` / `.muted` yang sudah ada, tanpa CSS baru. Konten Appearance, Lyrics, Library, dan About tidak disentuh.
- Assertion daftar tab di `tests/browser/run-app.mjs` diperbarui menjadi `Appearance, General, Lyrics, Library, Playback, Cache, About`. Assertion lama lainnya tetap utuh, termasuk posisi **Reset all** di About dan **Replay onboarding** di Appearance.

## `6e9672d` — refactor: remove Fetch All Lyrics feature

- Fitur **✨ FETCH ALL LYRICS ✨** dihapus penuh: engine job (`fetchAllCore.ts`), klaster duplikat (`recordingIdentity.ts`), store renderer, komponen Settings/Sidebar, dan suite test khusus tidak ada lagi. Tombol, panel progres, indikator sidebar, serta teks onboarding yang menyebutnya ikut hilang.
- Bridge Tauri tidak lagi membuat/mengembalikan job, memanggil `restore()`/`flush()`, atau mengekspos `bridge.lyrics.fetchAll`; `BootstrapPayload`, `cmd_bootstrap`, dan `cmd_write_user_json` tidak lagi membawa `lyricsFetchJob`. File `lyrics-fetch-job.json` lama sengaja dibiarkan di disk tanpa migrasi.
- `assessTrack`/`shareRecordingResult` dan tipe-tipe job dihapus, tetapi mekanisme yang dipakai bersama tetap ada: `ConcurrencyLimiter` + `providerRequests`, `shareInFlight`, coverage cache (`queriedModules`/`enabledKeys`), `notFoundCooldownDays`, provider order, history, dan `cmd_write_user_json` generik.
- Autofetch tetap berjalan seperti biasa; hanya panggilan `promote()` ke job yang sudah tidak ada yang dicabut. Onboarding sekarang 4 langkah (Welcome → Library → Preferences → Ready), clamp step di `settingsCore.ts` jadi `3`, dan fixture/test browser mengikuti.
- CSS khusus fitur (`.fetch-*`, `@keyframes count-in`, `.onboarding-stats`, `.onboarding-actions-inline`) dan selector `.fetch-panel` di `MarqueeText` dibersihkan. Dokumentasi arsitektur dipangkas menjadi catatan Autofetch + Onboarding.

## `eb82f79` — feat(ui): lead Settings with General and align action buttons

- Tab Settings sekarang urutannya **General → Appearance → Lyrics → Library → Playback → Cache → About**; **General** juga jadi section default saat membuka Settings (`uiStore.settingsSection`). Sebelumnya General nomor 2 dan default tetap Appearance.
- Tombol **Replay Onboarding** (Appearance) dan **Customize** (Now Playing) yang sebelumnya cuma teks polos sekarang memakai `.ghost-button setting-action`, mengikuti gaya tombol **Restore default settings**: persegi panjang dengan background/border dan hover.
- Di About, **Clear lyrics cache** tidak lagi berdiri sendiri di tengah. Sekarang memakai `.setting-row` seperti **Restore default settings**: label + deskripsi di kiri, tombol `ghost-button danger setting-action` di kanan. Teks, konfirmasi, dan logika clear tidak berubah; Reset all tetap elemen terakhir di About.
- Assertion urutan tab di `tests/browser/run-app.mjs` disesuaikan. `provider-identity.ts` sekarang mengklik tab Appearance secara eksplisit setelah reload sebelum memeriksa font, karena default sudah bergeser ke General. Assertion lain tidak dilemahkan.

## `ac9f6a0` — ci: add Linux AppImage and deb build workflow

- Menambahkan `.github/workflows/build-linux.yml` sebagai pasangan `build-windows.yml`: jalan manual lewat **workflow_dispatch** (input `stage`, default `7` dari `.github/stage-build.txt`) dan otomatis saat push ke `feat/ui` yang menyentuh workflow ini atau `stage-build.txt`.
- Job berjalan di `ubuntu-latest`: Node 22 + Rust stable + `rust-cache`, install dependensi Tauri Linux (`webkit2gtk-4.1`, `appindicator3`, `librsvg2`, `patchelf`, dll), lalu `npm run typecheck` dan `npm run package:linux` (`tauri build --bundles appimage,deb`).
- Artefak di-upload sebagai `Cadence-<stage>-linux`, berisi `.AppImage`, `.deb`, binary `cadence`, dan `SHA256SUMS`. Tidak ada commit balik ke branch seperti di workflow Windows.

## `5132bf6` — feat(ui): add floating Home shelf scroll controls

- Tombol `<` / `>` untuk shelf horizontal Home tidak lagi duduk di heading, melainkan **melayang di ujung kiri/kanan viewport artwork**. Keduanya sejajar dengan tengah cover, memakai background gelap transparan + blur + shadow, dan otomatis hilang saat shelf sudah berada di ujung scroll.
- Satu klik menggeser **dua artwork**: jarak dihitung dari kartu pertama ke kartu ketiga supaya gap ikut terhitung; fallback memakai dua kali langkah kartu bila kartu kurang dari tiga. `prefersReducedMotion()` tetap dipakai untuk memilih `smooth` atau `auto`.
- Track dibungkus `.home-shelf-viewport` sebagai anchor overlay. Ref viewport milik `HomeTrackShelf` disambung lewat callback ref, jadi menu track tidak putus; struktur `.card-grid.home-shelf-track` yang dipakai audit stagger tidak diubah.
- Versi tombol di heading (commit `8516259`) sudah direvert lebih dulu lewat `f793d39`; implementasi ini menggantikannya dengan posisi floating sesuai espek.

## `c11501b` — fix(ui): dismiss lyrics dock popovers outside the dock

- Popover di lyrics dock Now Playing (**Source**, **Profile**, **Translate**, **Save**, **Regenerate**) sekarang auto-hide saat ada `pointerdown` di luar area dock. Klik di dalam popover tidak menutupnya, dan klik luar langsung menutup semua popover yang sedang terbuka.
- Trigger popover kini memakai helper `closePopovers` / `togglePanel` / `toggleLanguage` / `toggleSave` / `toggleRegenerate`, sehingga membuka satu popover menutup popover lain yang masih terbuka. Klik tombol yang sama tetap berfungsi sebagai toggle tutup.
- Row aksi (pilih source, profile, hasil pencarian, dan navigasi Search ↔ Sources) juga ikut menutup popover lewat helper yang sama. Animasi presence `pop-in` / `pop-out` tidak diubah.

## `93f257b` — feat(ui): scroll Home shelves by viewport width

- Scroll Home shelf sekarang bergerak **satu layar penuh** per klik, bukan dua kartu tetap. Langkahnya `node.clientWidth`, jadi mengikuti lebar jendela: kalau yang terlihat 5,5 artwork, gesernya juga 5,5 artwork.
- Helper `scrollByCards` diganti `scrollByPage`; perhitungan jarak dari kartu pertama/ketiga dibuang. Perilaku ujung scroll dan `prefersReducedMotion()` tidak berubah, begitu juga posisi tombol floating dan ref viewport track.
- Entry `5132bf6` tetap mencatat perilaku dua kartu pada commit itu; `93f257b` menggantikannya di HEAD.

## `06e3373` - feat(ui): unify Now Playing footer glass and icon-only lyrics dock

- Dua pill kaca (`.fs-controls` + `.lyrics-dock`) diganti jadi **satu permukaan kaca `.lyrics-footer` selebar viewport**. Kedua bar tetap mempertahankan posisi dan ukuran relatifnya, tapi background/border/radius individualnya dihapus — glass kini milik strip penuh tersebut.
- Popover dock di-anchor ke **footer** (bukan dock), jadi muncul 10px di atas seluruh strip dan tetap nempel ke tombol masing-masing (kiri untuk Source/Profile/Translate, kanan untuk Save/Regenerate). `z-index`-nya dinaikkan supaya berada di atas playbar.
- Strip kaca ikut hide/show bersama kontrol lewat kelas `.is-concealed`; kalau ada popover yang terbuka, strip tetap nyala (pinned).
- Enam trigger dock (Source, Profile, Translate, Romanize, Regenerate, Save) jadi **icon-only** lewat modifier `.dock-button--icon`, dengan `title` + `aria-label` (Romanize juga `aria-pressed`). Ikon yang kurang nyambung diganti: `Sparkles` → `ListMusic`, `LayoutGrid` → `Palette`, `Wand2` → `Type`.
- Satu selector di `tests/browser/audit-ui.mjs` disesuaikan ke `button[title="Lyrics source"]`; assertion yang ada tidak dilemahkan.

## `4cdf617` — feat(ui): mirror home playbar in fullscreen Now Playing

- Bar fullscreen sekarang memakai tiga zona persis seperti playbar Home: `.player-track` (thumbnail + judul/artis + Like) di kiri, `.player-center` (transport di atas seek row) di tengah, dan `.player-right` (volume + Queue + Mini player) di kanan. Satu-satunya yang beda tetap background dinamis yang live.
- Artwork dan metadata di footer adalah duplikat dekoratif: `PlaybackArtwork shared={false}` dan tanpa `data-player-part`, supaya hanya artwork + judul hero di badan view yang ikut handoff. Slot handoff footer tetap satu-satunya di `.transport`.
- Tombol **Now Playing** sengaja tidak ditambahkan di footer supaya assertion `single-fullscreen-button-in-fullscreen` tetap lolos; Queue dan Mini player tetap tersedia di kanan.
- `TransportButtons` tidak diekstrak — shuffle/repeat tetap bersama transport seperti di Home.
- `tests/browser/run-app.mjs`: assertion lama `transportLeft` / `trackCentre` / `rightModes` diganti cek struktur baru `trackLeft` / `transportCentre` / `rightTools` (termasuk ketiadaan slot handoff duplikat dan tombol Now Playing kedua). Assertion lain tidak dilemahkan.
- Grid CSS memakai `minmax(0, 1fr) clamp(248px, 30vw, 400px) minmax(0, 1fr)` dengan lebar volume mengikuti `vw`, bukan `cqi` (container query tidak terpakai di sini), dan zona ditumpuk saat lebar `< 900px`.

## Verifikasi

- `4cdf617`: `npm run typecheck` dan `npm run build` lolos. `npm test`: 615/616 lolos; dua kegagalan yang sudah ada tetap ada (DB lock `library.test.ts` di Windows dan threshold `smartShuffleBenchmark.test.ts`), tidak ada kegagalan baru. Di browser harness (setelah rebuild): fullscreen terbuka, kolom terukur `164.264px 283.458px 164.278px`, semua cek `fsParts` baru true, dan satu-satunya `data-player-part` di footer adalah `transport`. Audit `npm run test:animation` masih gagal sebelum eksekusi karena binary Chromium `...\AppData\Local\Temp\chromium` tidak ada (ENOENT).
- `f3a4ce0`: `npm run build` lolos (CSS-only); sudah dicek visual di `npm run dev`.
- `884a22d`: `npm run typecheck` dan `npm run build` lolos; sudah dicek visual di `npm run dev`.
- `ddf785e`: `npm run typecheck` dan `npm run build` lolos; `tests/unit/homeSelection.test.ts` (5 test) dan 3 test normalisasi settings baru lolos.
- `b5f54f8`: `npm run typecheck` dan `npm run build` lolos; `tests/unit/homeSelection.test.ts` + `tests/unit/settings.test.ts` (31 test) lolos.
- `6e9672d`: `npm run typecheck`, `npm run build`, dan `cargo check --manifest-path src-tauri/Cargo.toml` lolos; 61 test targeted (`lyricsAutomationStores`, `settings`, `lyricsAutofetch`, `lyricsAudit`) lolos.
- `eb82f79`: `npm run typecheck` dan `npm run build` lolos. Perubahan hanya markup/kelas tombol dan urutan tab; assertion browser yang bergantung pada urutan/default disesuaikan, tidak dilemahkan.
- `ac9f6a0`: YAML workflow divalidasi lokal dengan PyYAML. Build Linux belum dijalankan lokal (tapi akan berjalan di runner `ubuntu-latest` saat workflow ini di-push).
- `5132bf6`: `npm run typecheck` dan `npm run build` lolos. Di browser harness, tombol berada di edge viewport dan satu klik menggeser `320px` (dua kartu `148px` + dua gap `12px`).
- `c11501b`: `npm run typecheck` dan `npm run build` lolos. Di browser harness: klik di dalam popover tidak menutup, klik di luar menutup, pindah trigger menutup popover lama, dan klik luar berikutnya mengosongkan semua popover.
- `93f257b`: `npm run typecheck` dan `npm run build` lolos. Di browser harness dengan viewport shelf `708px`, satu klik menggeser tepat `708px`.
- `06e3373`: `npm run typecheck` dan `npm run build` lolos. Di browser harness: footer selebar viewport (800px), glass aktif saat hover dan tetap pinned saat popover terbuka, kelima popover 10px di atas strip serta ter-align ke trigger, outside-click menutup semua, dan nol teks pada tombol dock.
- `npm run typecheck` lolos.
- `npm run build` lolos.
- `npm test`: 615/616 test lolos. Dua kegagalan yang sudah ada sebelum perubahan ini tetap ada (file DB terkunci di Windows saat cleanup `library.test.ts` dan threshold benchmark Smart Shuffle); `_matasaburo_full.test.ts` lolos pada run ini. Tidak ada kegagalan baru dari perubahan ini — total test turun dari 630 karena suite `lyricsFetchAll.test.ts` (14 test) ikut dihapus bersama fiturnya.
- Audit browser (`npm run test:animation`, juga `npm run test:ui`) masih gagal sebelum eksekusi: `@sparticuz/chromium` mengembalikan path `...\AppData\Local\Temp\chromium` tanpa `.exe`, sehingga puppeteer gagal `spawn ... ENOENT` di Windows. Untuk `884a22d`, audit dijalankan lewat salinan sementara yang memakai Chrome lokal: keempat id `lyrics-mode-*` terdeteksi saat masuk maupun keluar mode. Salinan tersebut sudah dihapus; test asli tidak diubah.

> Dua file schema yang sudah modified sebelum perubahan ini tidak masuk ke commit mana pun.

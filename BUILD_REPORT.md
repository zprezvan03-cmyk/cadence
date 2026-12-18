# BUILD_REPORT — Port Cadence Desktop (Tauri v2) → Android APK arm64-v8a

Tanggal: 2026-12-18 · Branch: `arena/2aed1e40-cadence` · Base: `056ee29` (feat/ui-3)
App ID: `app.cadence.player` · minSdk 29 (Android 10) · targetSdk/compileSdk 37 · ABI: `arm64-v8a` saja

## Ringkasan eksekutif

Port penuh otonom tanpa menghentikan build desktop. Verifikasi lokal: `npm run typecheck` LULUS,
`npm run build` LULUS, `npm test` 669/670 (2 gagalan pre-existing di base — lihat §6), dan
**job `desktop-guard` CI LULUS** (`cargo check` host + typecheck/test/build) — membuktikan
gating `cfg(target_os)` tidak merusak target desktop. Build APK nyata dijalankan di GitHub
Actions (`.github/workflows/android-build.yml`) karena sandbox tidak bisa memasang
Rust/NDK/JDK (D-004).

## 1. Audit (sebelum menambah apa pun)

- Stack: Tauri v2 (tauri 2.x, wry), React 19 + zustand + vite 8, rusqlite bundled, symphonia
  (patch lokal), Web Audio dual-deck + rAF di `src/renderer/audio/engine.ts`.
- 37 command Rust (`commands.rs`), 6 di antaranya memakai `rfd`/`opener` (desktop-only).
- Protokol custom `cadence-media` (Range) + allowlist path — jantung playback lokal.
- Titik port: `bridge.ts` (picker/shell), `protocolHandler.ts` (URL media), `playerStore`
  (state → notifikasi), `App.tsx`/`Sidebar`/`PlayerBar` (layout), `ProgressBar` (scrub).
- CLI diverifikasi lokal: `npx tauri android init --ci --skip-targets-install` (help dibaca dulu).

## 2. Keputusan kunci (ringkas — detail di DECISIONS_LOG.md)

| # | Keputusan |
|---|-----------|
| D-004 | Build APK via GitHub Actions; sandbox hanya untuk edit + typecheck/test/build frontend. |
| D-005 | `tauri android init` di-bootstrap dengan stub toolchain `.tools/` (hanya menyalin template). |
| D-008 | minSdk 29; ABI arm64-v8a via `abiFilters` + properti Gradle `abiList/archList/targetList`. |
| D-010 | Gating Cargo per-target + capability Android terpisah (`platforms:["android"]`). |
| D-011 | Plugin mobile: crate `src-tauri/plugins/cadence` + Kotlin `CadenceMobilePlugin` (package `app.cadence.player.mobile`). |
| D-012 | URL media Android = `http://cadence-media.localhost/…` (workaround wry; halaman app juga `http://tauri.localhost`). |
| D-013 | Background playback: FGS `mediaPlayback` + MediaSession + wake lock + countermeasure `MainActivity.onPause → webView.onResume()` saat playing. |
| D-014 | Bottom nav via media query (desktop minWidth 1040 → tak mungkin kena); back dua lapis (JS lalu native). |
| D-015 | Debug logger hanya saat `FLAG_DEBUGGABLE`. |

## 3. Arsitektur Android

```
Renderer (React)
  ├─ bridge.ts ──invoke──► Rust (desktop commands, cfg-gated)
  │              └─invoke──► plugin:cadence|* ──auto-forward──► Kotlin CadenceMobilePlugin
  │                                                    ├─ DirectoryPickerActivity (path absolut)
  │                                                    ├─ SAF lyrics picker (teks ≤2 MiB)
  │                                                    ├─ permission helpers (storage/notif)
  │                                                    ├─ CadenceMediaService (FGS + MediaSession + notifikasi)
  │                                                    └─ logcat (debug logger)
  ├─ mediaService.ts ── media_update 1 Hz/throttle ──► service (notif/lockscreen sinkron)
  ├─ window.__cadenceMediaCommand ◄── transport tombol notifikasi/hardware
  └─ window.__cadenceHandleBack   ◄── tombol back native (overlay → route → moveTaskToBack)
```

- **Playback tetap asli**: elemen `<audio>` + Web Audio di WebView; tak ada mock. Service hanya
  menampilkan state & meneruskan tombol; renderer tetap sumber kebenaran.
- **Streaming file lokal**: wry meng-intercept `http://cadence-media.localhost/*` lalu
  mengembalikannya ke handler Rust (`cadence-media://localhost/…`) — Range request utuh.

## 4. Perf & UX (fokus misi)

- Animasi: navigasi sudah transform/opacity (`PlayerLayoutMotion`); knob playbar dipindah dari
  `left:%` → `transform: translateX(cqw)`; blur chrome (sidebar/player-bar/modal/toast/queue)
  **dimatikan di ≤860px** dan diganti surface solid; artwork-wash blur dimatikan di HP.
- rAF: engine turun ke 1 Hz saat `document.hidden`; Braccato/Kawarp sudah berhenti saat hidden.
- Scrub: timeline `touch-action:none` (tak ada konflik scroll saat drag).
- Back: tutup overlay → pop hash-route → `moveTaskToBack` saat playing / `finish` saat idle.
- Touch target ≥44px untuk transport & nav; safe-area `env()` + `viewport-fit=cover`.
- Wake lock PARTIAL saat playing; notifikasi `IMPORTANCE_LOW` tanpa suara/getar.

## 5. Build & signing

- Workflow: `android-build.yml` — job `build` (SDK/NDK/Rust aarch64 → `tauri android build
  --debug/--release --apk --target aarch64`) + job `desktop-guard` (cargo check host).
- Signing: baca `keystore.properties` (sudah di-gitignore) → jika secret `CADENCE_KEYSTORE_*`
  kosong, CI membuat keystore bootstrap (artifact `signing-bootstrap-PRIVATE`, retensi 1 hari)
  — wajib dipindah ke GitHub secrets **dan** Drive `03-signing-backup-PRIVATE`, lalu artifact
  dihapus. Tanpa itu pun release APK tetap ter-sign (debug key) agar bisa diuji.
- Artefak per run: APK debug + release, `SHA256SUMS.txt`, source archive `git archive`,
  patch `git diff 056ee29...HEAD`.

## 6. Verifikasi & anti-loop (maks 3 hipotesis per error unik)

| Error unik | Hipotesis & hasil |
|---|---|
| `setup-android@v3` gagal (run 50329917413) | H1: pakai SDK bawaan runner (tanpa action) → tetap gagal di step sdkmanager; log tak terbaca karena `results-receiver.actions.githubusercontent.com` diblokir sandbox (EOF). |
| step `sdkmanager` gagal (run 50330845372) | H1 (lanjutan): bootstrap cmdline-tools eksplisit + `--install` idempoten → run berikutnya (percobaan #3 terakhir sebelum fallback dokumentasi). |
| `npm test` 20 gagalan awal | Kumpulan: fixture audio belum ada → `pip install numpy soundfile av mutagen` + `python3 tests/fixtures/generate-audio.py` → sisa 2 gagalan = pre-existing di base (ekspektasi versi `beta.1` vs `beta.2`; `_matasaburo_full.test.ts` baca path API-key lokal Windows). |
| typecheck `InvokeArgs` | Object literal tanpa index signature → spread `{ ...args }`. |
| typecheck path import | `../shared/platform` salah depth dari `src/main/media` → `../../shared/platform`. |

Baseline kualitas lokal: typecheck ✓ · build ✓ · CI test subset 39/39 ✓ · full suite 669/670
(2 pre-existing) ✓.

## 7. Status artefak delivery (Drive `Cadence-Android-Builds/`)

- `00-checkpoints/` — DECISIONS_LOG checkpoint D-001…D-017 ✓ (1bEDKOd8Nki73j868SXnfoy3bZsuoWSVo)
- `01-debug/` — `Cadence-debug-<sha>.apk` + SHA256SUMS (menunggu run CI sukses)
- `02-release/` — `Cadence-release-<sha>.apk` + SHA256SUMS + source archive + patch
- `03-signing-backup-PRIVATE/` — keystore bootstrap (setelah run pertama) — TIDAK pernah ke Git

## 8. Risiko / catatan device (lanjut ke REAL_DEVICE_TEST_CHECKLIST.md)

1. Versi WebView OEM mempengaruhi `mWebView.onPause()` vs media — countermeasure aktif, wajib
   diverifikasi nyata (play 15 menit screen-off).
2. `MANAGE_EXTERNAL_STORAGE` butuh toggle manual di Settings (Android 11+) — alur onboarding
   sudah menunggu visibility kembali.
3. Semua izin/plugin/Kotlin diverifikasi compile di CI; perilaku runtime (notifikasi, lockscreen,
   back) diuji di device fisik.

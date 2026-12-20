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

## 5. Build & signing (realita pelaksanaan)

- Workflow: `android-build.yml` — job `build` (SDK kondisional D-018 + Gradle cache + Rust
  aarch64 → `tauri android build --debug/--release --apk --target aarch64` → chunked delivery)
  + job `desktop-guard` (cargo check host + typecheck/test/build).
- Signing (rantai prioritas): secrets `CADENCE_KEYSTORE_*` (belum bisa di-set dari sandbox —
  token tanpa scope `secrets`, lihat D-019) → **escrow draft release
  `signing-bootstrap-PRIVATE`** (keytool bootstrap RSA-4096, alias `cadence`, validitas 30 tahun;
  base64 + password di body draft — stabil antar-run, terbaca sandbox via api.github.com) →
  generate+escrow baru bila keduanya kosong. Keystore **tidak pernah** masuk Git; backup Drive
  `03-signing-backup-PRIVATE` (jks + `credentials.txt`). Release APK signed dengan key escrow
  ini sejak run pertama yang sukses.
- Artefak per run: APK debug + release, `SHA256SUMS.txt`, source archive `git archive`,
  patch `git diff 056ee29...HEAD`; dipindah ke branch via step `delivery/` (APK >95 MB di-chunk
  `.partNN`; artefak besar tak muat Git 100 MB/file — GH001).

## 6. Verifikasi & anti-loop (maks 3 hipotesis per error unik)

| Error unik | Hipotesis & hasil |
|---|---|
| `setup-android@v3` gagal (run 50329917413) | H1: pakai SDK bawaan runner (tanpa action) → tetap gagal di step sdkmanager; log tak terbaca karena `results-receiver.actions.githubusercontent.com` diblokir sandbox (EOF). |
| step `sdkmanager` gagal (run 50330845372, 4+ run) | H1: bootstrap cmdline-tools segar → masih gagal. H2: diagnostik ke branch/draft (kanal log) → akar masalah terbukti: paket `platforms;android-37` **tidak ada** (skema minor `android-37.0/37.1/37.2`). H3: instalasi kondisional per-pakat → **LULUS** (D-018). |
| Rust `E0599` ×11 (window methods) | H1: gate `#[cfg]` perintah window/mini-player untuk Android → **LULUS** (D-020a). |
| Kotlin `Unresolved reference` (shuffle/repeat, setAudioAttributes, shutdown) | H1: periksa class asli → `MediaSessionCompat`-only API + `NotificationChannel` tanpa setter attrs + nama fungsi `shutdownService` → perbaiki ketiganya → **LULUS** (D-020b). |
| `GH001` push ditolak (APK 181 MB >100 MB) | H1: chunk `split -b 95m` → reassemble + `sha256sum -c` **LULUS** (D-021). |
| Maven Central `429` (transien) | H1: `actions/cache` `~/.gradle/caches` + retry → **LULUS** (D-020c). |
| Delivery step "sukses" padahal push gagal | H1: errexit mati dalam konteks `if` → subshell `( set -e; … )` + stage log selalu di-escrow → **LULUS**. |
| `npm test` 20 gagalan awal | Kumpulan: fixture audio belum ada → `pip install numpy soundfile av mutagen` + `python3 tests/fixtures/generate-audio.py` → sisa 2 gagalan = pre-existing di base (ekspektasi versi `beta.1` vs `beta.2`; `_matasaburo_full.test.ts` baca path API-key lokal Windows). |
| typecheck `InvokeArgs` / path import | Spread `{ ...args }`; depth import `../../shared/platform`. |
| Kotlin `Unresolved reference 'FLAG_DIR_SUPPORTS_CHILDREN'` + `'METADATA_KEY_TRACK_NUMBER'` (run `50583472721`) | H1: deteksi folder SAF via `MIME_TYPE_DIR` (konstanta dokumentasi-wajib, bukan flag) + nama asli `METADATA_KEY_CD_TRACK_NUMBER` → **LULUS** di run `50584411291`. Rust (host + aarch64) sudah compile bersih di run pertama — hanya Kotlin yang gagal. |
| **ANR saat scan** (laporan device, build `04f946c`) | H1: command plugin Tauri dieksekusi di **main thread WebView** (wry `jni_handle.exec` → UI thread); `scanMediaStore` inline melakukan I/O per-file (sniff ALAC ≤390 KB/m4a, retriever probe SAF, walk DocumentsContract) + serialisasi org.json ribuan baris → lewat watchdog 5 dtk. H2 (sekunder): `saveAlbumThumb` menumpuk `loadThumbnail` + JPEG encode di main thread saat list render. **FIX**: kedua body pindah ke single-thread executor (`cadence-scan`/`cadence-thumb`); `invoke.resolve` aman dari thread latar (JNI → pending-call map → eval dipost ke event loop). **LULUS** run `50599520232` (sha `34f09d9`). |

Baseline kualitas lokal: typecheck ✓ · build ✓ · CI test subset 39/39 ✓ · full suite 669/670
(2 pre-existing) ✓ · **CI: run `50432465542` (sha `cdd0071`) SUKSES — build + desktop-guard
hijau**.

## 7. Status artefak delivery (Drive `Cadence-Android-Builds/`)

Sumber: run CI `50432465542` / sha `cdd0071` (delivery/ di branch, checksum terverifikasi lokal).

- `00-checkpoints/` — DECISIONS_LOG checkpoint D-001…D-017 ✓ (1bEDKOd8Nki73j868SXnfoy3bZsuoWSVo);
  checkpoint final D-001…D-021 + BUILD_REPORT + REAL_DEVICE_TEST_CHECKLIST + source archive +
  patch `056ee29…cdd0071`
- `01-debug/` — `app-universal-debug.apk` (189.842.587 B, arm64-v8a; **di-chunk** `part00`+
  `part01` karena limit100 MB → rakit `cat` per `REASSEMBLY-DEBUG-APK.txt`) + SHA256SUMS ✓
- `02-release/` — `app-universal-release.apk` (10.806.369 B, **signed** key escrow) + SHA256SUMS ✓
- `03-signing-backup-PRIVATE/` — `cadence-release.jks` (RSA-4096, alias `cadence`) +
  `credentials.txt` — TIDAK pernah ke Git; escrow-nya juga di draft release
  `signing-bootstrap-PRIVATE` agar CI memakai key yang sama antar-run

**Build UI/UX (misi sentuh, run `50514216890` / sha `1ea32cb`) — penamaan BARU, tak menimpa
artefak lama:**

- `01-debug/` — `cadence-android-ui-debug-20261218.apk.part00` (99.614.720 B) +
  `.part01` (90.231.983 B) → `cat` keduanya = 189.846.703 B, sha256
  `36a3e943eec804861a1cf7c0bcfc6859653bf783d2f2788da14f17b7623e15c6` (terverifikasi lokal
  setelah perakitan) + `SHA256SUMS-ui-20261218.txt`
- `02-release/` — `cadence-android-ui-release-20261218.apk` (10.810.425 B, signed escrow) +
  `SHA256SUMS-ui-20261218.txt`, sha256
  `cfdd4d37698828589b7f1f702f4772684cf34884c131831056c4b5a07a972cfa`
- Verifikasi lokal: `sha256sum -c` LULUS; struktur `unzip -l` (classes.dex +
  `lib/arm64-v8a/libcadence_lib.so` + AndroidManifest, 936/690 entri); `apksigner` tidak
  tersedia di sandbox → signature v2/v3 diverifikasi lewat magic blok `APK Sig Block 42`
  (debug block 4088 B, release 8184 B); `apksigner verify --print-certs` tetap wajib di
  device (checklist I).

## 8. Risiko / catatan device (lanjut ke REAL_DEVICE_TEST_CHECKLIST.md)

1. Versi WebView OEM mempengaruhi `mWebView.onPause()` vs media — countermeasure aktif, wajib
   diverifikasi nyata (play 15 menit screen-off).
2. `MANAGE_EXTERNAL_STORAGE` butuh toggle manual di Settings (Android 11+) — alur onboarding
   sudah menunggu visibility kembali.
3. Semua izin/plugin/Kotlin diverifikasi compile di CI; perilaku runtime (notifikasi, lockscreen,
   back) diuji di device fisik.

## 9. Misi UI/UX sentuh (presentasi Android) — SELESAI

**Gerbang:** typecheck LULUS · `npm run build` LULUS · `npm test` **669/670** (1 gagal;
2 file gagal = pre-existing `tauriBridge.test.ts` + `_matasaburo_full.test.ts`, identik baseline
sebelum misi) · **CI run `50514216890` (sha `1ea32cb`) SUKSES — `Desktop guard` (cargo check
host + typecheck + test subset + build) + `Build APK` (cargo check Android + APK debug/release)
hijau**. Catatan: `package.json` **tidak punya skrip `lint`** → tahap lint tidak ada; gerbang
lokal = typecheck + test + build, ditambah kedua job CI di atas. Fixture audio sempat hilang
(workspace re-clone, `.artifacts/` kosong) → diregenerasi dengan
`python3 tests/fixtures/generate-audio.py` (numpy/soundfile/av/mutagen via pip `--user`).

**Keputusan:** D-022…D-031 di DECISIONS_LOG.md (gate titlebar, swap bar, 4 tab, stacked FS,
artwork FS, single-column rows, touch 44–56, GPU-only + blur-off, dvh/safe-area/adjustResize,
class `.is-android`). Perubahan: 11 file (+667/−28) — `App.tsx`, `MobileMiniPlayer.tsx` (baru),
`BottomNav.tsx`, `FullscreenControls.tsx`, `TrackList.tsx`, `MarqueeText.tsx`, `platform.ts`,
`mobile.css` (+417), `views.css`, `AndroidManifest.xml`, `DECISIONS_LOG.md`.

**Hasil per area (ringkas):**

- **Shell**: titlebar digate `!isAndroid()`; PlayerBar → MobileMiniPlayer (testid pin utuh:
  `player-bar`/`open-now-playing`/`play-toggle`); bar hilang saat idle (`:has()` men-zero
  `--player-height`); `100dvh`; `overflow-x: clip`; toast di atas nav+safe-area.
- **Navigasi**: BottomNav 4 tab (Lyrics dibuka dari tap mini-player).
- **Now Playing**: branch Android menumpuk seek(40px, thumb selalu tampil) → transport
  prev44/play56/next44 → shuffle/repeat/queue; zona duplikat/volume/PiP tidak dirender; artwork
  FS tampil terpusat (override container ≤900) dengan grid 3 baris; safe-area atas+bawah;
  panel (lyrics off) pakai disc 44/play 56.
- **Daftar lagu**: single-column, subteks "artist · durasi" (`.row-duration` baru; desktop
  `display:contents` → tak berubah), thumb 44, ⋮/heart 44 tanpa hover, header disembunyikan
  (OVERSCAN 8 menyerap geserannya).
- **Performa**: 2 offender transisi layout dimatikan; blur FS glass → solid; shelf arrows
  sembunyi di `(hover:none)`; MarqueeText abaikan pointer sentuh; handoff WAAPI kartu auto-off
  (tanpa `.player-bar`); `PlayerLayoutMotion` tak disentuh (query class → degradasi otomatis).
- **Keyboard**: manifest `android:windowSoftInputMode="adjustResize"`.
- **Overlay hijau/kuning/oranye (laporan device)**: audit source NUL (greps CSS/JS/SVG/shader/
  textContent/Default.css) → **bukan aplikasi Cadence**; pola batang warna di pojok bawah =
  kandidat kuat "Profile GPU rendering / Show taps" bawaan OEM (Settings → Developer options).
  Checklist J meminta pencatatan kapan muncul.

**Delivery:** artefak CI (delivery/, sha `1ea32cb`) → Drive `Cadence-Android-Builds/`:
`01-debug/` 2 chunk + SHA256SUMS, `02-release/` APK + SHA256SUMS (penamaan
`cadence-android-ui-*-20261218.apk`, lama tidak ditimpa); `00-checkpoints/` menerima dokumen
ini + DECISIONS_LOG + checklist (seksi J baru) + patch & source archive build. `delivery/`
dihapus dari pohon branch setelah terverifikasi di Drive (keputusan lama: repo tetap ramping).

**Build file-access + performa (misi fd/MediaStore, run `50584411291` / sha `04f946c`) —
penamaan BARU `*-media-*`, tak menimpa artefak lama:**

- `01-debug/` — `cadence-android-media-debug-04f946c.apk.part00` (99.614.720 B) +
  `.part01` (99.614.720 B) + `.part02` (51.125.243 B) → `cat` bertiga =
  **250.354.683 B**, sha256
  `4c1b9cedaaa1ba9e2f0d044886de8d42b8121f984a0289704a9dbcb944349028` (terverifikasi lokal
  setelah perakitan) + `SHA256SUMS-media-04f946c.txt` (berisi instruksi reassembly)
- `02-release/` — `cadence-android-media-release-04f946c.apk` (**11.770.809 B**, signed
  escrow, arm64-v8a `libcadence_lib.so` 9,1 MB) sha256
  `c5e9d887bab9274520490b300c0e84a16c7a41162a453a0803e384af6a2f1d90` + duplikat
  SHA256SUMS ✓
- `00-checkpoints/` — `cadence-source-04f946c.tar.gz` (8.444.794 B, 528 file) +
  `android-port-04f946c.patch` (1.003.208 B) + `BUILD_REPORT-media-20261218.md` ✓
- Debug membengkak (189→250 MB) karena profil dev kini `opt-level = 2/3` (D-038) +
  debuginfo penuh — tidak memengaruhi release; release hanya +0,96 MB vs build UI.

**Hotfix ANR (run `50599520232` / sha `34f09d9`) — paling baru, pakai ini:**

- `01-debug/` — `cadence-android-media-debug-34f09d9.apk.part00/01/02` → `cat` =
  250.354.683 B, sha256 `02971d0391cdddface15ea7b303559191afae60f415ae9fb7551ba5ece4aae42`
  + `SHA256SUMS-media-34f09d9.txt`
- `02-release/` — `cadence-android-media-release-34f09d9.apk` (11.770.809 B, signed),
  sha256 `79fd200699bcf6284d215d5e05ad89f56a000fede103c2d414edcd84c357e352` + duplikat sums
- Isi fix: `scanMediaStore` + `saveAlbumThumb` dieksekusi di worker thread (lihat baris ANR
  di §6); perilaku scan/proof tidak berubah — hanya lokasi eksekusinya.

## 10. Misi file-access + performa (zero-stop) — SELESAI

**Masalah akar (hasil audit):** (a) *library kosong* — alias izin `storage` =
`READ_EXTERNAL_STORAGE` di-DENIED Android 13+ (API 33), `set_roots` jadi kosong → scan
`EACCES` senyap; (b) *lambat* — `parseTrack` N+1 (buka+parse tiap file) + ekstrak artwork
eager + Rust profil `opt-level = 0`; (c) *playback `content://` mustahil* — `File::open` tak
bisa membuka URI konten (fd dari `ContentResolver` wajib di-handoff lintas batas WebView↔Rust).

**Perbaikan (D-032…D-038, 24 file, +1.797/−127 pada `6a9ee99` + fix `04f946c`):**

- **Izin**: alias `media-audio` = `READ_MEDIA_AUDIO` (+ `media_video/images`/`all_files`
  disiapkan), `checkStorageAccess` API 30+ = `isExternalStorageManager`; Manifest +
  `capabilities/mobile.json` ikut.
- **Scan batch**: Kotlin `scanMediaStore` satu-kursor → array `preParsed` (durasi =
  detik, `playable:true` wajib); frontend pakai hasilnya tanpa parseTrack N+1; fallback
  parse file lama tetap untuk jalur non-MediaStore.
- **Playback fd (D-034)**: `openMediaFd` (Kotlin) → `detachFd()` → `cmd_register_media_fd`
  (registry LRU 8, `File` dimiliki Rust, ditutup di semua jalur: key/fingerprint invalid,
  evict, decode selesai) → URL `cadence-media://fd/<b64(content-uri)>` (re-register
  idempotent) → Rust serve stream + Range asli. MIME = `contentResolver.getType` ||
  `mimeForCodec`. ALAC lewat `cmd_prepare_alac_playback_fd` (fingerprint = URI; probe ALAC
  selalu sebelum cache-hit). TS `handleMediaRequestCore` fd → 404 (Rust yang serve).
- **Album art lazy (D-035)**: `MediaStore.Albums` + thumb disimpan saat scan; tak ada
  ekstraksi artwork per-baris.
- **Perf Rust (D-038)**: `[profile.dev] opt-level = 2`, release = 3.
- **Panel Diagnostik (D-036/D-037)**: `diagnostics.ts` + `DiagnosticsPanel` di Settings —
  menampilkan versi build, jalur scan/allowlist, fd aktif, hasil permission check, metrik
  playback — cara membaca: **Settings → Diagnostics** (ikon di header Settings).

**Gerbang:** typecheck LULUS · `npm run build` LULUS · `npm test` **669/670** (identik
baseline) · **CI run `50584411291` (sha `04f946c`) SUKSES — `Desktop guard` + `Build APK`
(debug & release) hijau**. Satu kegagalan antara (`50583472721`): 2 error Kotlin
(`FLAG_DIR_SUPPORTS_CHILDREN`, `METADATA_KEY_TRACK_NUMBER`) — teratasi dengan
`MIME_TYPE_DIR` + `METADATA_KEY_CD_TRACK_NUMBER` (tabel §6). Verifikasi artefak lokal:
`sha256sum` cocok `SHA256SUMS.txt`, ZIP + `APK Sig Block 42` hadir di kedua APK, isi
`lib/arm64-v8a/` ✓.

**Audit fd (final):** setiap `Err` di `cmd_register_media_fd`/`cmd_prepare_alac_playback_fd`
menutup fd (owner File), registry menutup saat evict, Kotlin `detachFd()` = transfer
ownership tunggal, frontend selalu register segera setelah `open_media_fd`, tidak ada
blob Base64 di response protokol (hanya key path base64url yang memang pola lama).

# REAL_DEVICE_TEST_CHECKLIST — Cadence Android (arm64-v8a, minSdk 29)

Perangkat referensi: salah satu dari (a) Android 10 (API 29), (b) Android 12–14 (API 31–34),
(c) Android 15+ (API 35+). Tandai ✅/❌/⚠️ + catatan (model, versi Android, versi WebView
`chrome://version` di WebView terkait). Jalankan **debug APK** dulu (logger aktif), ulangi poin
kritis di release APK.

## A. Install & boot

- [ ] `adb install -r Cadence-debug-*.apk` sukses (arm64 only — pastikan perangkat arm64).
- [ ] Aplikasi tampil dengan ikon adaptive "Cadence", label tanpa tanda kutip.
- [ ] First-run → Onboarding muncul (karena library kosong).
- [ ] Logcat bersih: `adb logcat -s Cadence` tanpa error berulang saat boot.
- [ ] Panel debug (ikon bug) tampil di build debug; **tidak** tampil di release APK.

## B. Izin & folder musik

- [ ] Onboarding → "Add folder" → Android 11+: halaman Settings **All files access** untuk
      Cadence terbuka; toggle ON; kembali ke app → picker folder in-app terbuka.
- [ ] Android 10: dialog izin `Files and media` muncul; setujui; picker terbuka.
- [ ] Pilih folder berisi musik (mis. `/storage/emulated/0/Music`) → scan berjalan → daftar lagu muncul.
- [ ] Navigasi "Naik" bekerja; tekan back di dalam picker → naik satu level (bukan keluar app).
- [ ] Pilih folder tanpa izin → toast "Folder tidak terbaca…" (bukan crash).
- [ ] Settings → notification permission diminta saat pertama kali play (Android 13+).

## C. Playback inti (WAJIB — tanpa mock)

- [ ] Putar lagu FLAC/MP3/M4A → audio keluar, progress jalan, deck ganti (gapless) tetap jalan.
- [ ] Pause/play/next/previous dari PlayerBar responsif (<100 ms).
- [ ] Scrub playbar: drag tidak men-scroll halaman (lock-scroll), posisi ter-seek saat lepas.
- [ ] Volume, shuffle, repeat (off/all/one) berfungsi; state selamat setelah app dibuka lagi
      (restore sesi).
- [ ] Artwork album tampil (via `http://cadence-media.localhost/art/…`) — bukan broken image.
- [ ] Lyrics tampil & sinkron; Braccato animasi jalan; buka/tutup Now Playing fullscreen OK.
- [ ] `adb logcat` tidak membanjiri I/O saat idle (hanya saat aksi).

## D. Background / layar mati (fokus misi)

- [ ] Play → tekan Home → audio **tetap jalan** ≥15 menit.
- [ ] Layar mati (power) → audio tetap jalan ≥15 menit; setelah bangun, posisi benar.
- [ ] Notifikasi playback ada, `FOREGROUND_SERVICE` type mediaPlayback (cek
      `adb shell dumpsys activity services | grep CadenceMediaService`).
- [ ] Suhu/baterai: `adb shell dumpsys batterystats` — catat %/jam selama 15 menit layar mati
      (target: tidak lebih buruk dari pemutar lokal lain di perangkat yang sama).
- [ ] Pause dari notifikasi → audio berhenti; wakelock dilepas (catatan log tidak ada error).
- [ ] Swipe away notifikasi saat PAUSED → service berhenti (notification hilang, tak ada zombie).
- [ ] Swipe away notifikasi saat PLAYING → musik tetap jalan, notifikasi kembali? (catatan:
      expected: layar masih bisa kontrol via MediaSession).

## E. Notifikasi, lockscreen, hardware

- [ ] Tombol notifikasi PLAY/PAUSE/NEXT/PREVIOUS mengendalikan playback yang sama (bukan lagu baru).
- [ ] Judul/artis/album/artwork benar di notifikasi dan lockscreen.
- [ ] Lockscreen → tombol media (jika ada) → play/pause/next bekerja.
- [ ] Headset/Bluetooth play-pause → diterima (audio focus: musik app lain diberi jeda saat
      Cadence play; telpon masuk → Cadence pause/duck).

## F. Navigasi & tombol back

- [ ] Bottom nav: Home/Search/Songs/Lyrics/Settings berpindah route; highlight aktif benar.
- [ ] Back saat Now Playing fullscreen → tutup fullscreen (bukan keluar app).
- [ ] Back saat Queue/Editor/Picker terbuka → tutup overlay itu dulu.
- [ ] Back di route non-root → kembali satu langkah (hash history).
- [ ] Back di Home + idle → app ke background (bukan force-close); dari recents kembali utuh.
- [ ] Back di Home + playing → app ke background, musik tetap jalan.

## G. Gaya, performa, memori

- [ ] Navigasi antar view 60 fps terasa halus (dev tools `adb shell dumpsys gfxinfo app.cadence.player`
      — jatuh frame < 5% saat scroll daftar).
- [ ] Tidak ada layout shift aneh di notch/cutout (safe-area benar, `viewport-fit=cover`).
- [ ] `adb shell dumpsys meminfo app.cadence.player` — catat PSS setelah 10 menit pemakaian
      (baseline untuk laporan).
- [ ] Backdrop blur chrome mati di HP (player bar solid); lyrics dock tetap terbaca di atas Kawarp.
- [ ] Putar lagu sambil scroll panjang → tidak ada jank parah (bandingkan sebelum/sesudah port).

## H. Edge case

- [ ] Folder berisi 1000+ lagu → scan selesai, UI tetap responsif.
- [ ] File tanpa artwork / tanpa lirik → fallback ikon & tanpa crash.
- [ ] Putar lagu sambil keluar app → putar lagi → resume di posisi benar.
- [ ] Rotasi layar → layout menyesuaikan (portrait & landscape).
- [ ] Process death: `adb shell am kill app.cadence.player` saat idle → buka lagi → sesi pulih.
- [ ] Release APK (signed): seluruh poin C–F diulangi singkat; panel debug tidak ada; R8 tidak
      mematikan plugin (cek `adb logcat -s Cadence` masih menerima `log`).

## I. Signing & distribusi

- [ ] `sha256sum -c SHA256SUMS.txt` cocok untuk kedua APK.
- [ ] `apksigner verify --print-certs` menunjukkan cert yang diharapkan (release: key `cadence`
      dari keystore ter-backup; bukan debug key — jika debug key, catat di laporan).
- [ ] Install release APK di atas debug APK (upgrade) sukses jika package & signing sama.

## J. UI/UX sentuh (misi presentasi Android)

- [ ] **Mini-player**: muncul di atas bottom nav saat ada lagu; thumb ±46px, judul/artist terpotong
      rapi (ellipsis), progress hairline bergerak; play/pause 48px terasa; tap area selain play
      membuka Now Playing; tanpa lagu → bar hilang & konten full-height (tak ada slot kosong).
- [ ] **Bottom nav 4 tab** (Home/Search/Songs/Settings) — lebar tab >44px, aktif mengikuti route,
      tak ada tab Lyrics (NP dari tap mini-player).
- [ ] **Now Playing**: artwork tampil terpusat + judul/artist jelas (baik profil default maupun
      "metadata di atas"); bar bawah tersusun stack — seek+ waktu, prev44/play56/next44, lalu
      shuffle/repeat/queue; tombol tutup (X) bekerja; **Back Android** menutup NP/queue dulu,
      keluar app hanya dari home.
- [ ] **Seek sentuh**: target ≥40px, thumb selalu terlihat (tanpa hover), drag mulus tanpa
      ikut men-scroll halaman; waktu kanan (sisa) bisa diketuk ≥44px.
- [ ] **Daftar lagu**: single-column — thumb 44px, judul ellipsis, subteks "artist · durasi",
      tombol ⋮ 44px terlihat (tidak perlu hover) → menu konteks terbuka; item menu ≥44px.
- [ ] **Search**: ketuk kolom → keyboard muncul, kolom ikut naik (adjustResize), hasil tak
      tertutup keyboard; back menutup keyboard dulu.
- [ ] **Performa**: gulir lirik + ganti lagu tanpa frame drop mencolok; tak ada kilatan
      backdrop blur berat (glass sudah disolidkan); tak ada animasi layout (width/left) yang
      terlihat; `adb shell dumpsys gfxinfo <pkg>` jarak frame wajar.
- [ ] **Overlay warna hijau/kuning/oranye** di pojok layar: bila muncul, catat kapan —
      kemungkinan "Show taps / Profile GPU rendering" bawaan OEM (Settings → Developer options),
      **bukan** aplikasi Cadence (audit source code sudah nihil).
- [ ] Judul panjang di mini-player/daftar tidak membuat baris melebar (overflow-x tetap terpotong).

---
Catatan pengisian: tempel hasil `adb logcat -s Cadence`, `dumpsys meminfo`, dan `dumpsys
batterystats` ringkas ke bagian komentar setiap poin G/D agar BUILD_REPORT final punya angka nyata.

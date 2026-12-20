# Chop Shop: notes for Claude sessions

Read this first. It says what the project is, how to run and test it, the rules, and what's open.

## Who and what

- **Chop Shop** is a chopped-and-screwed web app: load a track, slow and pitch it into the Screw
  zone, chop it on the beat, mix it on two turntables, and export the tape (MP3 or WAV).
- **People.** Mitchel (TheUpDoge) designs and directs. Claude builds. Nova, Mitchel's other agent,
  validates and keeps the records.
- **Purpose.** It's about the art: spreading the original artists' work. Don't bring up selling,
  pricing or listings unless Mitchel does.
- **Kept separate.** This project stays strictly apart from DookieDawg, DAWG Studio, Houston Nexus
  and Puente. Don't share code, files or history with them.

## Current state

- **Version.** 4.0.0, set in three places that must match: `package.json`, `VERSION` in `app.js`
  and the footer in `index.html`. The v4 tests check that the footer matches `package.json`.
- **History.** `CHANGELOG.md` has the full history. `README.md` is the user guide: every claim in
  it should match the app.
- **Shipping.** Where it ships is undecided. Don't decide it.

## Run it

There's no build step and no dependencies to install for the app itself.

- **Straight from disk.** Double-click `index.html`. Everything except the microphone works with
  no internet.
- **Local server.** `npm run serve` (Node 18 or later), then open http://localhost:8000. Set the
  `PORT` environment variable to use another port. Without Node, run `python -m http.server 8000`
  (or `python3`, or `py -3`). The microphone needs `localhost` or `https`.

## Desktop app (Windows, Tauri)

- **Layout.** `src-tauri/` is the Tauri shell (Rust); `tools/stage-web.js` copies the web app
  into `src-tauri/web/` (gitignored) before each build.
- **Frontend.** Keep desktop-only code in the web app behind a `window.__TAURI__` check, so the
  browser and `file://` versions behave exactly as before. Do the work on the Rust side
  (`src-tauri/src/main.rs`). Example: `saveResult` in `app.js` hands the file to the Rust
  `save_export` command, which shows the Save dialog.
- **WebView2 gotchas.**
  - Downloads save with no prompt. That's why Save goes through Rust.
  - Tauri's own drag-and-drop blocks HTML5 drag-and-drop on Windows, so it's turned off
    (`dragDropEnabled: false`).
- **Build on Windows.** Install Node, Rust (MSVC toolchain) and the C++ Build Tools, then run
  `npm install` and `npm run desktop:build`. The installer lands in
  `src-tauri/target/release/bundle/nsis/`.
- **Build on Linux (cloud sessions).** Install `mingw-w64` and `nsis`, run `rustup target add
  x86_64-pc-windows-gnu`, then `npm run desktop:build:cross`. The installer lands in
  `src-tauri/target/x86_64-pc-windows-gnu/release/bundle/nsis/`.
  - A Linux-made `.exe` needs `WebView2Loader.dll` next to it. The installer includes it.
- **Working on it.** `npm run desktop:dev` opens the app on the live files.
- **Version.** `tauri.conf.json` reads it from `package.json`. Keep `src-tauri/Cargo.toml` in
  step with it; the desktop tests check this.

## Test it

One-time setup:

```sh
npm install                      # Playwright (pinned in package.json)
npx playwright install chromium
pip install numpy                # for tests/make_test_song.py
```

ffmpeg and ffprobe must be on PATH. On Windows: `winget install Gyan.FFmpeg`.

Then:

```sh
npm test                         # all six suites
npm run test:quick               # v3, v4, export and desktop
npm test -- run_v4_tests.js      # one suite
```

- `npm test` starts its own server and makes `tests/assets/` the first time. Python is found as
  `python3`, `python` or `py -3`.
- `npm test` must pass before any code change is committed.
- Test audio is generated, never downloaded, and `tests/assets/` is gitignored. Never commit audio
  you don't have the rights to.

## How the code fits together

- **Plain scripts.** Everything is plain `<script>` files, with no bundler and no framework. Keep it
  that way: the app has to keep working from `file://` with no network.
- **Main deck.** `app.js` is the audio engine, beat tracking, chops, UI and export.
  `window.ChopShop` (`CS`) is the shared API.
- **Extensions.** Other modules hook in with `CS.register({ track, tempo, settings, cues, state,
  ended, mode, ... })`.
- **Modules.**
  - `live.js`: Live mode
  - `deckb.js`: Deck B, sync and phase lock
  - `mic.js`: microphone
  - `library.js`: Songs library and queue
  - `viz.js`: visualizer
- **Storage.** IndexedDB database `chopshop`, version 2, with stores `songs`, `audio`,
  `analysis`, `settings` and `state` (the queue). localStorage keys start with `chopshop.`
  (for example `chopshop.export`: the export format, MP3 bitrate and WAV bit depth).
  Raising the DB version needs an upgrade path that keeps people's Songs.
- **Vendor code** lives in `vendor/`: the Signalsmith Stretch pitch engine and the MP3 encoders.
  See `vendor/README.md` for versions and licences.
- **Phones first.** Canvas frame rates are capped (30 fps on touch screens, pixel density at most
  2×) to save battery.

## Guardrails (standing, non-negotiable)

- The GitHub repo is public. Mitchel made it public himself and confirmed on 2026-12-20 that this
  is fine (Nova's brief had said private only). Still no public posts and no public releases.
  Nothing goes live without Mitchel's explicit yes.
- Nothing is deleted: archive it or move it to a branch instead.
- No selling or monetizing other people's music. Ever.
- Commit in small, described steps. Tell Mitchel what changed and how you verified it.
- If a request is exploratory ("could we…?"), answer whether it's feasible first and wait for
  approval before building.
- Don't pre-fix audio problems nobody has heard. Phone ear-test fixes happen only when Mitchel
  reports an issue.

## Open items

- **Phone ear-test.** Mitchel checks audio quality on a real phone, ideally with his own song "End
  of the Day".
- **Microphone permission flow.** Check it in a real browser. The tests feed the mic chain a
  synthetic signal and have never shown the real permission prompt.
- **Firefox and Safari.** Untested. The target is desktop Chrome and Edge.
- **Desktop app (Tauri pilot).** Plan decided 2026-12-09; layout approved 2026-12-19.
  - Done, on branch `desktop/tauri-pilot`:
    - the shell, building a Windows installer
    - a native Save dialog in Rust, added 2026-12-19 after Mitchel found Save did nothing on
      the desktop
    - drag-and-drop fixed (Tauri's own handler is off)
  - Next: Mitchel checks Save and drag-and-drop on Windows.
  - Then, only with his go: beat analysis and tempo/pitch work in Rust.
- **Export quality options.** Asked for and approved 2026-12-20, because 320 kbps MP3s were
  too big. On branch `feature/export-options`, built on `desktop/tauri-pilot`.
  - MP3 at 128/192/256/320 kbps (default 192), WAV at 16/24-bit, a size estimate before
    rendering, and the choice remembered.
  - Next: Mitchel tries it in the desktop app.
  - The app isn't signed, so SmartScreen warns.
- **Release tag.** Tag `v4.0.0` once the v4 release is on `main`.

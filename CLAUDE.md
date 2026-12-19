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
npm test                         # all four suites
npm run test:quick               # v3 + v4 only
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
  `analysis`, `settings` and `state` (the queue). localStorage keys start with `chopshop.`.
  Raising the DB version needs an upgrade path that keeps people's Songs.
- **Vendor code** lives in `vendor/`: the Signalsmith Stretch pitch engine and the MP3 encoders.
  See `vendor/README.md` for versions and licences.
- **Phones first.** Canvas frame rates are capped (30 fps on touch screens, pixel density at most
  2×) to save battery.

## Guardrails (standing, non-negotiable)

- Private repo only. No public posts and no public releases. Nothing goes live without Mitchel's
  explicit yes.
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
- **Desktop app (Tauri pilot).** Wait for Mitchel's go, and propose the layout before scaffolding.
  The plan, decided 2026-12-09:
  - wrap the existing web app in a Tauri shell and leave the frontend untouched
  - the Rust backend starts empty and grows only where the desktop needs it (opening files,
    saving exports to disk)
  - beat analysis and tempo/pitch work in Rust come later
  - Windows build first, built in this repo
- **Release tag.** Tag `v4.0.0` once the v4 release is on `main`.

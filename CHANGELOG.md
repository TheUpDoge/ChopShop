# Changelog

## Unreleased: export and Songs reliability

- Each export keeps the format, quality and filename you chose when you clicked Render or stopped recording. Changing the controls only affects the next export.
- Saving a song writes its audio, library entry and settings together. If storage fills up, Songs leaves no broken entry and you can retry after freeing space.
- The queue skips unreadable entries without stopping early, even after several bad entries in a row.

## Unreleased: export quality options

- **MP3 bitrate.** Choose 128, 192, 256 or 320 kbps under Export. The default is now 192 kbps
  (before this, every MP3 was 320 kbps, about two-thirds bigger than at 192).
- **WAV bit depth.** Choose 16-bit (as before, dithered) or 24-bit.
- **Size estimate.** Before you render, a line under the choice shows about how big the file
  will be and how long, from your speed, chops and effects.
- **Remembered.** The format, bitrate and bit depth stay as you left them next time.
- **Tests.** `tests/run_export_tests.js` checks each bitrate through both MP3 encoders with
  ffprobe, decodes both WAV depths, checks the estimate against real renders, and checks the
  setting survives a reload.

## Unreleased: desktop app (Tauri pilot)

- **Windows program.** Chop Shop now builds as a Windows program with an installer: the same web
  app, unchanged, in a Tauri window using WebView2.
  - `npm run desktop:build` builds it on Windows.
  - `npm run desktop:build:cross` cross-compiles it on Linux.
  - `npm run desktop:dev` opens it on the live files.
- **Packaging.** `tools/stage-web.js` copies exactly the app's files (index.html, its scripts,
  `vendor/` and the licences) into the build.
- **Tests.** `tests/run_desktop_tests.js` checks that the packaged copy is complete and
  byte-for-byte the web app, that the Tauri config agrees with `package.json`, and that the copy
  runs online and with no network.
- **Save on the desktop.** Save opens the Windows Save dialog and writes the file, through a
  Rust command (`save_export`). Before this, pressing Save in the desktop app gave no prompt (it
  said "Saved", but WebView2 saved the download silently).
- **Drag-and-drop on the desktop.** Tauri's own drag-and-drop handler is off, so dropping a file
  onto the app and dragging songs to reorder the queue work as in the browser.

## v4.0.0 (2026-12-05): production release

Finishes the one open item (a real queue), fixes everything a full sweep of v1, v2 and v3 turned
up, and adds what's needed to ship: `npm test`, a version number, and a README that matches the app.

### Queue
- **+** on any song adds it to the queue; **▲ ▼** or drag to reorder; **✕** to remove one;
  **Clear** to empty it.
- **Now playing** and **Next up** are always shown in the queue panel.
- When a song ends, the next queued song plays on the main deck with its own saved settings.
  Songs that can't be opened are skipped.
- When the queue is empty, **play next song** carries on through Songs and now wraps back to
  the top instead of stopping at the end of the list. It's on by default; turn it off and playback
  stops after the current song (Next up says so).
- The queue is saved in IndexedDB with the library and survives reloads. Deleting a song takes it
  out of the queue. Deck B is never touched.

### Fixed
- Deck B sync could drift. If the phase lock checked in during the fraction of a second before
  Deck B's beat-aligned start, it misread Deck B's position, then pushed the wrong way at full
  strength: about 4 ms further off every beat until a re-sync caught it. It happened in about
  one run in four. Fixed, and the recorded two-deck test now holds every beat within 0.5 ms
  run after run.
- Changing Deck A's speed in the moment before Deck B came in on the beat put Deck B a few
  percent of a beat late, and the phase lock then drifted it further (about 10 ms off within
  five beats). Deck B now works its entry out again from Deck A's new tempo and lands on the beat.
- Songs started by the queue or Play next began at the previous song's speed for a moment, then
  jumped to their own preset. They now start with their own settings.
- The built-in demo beat took about 10 seconds to build: on first open, and again every time
  the queue or Play next reached it, leaving that long a silence. It now builds in about 0.3 s
  and is kept, so reopening it on either deck is instant.
- Renders with Live bass boost or filter resonance (peaks above full scale) were turned down as a
  whole to fit, up to about 3.5 dB quieter than they sounded live. Exports now go through a
  look-ahead limiter that holds only the peaks.
- MP3 export failed if the connection dropped after the page had loaded (the encoder was only
  fetched at the first MP3 export). It's now preloaded in the background.
- Keyboard shortcuts fired while a dropdown had focus (for example, typing S in "Load from
  Songs…" triggered Screw it).
- Holding C (chop) or a pad key and switching to another window left it held, so it repeated
  forever. Everything held now lets go when the window loses focus.
- A rename in progress lost what you'd typed whenever play/pause or a song change redrew the
  Songs list.
- If an older Chop Shop is open in another tab during the update to this version's Songs storage,
  the new tab waits and asks you to close the other tab, instead of quietly turning saving off.
- Phones: the deck waveforms redraw at 30 fps with pixel density capped at 2× (battery), and the
  Deck B strip no longer re-reads the page styles on every frame.
- Added an inline tab icon, so served copies no longer request a missing `/favicon.ico`.

### Production
- `package.json` (version 4.0.0) with `npm test`, `npm run test:quick` and `npm run serve`.
- `tools/serve.js`: a small local server (the mic needs localhost or https).
- `tests/run_v4_tests.js`. It covers the queue, each fix, offline use (connection cut after
  loading, and straight from disk with every network request blocked), every input path,
  keyboard shortcuts, a 30-second monkey test with both decks playing, and exports decoded with
  ffmpeg (length, clipping, MP3 against WAV, smoothness at the chop points), including a real
  recording.
- Version shown in the footer. README audited against the app: Firefox and Safari are now plainly
  listed as untested, and the offline and microphone notes are precise.

## v3 (2026-12-03): two turntables and a microphone

### Deck B
- A second turntable in Live mode. Load it from a file, from Songs, or from a direct link.
- **Track** mode: vocals, a second song or a loop against Deck A. **Sync** matches tempo and starts
  on A's next beat, bar line on bar line; a gentle phase lock keeps it there and it re-syncs on its
  own if a chop on A moves the beat. Double- or half-tempo tracks lock to half-beats or every
  other beat.
- **Samples** mode: Deck B cut into eight slices on its beat grid, on pads S1–S8 (keys 5–8,
  T Y U I), fired on Deck A's beat, one at a time.
- **Copy of A** mode: the v2 two-copy chop, now living on Deck B.
- Loop, own speed (50–150%) when not synced, pitch with key lock.

### Mixer
- The crossfader is now Deck A ↔ Deck B with a no-dip curve: both full in the middle (the new
  default position), so Deck A alone sounds exactly as before. Cut curve for fast cuts.
- Volume A and Volume B channel faders.

### Mic
- Mic on/off with a level meter, mic level, screwed voice (live pitch-down), echo and reverb
  sends, talk-over ducking, headphones mode (no echo cancelling).
- Needs https or localhost (the downloaded app works; the hosted preview can't use microphones).

### Notes
- Render is still Deck A plus effects; use Record for two-deck sets and the mic.
- The mic tests use a test tone in place of a microphone; the browser's microphone prompt and a
  real mic need a check on a device.

## v2 (2026-12-03)

Built from Mitchel's request for a live DJ / producer mode and Nova's v2 work order.
Everything from v1 works as before. Easy mode sounds exactly the same.

### Songs library
- Songs list with the demo beat built in. **Save to Songs** stores a loaded file or link in the
  browser (IndexedDB) so it's there offline and after reloads.
- Rename and delete from the list (inline, no pop-ups).
- Per-song settings: speed, pitch, octave, key lock, chop settings, grid fixes and hot cues are
  remembered for each song and come back when you load it.
- Saved songs open in about a quarter second (the beat analysis is cached).
- **Play next when a song ends** queue toggle. The app reopens on the last song you played.

### Visuals
- Visualizer in the deck screen: Waterfall (default), Bars, Ring (shows bar.beat).
- Slow purple background drift that pulses on the beat.
- **Motion on/off** toggle; respects reduced-motion settings; capped at 30 fps and a modest
  canvas size, backs off on slow devices, never touches the audio or the export.

### Live mode (Easy | Live switch)
- Pads: 4 hot cues (beat-quantized), rolls (1, ½, ¼, ⅛ beat) and reverse with slip, brake /
  tape start, backspin, cut to B.
- Mixer: two-copy crossfader (copy B runs ½ beat to 1 bar behind, DJ Screw's two-turntable chop),
  3-band kill EQ, DJ filter with resonance.
- FX: beat-synced echo, reverb, gray tape (wobble, warmth, hiss).
- Keyboard shortcuts for every pad. On wide screens, Songs and Live sit in a second column.
- Render applies the Live mixer and effects; Record captures the pads too.

### Under the hood
- Export work (WAV, MP3, zip) runs in short slices so playback never stutters while a file is
  written, even on slow phones. The scheduler also widens its look-ahead by itself if the page
  ever runs late.
- New test suite `tests/run_v2_tests.js` (Live FX measured objectively, pads, Songs across
  reloads, phone emulation with a 4× slower CPU).

### Notes
- The work order's stack note mentions SoundTouchJS / Tone.js and ffmpeg.wasm. Chop Shop keeps
  Signalsmith Stretch (cleaner pitch shifting) and a WASM LAME encoder (small, fast) from v1.
- Only the demo beat is built in until Mitchel names other clean or original tracks.
- Not yet done: a test on a real phone with "End of the Day" (V2).

## v1 (2026-11-24)

First release: file / link / archive.org loading, beat tracking, turntable speed with
independent pitch, octave and key lock, Screw it and presets, beat-quantized chop pad, autochop
(Screw and Watts styles), loop, seek, waveforms, MP3 / WAV export.

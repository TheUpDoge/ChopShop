# Changelog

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

# Changelog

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

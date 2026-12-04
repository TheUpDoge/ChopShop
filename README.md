# Chop Shop

Chopped and screwed in the browser. Drop in a track, slow it into the Screw zone, chop it on
the beat, and export the tape. Chopped up, not slopped up.

Everything runs on your device. No server, no uploads, no account.

**New in v3: two turntables and a microphone.** Deck B plays vocals, samples or another song,
beat-synced to Deck A, mixed in with a real crossfader, and the mic lets you talk or rap over the
mix. v2 added the Songs library, the visualizer and Live mode. See [CHANGELOG.md](CHANGELOG.md).

## Run it

Pick one:

1. **Double-click `index.html`.** It works straight from disk and offline. All the audio code
   is in this folder. Only the fonts come from Google Fonts, and the page falls back to system
   fonts without them.
2. **Serve the folder** (needed only if a browser is strict about `file://`):
   ```sh
   git clone https://github.com/TheUpDoge/ChopShop
   cd ChopShop
   python3 -m http.server 8000
   # open http://localhost:8000
   ```
3. **Use the hosted copy** (link in the hand-off notes). It works the same, except that it
   can't fetch links from other websites, and saved files come wrapped in a `.zip` (the host only
   allows certain file types).

Tested in Chromium on desktop. It uses only standard Web Audio, so current Chrome, Edge,
Firefox and Safari should work, but it hasn't been tried on a real phone yet. The pitch slider
needs AudioWorklet; without it, speed and chops still work.

## Load a track

- **Open file** or drag a file anywhere on the page: mp3, mp4 (video is fine, the audio is
  used), wav, m4a, ogg, flac, aac, webm. Anything your browser can decode.
- **Paste a link** and hit Load:
  - a direct link to a media file, for example `https://…/song.mp3`
  - an Internet Archive page, for example `https://archive.org/details/<item>`. Chop Shop
    lists the item's tracks and loads the first one; pick another from the drop-down.
  - The site has to allow cross-site downloads (CORS). Internet Archive does. If a site
    doesn't, save the file and drop it in.
- **YouTube links aren't supported.** YouTube has no download API, and the tools that rip from
  it break often and sit in a legal gray area. Save the audio as a file first. (A desktop build
  with yt-dlp is a possible v2.)

When a track loads, Chop Shop finds the tempo, the beat grid and the bar lines. The BPM box
(top right) shows the tempo after your speed setting.

## Songs

The Songs list keeps your tracks on this device so they are there every time you open the app.

- **Save to Songs** appears under the list after you load a file or a link. One tap stores the
  audio in the browser (IndexedDB), so it plays offline and survives reloads.
- **Tap a song** to load it. Saved songs open fast because the beat analysis is stored too.
- **⋯** on a song: **Rename** (type, Enter) or **Delete** (asks once, inline).
- **Each song remembers its settings**: speed, pitch, octave, key lock, chop length, autochop
  and style, grid fixes (½×, 2×, Shift) and Live-mode hot cues. Change anything and it is saved
  for that song automatically.
- **Play next when a song ends**: turn it on and the next song in the list loads and plays.
- Chop Shop reopens on the last song you played.
- Built in: the demo beat. No copyrighted audio ships with the app; songs you add are your own
  files and stay on your device. Clearing the browser's site data clears the library.

## Visuals

- The deck screen has an audio-reactive visualizer: **Waterfall** (default, a purple spectrum
  that flows down the screen), **Bars**, or **Ring** (a pulse ring that also counts bar and beat).
- The page background drifts slowly in purple and breathes on each beat.
- **Motion on / off** turns both off. Animations start off if your device asks for reduced
  motion.
- Animations are visual only: they never change the sound or the export. They are capped at
  30 frames a second and a modest canvas size, back off further if a frame takes too long, and
  stop drawing when the tab is hidden. The visualizer rests while playback is paused; the
  background keeps a slow 8 fps drift.

## Live mode (DJ / producer)

Switch **Easy | Live** at the top. Live adds a panel with five tabs: Pads, Deck B, Mixer, FX and
Mic (on a wide screen they all sit in a second column). The big deck at the top is Deck A.

**Pads**

| Pad | What it does |
|---|---|
| **CUE 1–4** | Tap an empty cue to set it on the nearest beat. Tap a set cue to jump there on the next beat (or start playing from it). Hold about half a second to clear. |
| **ROLL 1 · ½ · ¼ · ⅛** | Hold to stutter-loop that many beats, starting on the next slice of the grid. Let go and the song picks up exactly where it would have been, as if it had kept playing underneath (slip). |
| **BRAKE / START** | Playing: a turntable brake, slowing to a stop over a beat. Stopped: a tape start that spins up to speed. |
| **SPIN** | Backspin, then stop. The playhead lands on a beat, ready to drop back in. |
| **REVERSE** | Hold to play backwards. Slip, like the rolls. |
| **CUT B** | Hold to cut to Deck B only; let go and the crossfader goes back where it was. |

**Deck B (the second turntable)**

Load it with **Open file**, **Load from Songs…**, or a direct link. Then pick a mode:

| Mode | What it does |
|---|---|
| **Track** | Plays the file against Deck A. Use it for an acapella, a second song, a drum loop. |
| **Samples** | Cuts Deck B into eight slices on its beat grid (½ beat, 1 beat, 2 beats or a bar each) and puts them on pads S1–S8. **On beat** fires each slice on Deck A's next beat; ‹ › pages through more slices. One slice plays at a time. |
| **Copy of A** | Deck B becomes a second copy of Deck A's record, running ½ beat, 1 beat, 2 beats or a bar behind. Slide the crossfader to B to cut back; the middle doubles it. This is DJ Screw's two-turntable chop. |

| Control | What it does |
|---|---|
| **Play B / Pause B** | With Sync on and Deck A playing, B starts on A's next beat with the bar lines lined up. |
| **Sync** | Locks Deck B to Deck A's tempo and beat. B follows A's speed slider, and a gentle phase lock (at most 0.4% speed, about 7 cents) keeps it on the beat. If a chop on A moves the beat by half a beat, B re-syncs on the next beat. A track at double or half the tempo locks to A's half-beats or every other beat instead of being sped up or slowed down by 2×. |
| **Loop** | Loops Deck B over its whole bars, for drum loops and hooks. |
| **Speed B** | Deck B's own speed, 50–150%, when Sync is off. |
| **Pitch B + Pitch drops / Key lock** | Same as Deck A. With *Pitch drops*, an acapella synced to a screwed beat gets screwed too. *Key lock* keeps the vocal's original key. |
| **Waveform strip** | Tap or drag to seek Deck B. |

**Mixer**

| Control | What it does |
|---|---|
| **Crossfader A ↔ B** | Deck A on the left, Deck B on the right. *Smooth* is a no-dip DJ curve: in the middle both decks play at full level, and each fades out only on the far side. *Cut* switches hard at the very edges, for quick cuts. **Center** puts it back in the middle. |
| **Volume A / Volume B** | Channel faders. |
| **EQ Low / Mid / High** | −∞ to +6 dB. All the way left kills the band. **Flat** resets. |
| **Filter sweep + Resonance** | One-knob DJ filter: left is low-pass, right is high-pass, centre is off. |

**FX**

| Effect | Controls |
|---|---|
| **Echo** | Beat-synced time (¼, ⅜, ½, 1 beat), Repeats, Echo level. Turning it off lets the repeats ring out. |
| **Reverb** | Room size (0.5–6 s), Reverb level. |
| **Gray tape** | Wobble (wow and flutter), Warmth (saturation, darker top), Hiss. The dubbed-cassette feel. |

EQ, filter and effects work on the whole mix (both decks).

**Mic**

| Control | What it does |
|---|---|
| **Mic on** | Asks the browser for the microphone, then puts it in the mix. The meter shows your level. |
| **Mic level** | Up to +6 dB. |
| **Screwed voice** | Pitches your voice down live, up to 8 semitones. You hear yourself about a tenth of a second late with it on. |
| **Echo / Reverb on mic** | Sends the mic to the echo and reverb (their settings live in the FX tab). |
| **Dip the music while I talk** | Talk-over ducking: the music drops about 9 dB while you're on the mic and comes back when you stop. |
| **Headphones mode** | Turns off the browser's echo cancelling and noise suppression for the cleanest sound. Only use it with headphones. |

Use headphones: speakers feed back into the mic. The mic works in the downloaded app or any copy
served over https or localhost. The hosted preview can't use microphones. In a recording the
voice sits a little behind the beat (your device's input plus output delay, typically 20–80 ms),
because you sing to the music as you hear it.

Double-click any slider to reset it. **All effects off** clears the FX tab. Switching back to
Easy bypasses the whole Live chain; your Live settings come back when you return.

Live keyboard: `1`–`4` cues (`Shift` clears) · `Q` `W` `E` `R` rolls · `V` reverse · `X` cut to B ·
`B` brake / tape start · `N` spinback · `P` play / pause Deck B · `5`–`8` and `T` `Y` `U` `I` sample pads.

**Export in Live mode:** Render renders Deck A with the mixer and effects (and lets echo and
reverb tails ring out). For a set with Deck B or the mic, use **Record**: it captures both decks,
the mic, pads and chops exactly as you play them.

## Controls

| Control | What it does |
|---|---|
| **Screw it** | One tap to the classic sound: 70% speed, pitch drops with it, autochop on (Screw style). Starts playing. Fine-tune with the sliders after. |
| **Screw / 5000 Watts / Original** | Presets. *Screw*: 70%, deep, phrase chops (repeats bars and half bars at the ends of phrases). *5000 Watts*: 77%, a little quicker, more and shorter chops that favor the vocal parts. *Original*: back to 100%, chops off. |
| **Speed** (50–100%) | Turntable speed. The striped band is the Screw zone (60–75%). Double-click to reset. |
| **Pitch** (−12 to +12 semitones) | Extra pitch on top of the speed, without changing tempo. Double-click to reset. |
| **Octave** (−1 / 0 / +1) | Adds ±12 semitones. |
| **Pitch drops / Key lock** | *Pitch drops* (default) works like DJ Screw's turntables: slowing down lowers the pitch too. That is the screwed sound. *Key lock* changes tempo only and keeps the original key. The line under it shows the net key change. |
| **CHOP pad** (bottom dock) | Repeats the last stretch of music, landing on the next beat. Tap once for one repeat; hold to keep repeating. |
| **Chop repeats the last…** | How much the pad repeats: ½ beat (stutter), 1 beat, 2 beats, 1 bar, 2 bars. |
| **Autochop + Intensity** | Chops automatically on the beat grid. Measured per 4 bars: Screw style about 0.3 chops at Subtle, 1 in the middle, 3 at Heavy. Watts style about 0.5, 2 and 6. Heavy also adds extra repeats. |
| **Chop style** | *Screw*: chops at phrase ends, longer repeats. *Watts*: short vocal chops and stutters, weighted toward the parts with vocals. |
| **Play / Pause** | Bottom dock. |
| **Loop** + **Loop 1·2·4·8 bars** | Loops from the start of the current bar for that many bars. Seeking outside the loop turns it off. |
| **Waveforms** | The big one scrolls with the playhead and shows beats and numbered bars. The thin strip is the whole track: tap or drag it to seek. |
| **Grid ½× / 2× / Shift** | Fix the beat grid if the tempo comes out half or double, or if the bar line is on the wrong beat. |
| **Export: Render track** | Renders the whole track with your speed, pitch, key and autochop settings (plus the Live mixer and effects when Live is on), faster than real time. |
| **Export: Record** | Records exactly what you play, manual chops and pads included. Hit Record, perform, hit Stop. |
| **MP3 / WAV** | MP3 is 320 kbps. WAV is 16-bit with dither. Press **Save** when the file is ready. |

Keyboard: `Space` play/pause · `C` chop (hold to repeat) · `L` loop · `S` screw it · `←` `→` jump a bar.

## Why it sounds right

- **Speed is a real slow-down, not a time-stretch.** At 70% the audio is simply played slower,
  the way a turntable or tape deck does it, so there are no processing artifacts at all on the
  classic setting. A low-pass filter tracks the speed to remove resampling images.
- **Pitch and key lock use [Signalsmith Stretch](https://signalsmith-audio.co.uk/code/stretch/)**,
  a modern, high-quality pitch shifter (MIT licensed). The work order suggested SoundTouchJS or
  Tone.js. Signalsmith was picked because it sounds cleaner on full mixes. It always runs at
  its full-quality setting: the cheaper setting measured about 33 dB worse on a sustained tone.
  The unprocessed path is delayed to match the shifter's latency, so moving the pitch slider
  off zero (or back) is seamless.
- **Chops land on the beat.** The beat tracker estimates tempo by checking which candidate
  repeats at the beat, the half bar and the bar, then tracks beats by dynamic programming and
  snaps steady songs to a straight grid. Every cut and every jump target sits on that grid
  (half-beat resolution), scheduled to the sample.
- **No clicks, no dips.** Each splice ends 6 ms before the beat so the drum hit stays whole.
  The jump target is nudged by up to 2 ms so the waveforms line up, then a 10 ms crossfade is
  shaped by how alike the two sides are.

## Measured

Run against a synthetic test song with a known grid (87.3 BPM, first beat at 0.42 s, swung
hats, a syncopated kick, a formant-synth vocal and loud mastering) and against pure tones:

- tempo 87.296 BPM, every beat within 5.2 ms (mean 3.5 ms), all 28 bar lines correct
- decodes and analyses identically from wav, mp3, flac, ogg, m4a and mp4
- pitch within 5 cents in every mode (vinyl, key lock, semitones, octaves)
- chop splices: no clicks (peak curvature 1.05× a clean resample), level steady to ±0.1%
- live run with chops, speed and pitch changes, key lock, loop and seek: no missed beats,
  no clicks
- a 79 s track renders at 70% in about 0.4 s; MP3 encoding runs about 47× real time

v2 additions, measured the same way:

- Live chain at rest is sample-exact (Easy mode sounds exactly like v1)
- EQ kill −48 dB on its band (others move 0.04 dB); filter sweeps −57 dB / −52 dB
- echo lands on the beat division to 0.1 ms; copy-of-A lag exact to 0.1 ms
- gray tape wobble ±1.2%; reverb and hiss present; render keeps the echo tail
- rolls and reverse drop back to the exact slip position (0.0 ms); brake ends where a linear
  slow-down puts it; tape start reaches speed (1.000×); spinback lands on a beat
- glitch hunt with roll, cue jump, filter, echo, EQ and a chop on a pure sine: roughness median
  1.05×, worst 1.25× (a click reads over 20×)
- Songs: save, reload with settings, grid fix and cues restored, cached open of a 79 s song in
  about 240 ms, rename, delete, queue
- phone emulation (Pixel 7) with the CPU slowed 4×, visualizer on: about 29 fps, no late beats,
  no long main-thread tasks, no audio dropouts, chopped library track exported

v3 additions:

- two decks at different tempos (92 and 100 BPM), Deck A screwed to 70%, recorded through the
  real output: every Deck B beat lands on a Deck A beat, median offset 0.1 ms, 90% within
  0.5 ms. That held through a speed change and a 1-beat chop. One beat was off right after a
  ½-beat chop, then B re-synced on the next beat.
- sample pads land on Deck A's beat to 0.01 ms, and choke each other
- mic chain (fed a test tone, since headless tests have no microphone): correct level, screwed
  voice −4 st within 1.5 cents, ducking dips the music to 0.35 and brings it back, echo send

Still not done: the real-track and real-phone tests from the work orders, Mitchel's Suno song
"End of the Day" (V2) on an actual phone. Load it and judge it by ear. The tests above are
objective checks, not Houston ears.

## Tests

```sh
pip install numpy                 # test song generator
python3 tests/make_test_song.py   # writes tests/assets/ (needs ffmpeg)
python3 -m http.server 8765 --bind 127.0.0.1    # from the repo folder, in a second terminal
node tests/run_tests.js http://localhost:8765/       # v1: engine, beats, pitch, splices, export
node tests/run_v2_tests.js http://localhost:8765/    # v2: Live FX + pads, Songs, phone + visuals
node tests/run_v3_tests.js http://localhost:8765/    # v3: Deck B sync, sample pads, mic chain
```

Needs Node with Playwright and Chromium. Other scripts in `tests/`: `analyze_node.js` (beat
tracker on a WAV, no browser), `file_protocol.js`, `url_loading.js`, `bench_shifter.js`,
`screenshots.js`.

## Files

```
index.html      page and styles
app.js          audio engine, beat tracking, chops, performance moves, UI, export
live.js         Live mode: pads, crossfader and channel faders, EQ, filter, echo, reverb, gray tape
deckb.js        Deck B: second turntable (track, sample pads, copy of A), sync and phase lock
mic.js          microphone: level, screwed voice, echo/reverb sends, talk-over ducking
library.js      Songs library (IndexedDB), per-song settings, queue
viz.js          visualizer and animated background
vendor/         Signalsmith Stretch, WASM LAME encoder, lamejs fallback (see vendor/README.md)
tests/          test song generator and browser test suite
```

## Notes and limits

- On iPhone, the ringer switch can mute web audio. Chop Shop asks Safari to treat it as media
  playback (iOS 17+), but this hasn't been checked on a real iPhone yet.
- Very long files use a lot of memory: a 10-minute track is held in memory as raw audio.
- Record skips the time while playback is paused.
- In the hosted copy, Songs are stored in that browser only, like any website's saved data.

## Credits

Presets are a tribute to DJ Screw and Michael "5000" Watts. Chop Shop isn't affiliated with
either. Pitch engine: Signalsmith Stretch (MIT). MP3: LAME (LGPL) via wasm-media-encoders
(MIT) and lamejs (LGPL). Fonts: Bungee, VT323, Permanent Marker, Barlow Condensed (Google
Fonts, OFL).

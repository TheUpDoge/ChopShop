# Chop Shop

Chopped and screwed in the browser. Drop in a track, slow it into the Screw zone, chop it on
the beat, and export the tape. Chopped up, not slopped up.

Everything runs on your device. No server, no uploads, no account.

## Run it

Pick one:

1. **Double-click `index.html`.** It works straight from disk and offline. All the audio code
   is in this folder. Only the fonts come from Google Fonts, and the page falls back to system
   fonts without them.
2. **Serve the folder** (needed only if a browser is strict about `file://`):
   ```sh
   cd chop-shop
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
| **Export: Render track** | Renders the whole track with your speed, pitch, key and autochop settings, faster than real time. |
| **Export: Record** | Records exactly what you play, manual chops included. Hit Record, perform, hit Stop. |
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

Not yet done: the first real-track test from the work order, Mitchel's Suno song
"End of the Day" (V2). Load it and judge it by ear. The tests above are objective checks, not
Houston ears.

## Tests

```sh
pip install numpy                 # test song generator
python3 tests/make_test_song.py   # writes tests/assets/ (needs ffmpeg)
python3 -m http.server 8765       # from the folder that contains chop-shop/
node chop-shop/tests/run_tests.js http://localhost:8765/chop-shop/
```

Needs Node with Playwright and Chromium. Other scripts in `tests/`: `analyze_node.js` (beat
tracker on a WAV, no browser), `file_protocol.js`, `url_loading.js`, `bench_shifter.js`,
`screenshots.js`.

## Files

```
index.html      page and styles
app.js          audio engine, beat tracking, chops, UI, export
vendor/         Signalsmith Stretch, WASM LAME encoder, lamejs fallback (see vendor/README.md)
tests/          test song generator and browser test suite
```

## Notes and limits

- On iPhone, the ringer switch can mute web audio. Chop Shop asks Safari to treat it as media
  playback (iOS 17+), but this hasn't been checked on a real iPhone yet.
- Very long files use a lot of memory: a 10-minute track is held in memory as raw audio.
- Record skips the time while playback is paused.

## Credits

Presets are a tribute to DJ Screw and Michael "5000" Watts. Chop Shop isn't affiliated with
either. Pitch engine: Signalsmith Stretch (MIT). MP3: LAME (LGPL) via wasm-media-encoders
(MIT) and lamejs (LGPL). Fonts: Bungee, VT323, Permanent Marker, Barlow Condensed (Google
Fonts, OFL).

Working title "Chop Shop" until Mitchel picks a name.

# Vendored libraries

Kept as local files so Chop Shop runs offline and straight from disk.

| File | What | Version | License |
|---|---|---|---|
| `SignalsmithStretch.js` | Pitch shifting / time stretching (WASM in an AudioWorklet) | signalsmith-stretch 1.3.2 | MIT |
| `WasmMediaEncoder.min.js` | JS wrapper for the WASM MP3 encoder | wasm-media-encoders 0.7.0 (UMD build) | MIT |
| `mp3-wasm.js` | LAME compiled to WASM, inlined as a base64 data URL | wasm-media-encoders 0.7.0 (`wasm/mp3.wasm`) | LAME: LGPL |
| `lame.min.js` | Pure-JS LAME port, used only if WASM is unavailable | lamejs 1.2.1 | LGPL-3.0 |

## Modifications

`SignalsmithStretch.js` has one patch, marked `[Chop Shop patch]`: if loading the AudioWorklet
module from a `blob:` URL fails (Chromium refuses that for pages opened from `file://`), it
retries with a `data:` URL. Nothing else is changed.

`mp3-wasm.js` is the unmodified `mp3.wasm` binary, base64-encoded into a script so it can be
loaded from `file://` without `fetch()`.

License texts are in `licenses/`. Both LGPL libraries are kept as separate, unmodified files
that can be swapped for other builds.

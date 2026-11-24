#!/usr/bin/env python3
"""Generate a synthetic test song with a known beat grid.

The song deliberately uses an awkward tempo (87.3 BPM), a non-zero first-beat offset, a
swung hi-hat, a formant-synth "vocal" and loud mastering (peaks near 0 dBFS, like a Suno
export) so the beat tracker and the pitch engine get a realistic workout.

Writes test_song.wav plus mp3 / m4a / mp4 (with a video track) / ogg / flac copies via
ffmpeg, and truth.json with the exact beat and downbeat times.
"""
import json
import os
import subprocess
import sys

import numpy as np

SR = 44100
BPM = 87.3
OFFSET = 0.42          # seconds of lead-in before beat 1
BARS = 28
rng = np.random.default_rng(7)

beat = 60.0 / BPM
bar = 4 * beat
dur = OFFSET + BARS * bar + 2.0
n = int(dur * SR)
L = np.zeros(n)
Rch = np.zeros(n)


def add(sig, t, pan=0.0, gain=1.0):
    i = int(round(t * SR))
    if i >= n:
        return
    sig = sig[: n - i] * gain
    L[i:i + len(sig)] += sig * np.sqrt(0.5 * (1 - pan))
    Rch[i:i + len(sig)] += sig * np.sqrt(0.5 * (1 + pan))


def kick():
    t = np.arange(int(0.45 * SR)) / SR
    f = 45 + 95 * np.exp(-t / 0.035)
    ph = 2 * np.pi * np.cumsum(f) / SR
    return np.sin(ph) * np.exp(-t / 0.16) * 1.0


def snare():
    t = np.arange(int(0.25 * SR)) / SR
    nz = rng.standard_normal(len(t))
    # crude band-pass via differencing + smoothing
    nz = np.convolve(np.diff(nz, prepend=0), np.ones(3) / 3, mode="same")
    body = np.sin(2 * np.pi * 190 * t) * np.exp(-t / 0.05)
    return (0.5 * nz * np.exp(-t / 0.07) + 0.6 * body) * 0.9


def hat(v):
    t = np.arange(int(0.06 * SR)) / SR
    nz = np.diff(rng.standard_normal(len(t) + 1)) * 0.5
    return nz * np.exp(-t / 0.012) * 0.22 * v


def tone(freq, length, partials=((1, 1.0), (2, 0.3), (3, 0.1)), a=0.008, d=1.2):
    t = np.arange(int(length * SR)) / SR
    s = sum(g * np.sin(2 * np.pi * freq * m * t) for m, g in partials)
    env = np.minimum(1, t / a) * np.exp(-t / d)
    return s * env


def saw_bass(freq, length):
    t = np.arange(int(length * SR)) / SR
    s = sum(((-1) ** (k + 1)) * np.sin(2 * np.pi * freq * k * t) / k for k in range(1, 8))
    env = np.minimum(1, t / 0.01) * np.minimum(1, (length - t) / 0.03)
    return s * env * 0.5


def voice(freq, length, vowel=(700, 1200, 2600)):
    """Glottal-ish pulse train through three formant resonators, with vibrato."""
    t = np.arange(int(length * SR)) / SR
    vib = 1 + 0.012 * np.sin(2 * np.pi * 5.4 * t) * np.minimum(1, t / 0.25)
    ph = np.cumsum(freq * vib) / SR
    src = sum(np.sin(2 * np.pi * k * ph) / k ** 1.2 for k in range(1, 30))
    out = np.zeros_like(src)
    for fc, bw in zip(vowel, (90, 110, 160)):
        r = np.exp(-np.pi * bw / SR)
        w = 2 * np.pi * fc / SR
        a1, a2 = -2 * r * np.cos(w), r * r
        y = np.zeros_like(src)
        y1 = y2 = 0.0
        for i, xv in enumerate(src):
            yv = xv - a1 * y1 - a2 * y2
            y[i] = yv
            y2, y1 = y1, yv
        out += y / (np.max(np.abs(y)) + 1e-9)
    env = np.minimum(1, t / 0.035) * np.minimum(1, (length - t) / 0.06)
    # a consonant-like noise burst at the start of the syllable
    cons = rng.standard_normal(len(t)) * np.exp(-t / 0.012) * 0.25
    return (out / 3 + cons) * env * 0.5


def midi(m):
    return 440.0 * 2 ** ((m - 69) / 12)


chords = [[53, 56, 60, 63], [49, 53, 56, 60], [46, 49, 53, 56], [48, 52, 55, 58]]
roots = [41, 37, 34, 36]
melody = [(0, 72, 0.9), (1, 70, 0.45), (1.5, 68, 0.45), (2, 67, 1.6), (4, 68, 0.9), (5, 67, 0.45),
          (5.5, 65, 0.45), (6, 63, 1.8), (8, 65, 0.9), (9, 67, 0.9), (10, 68, 0.9), (11, 70, 0.9),
          (12, 72, 1.4), (14, 67, 1.8)]
vowels = [(700, 1200, 2600), (400, 2000, 2550), (500, 900, 2400), (300, 870, 2250)]

kick_s, snare_s = kick(), snare()
beats, downbeats = [], []
for b in range(BARS):
    t0 = OFFSET + b * bar
    downbeats.append(t0)
    for q in range(4):
        beats.append(t0 + q * beat)
    ch = b % 4
    full = 2 <= b < BARS - 2
    for m in chords[ch]:
        add(tone(midi(m + 12), bar * 0.95), t0, pan=(m % 5 - 2) / 5, gain=0.07)
    if 1 <= b < BARS - 1:
        for e in range(8):
            swing = beat * 0.07 if e % 2 else 0
            add(hat(0.6 if e % 2 else 1.0), t0 + e * beat / 2 + swing, pan=0.3)
    if full:
        for s16 in (0, 7, 10):
            add(kick_s, t0 + s16 * beat / 4, gain=0.95)
        add(snare_s, t0 + beat, gain=0.8)
        add(snare_s, t0 + 3 * beat, gain=0.8)
        add(saw_bass(midi(roots[ch]), beat * 1.5), t0, gain=0.55)
        add(saw_bass(midi(roots[ch]), beat * 0.5), t0 + 1.75 * beat, gain=0.55)
        add(saw_bass(midi(roots[ch] + 12), beat * 1.2), t0 + 2.5 * beat, gain=0.45)
    if 6 <= b < BARS - 2:
        pb = (b - 6) % 4
        for k, (bp, m, ln) in enumerate(melody):
            if int(bp // 4) == pb:
                add(voice(midi(m), ln * beat, vowels[k % 4]), t0 + (bp % 4) * beat, gain=0.55)

# Loud "mastering": normalise, soft-clip, normalise to -0.1 dBFS.
mix = np.stack([L, Rch])
mix /= np.max(np.abs(mix)) + 1e-9
mix = np.tanh(2.2 * mix) / np.tanh(2.2)
mix *= 10 ** (-0.1 / 20) / np.max(np.abs(mix))

out_dir = os.path.join(os.path.dirname(os.path.abspath(__file__)), "assets")
os.makedirs(out_dir, exist_ok=True)
wav = os.path.join(out_dir, "test_song.wav")
pcm = (np.clip(mix.T, -1, 1) * 32767).astype("<i2")
import wave
with wave.open(wav, "wb") as w:
    w.setnchannels(2)
    w.setsampwidth(2)
    w.setframerate(SR)
    w.writeframes(pcm.tobytes())

ff = ["ffmpeg", "-y", "-loglevel", "error"]
subprocess.run(ff + ["-i", wav, "-c:a", "libmp3lame", "-b:a", "192k", os.path.join(out_dir, "test_song.mp3")], check=True)
subprocess.run(ff + ["-i", wav, "-c:a", "aac", "-b:a", "192k", os.path.join(out_dir, "test_song.m4a")], check=True)
subprocess.run(ff + ["-f", "lavfi", "-i", f"color=c=purple:s=320x240:d={dur:.2f}", "-i", wav, "-shortest",
                     "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k",
                     os.path.join(out_dir, "test_song.mp4")], check=True)
subprocess.run(ff + ["-i", wav, "-c:a", "libvorbis", "-q:a", "5", os.path.join(out_dir, "test_song.ogg")], check=True)
subprocess.run(ff + ["-i", wav, "-c:a", "flac", os.path.join(out_dir, "test_song.flac")], check=True)

# A pure 440 Hz tone (with a click track for the grid) for pitch-accuracy checks.
t = np.arange(int(20 * SR)) / SR
tone440 = 0.4 * np.sin(2 * np.pi * 440 * t)
for k in range(int(20 / 0.5)):
    i = int(k * 0.5 * SR)
    tone440[i:i + 200] += np.hanning(400)[200:] * 0.5 * np.sin(2 * np.pi * 2000 * np.arange(200) / SR)
pcm = (np.clip(np.stack([tone440, tone440]).T, -1, 1) * 32767).astype("<i2")
with wave.open(os.path.join(out_dir, "tone440.wav"), "wb") as w:
    w.setnchannels(2)
    w.setsampwidth(2)
    w.setframerate(SR)
    w.writeframes(pcm.tobytes())

json.dump({"bpm": BPM, "offset": OFFSET, "beats": beats, "downbeats": downbeats, "duration": dur},
          open(os.path.join(out_dir, "truth.json"), "w"), indent=1)
print(f"wrote {out_dir}: {dur:.1f}s at {BPM} BPM, {len(beats)} beats")

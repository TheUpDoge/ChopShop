/* Chop Shop mic: talk or rap over the mix, like the freestyles on the gray tapes.
 *
 * mic -> level -> high-pass -> [dry | screwed voice (Signalsmith, pitched down)] -> Live chain mic
 * input (joins the mix after the music's EQ and filter, with its own echo and reverb sends).
 * Talk-over ducking dips the music while the mic is hot. Record captures the mic with the mix.
 */
(() => {
'use strict';
const CS = window.ChopShop;
if (!CS) return;
const { S } = CS;
const Live = () => window.ChopShopLive;
const $ = (id) => document.getElementById(id);
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));

const M = {
  on: false, starting: false, stream: null, src: null, G: null,
  level: 70, screw: 0, echo: false, reverb: false, duck: false, headphones: false,
  stretch: null, wetOn: false, wetTimer: 0, timer: 0, rmsDb: -120, ducked: false, holdUntil: 0,
  buf: null,
};

function setStatus(msg, kind) { const el = $('micStatus'); if (!el) return; el.textContent = msg || ''; el.className = 'status' + (kind ? ' ' + kind : ''); }
const levelGain = () => 2 * Math.pow(M.level / 100, 2);   // 0 to +6 dB

function graph(ctx, G) {
  const gain = (v) => { const n = ctx.createGain(); n.gain.value = v; return n; };
  const N = M.G = {};
  N.level = gain(levelGain());
  N.hp = ctx.createBiquadFilter(); N.hp.type = 'highpass'; N.hp.frequency.value = 90; N.hp.Q.value = -3;
  N.dry = gain(1); N.wet = gain(0); N.out = gain(1);
  N.meter = ctx.createAnalyser(); N.meter.fftSize = 1024;
  N.level.connect(N.hp); N.hp.connect(N.dry); N.dry.connect(N.out); N.wet.connect(N.out); N.hp.connect(N.meter);
  if (G.fx) N.out.connect(G.fx.micIn);
  M.buf = new Float32Array(N.meter.fftSize);
}

async function start() {
  if (M.on || M.starting) return;
  if (!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia)) {
    setStatus(window.isSecureContext ? "This browser doesn't allow microphone input." : 'The mic needs the page to be served over https or localhost.', 'err');
    return;
  }
  M.starting = true;
  const ctx = CS.ensureCtx();
  if (ctx.state !== 'running') { try { await ctx.resume(); } catch (e) { /* gesture */ } }
  try {
    M.stream = await navigator.mediaDevices.getUserMedia({ audio: {
      echoCancellation: !M.headphones, noiseSuppression: !M.headphones, autoGainControl: false, channelCount: 1,
    } });
  } catch (e) {
    M.starting = false;
    const name = e && e.name;
    setStatus(CS.inArtifact()
      ? "The hosted copy of Chop Shop can't use the microphone. Open the app from the repo or your own copy to use the mic."
      : name === 'NotAllowedError' ? 'Microphone permission was turned down. Allow it in the browser’s site settings, then try again.'
      : name === 'NotFoundError' ? 'No microphone found. Plug one in, then try again.'
      : "Couldn't open the microphone: " + ((e && e.message) || name || 'unknown error'), 'err');
    render();
    return;
  }
  M.src = ctx.createMediaStreamSource(M.stream);
  M.src.connect(M.G.level);
  M.on = true; M.starting = false;
  applyFx();
  applyScrew();
  clearInterval(M.timer);
  M.timer = setInterval(meter, 40);
  setStatus(M.headphones ? 'Mic on. Headphones mode: no echo cancelling, cleanest sound.' : 'Mic on. Use headphones to stop feedback, then switch on Headphones mode for the cleanest sound.', 'ok');
  render();
}
function stop() {
  if (M.src) { try { M.src.disconnect(); } catch (e) { /* gone */ } }
  if (M.stream) M.stream.getTracks().forEach((t) => t.stop());
  M.src = null; M.stream = null; M.on = false;
  clearInterval(M.timer);
  setDuck(false, true);
  M.rmsDb = -120;
  render();
}

// Level meter + talk-over ducking (runs on a timer, so it keeps working with animations off).
function meter() {
  if (!M.on || !M.G) return;
  M.G.meter.getFloatTimeDomainData(M.buf);
  let s = 0; for (let i = 0; i < M.buf.length; i++) s += M.buf[i] * M.buf[i];
  const db = 10 * Math.log10(s / M.buf.length + 1e-12);
  M.rmsDb = db;
  const bar = $('micMeterBar');
  if (bar) { bar.style.width = clamp((db + 60) / 60 * 100, 0, 100) + '%'; bar.classList.toggle('hot', db > -6); }
  if (M.duck) {
    const now = performance.now();
    if (db > -40) { M.holdUntil = now + 350; if (!M.ducked) setDuck(true); }
    else if (M.ducked && now > M.holdUntil) setDuck(false);
  }
}
function setDuck(on, immediate) {
  M.ducked = on;
  const fx = Live() && Live().fx();
  if (!fx || !S.ctx) return;
  const p = fx.duck.gain, now = S.ctx.currentTime;
  p.cancelScheduledValues(now);
  p.setValueAtTime(p.value, now);
  if (immediate) p.setValueAtTime(on ? 0.35 : 1, now + 0.01);
  else p.setTargetAtTime(on ? 0.35 : 1, now, on ? 0.03 : 0.18);   // about −9 dB, quick down, gentle up
}

function applyFx() {
  const fx = Live() && Live().fx();
  if (!fx || !S.ctx) return;
  const now = S.ctx.currentTime;
  fx.micEcho.gain.setTargetAtTime(M.on && M.echo ? 0.6 : 0, now, 0.02);
  fx.micRev.gain.setTargetAtTime(M.on && M.reverb ? 0.5 : 0, now, 0.02);
  const L = Live();
  if (L.P.micRevOn !== (M.reverb && M.on)) { L.P.micRevOn = M.reverb && M.on; L.apply(); }
  M.G.level.gain.setTargetAtTime(levelGain(), now, 0.02);
}

// Screwed voice: pitch the mic down live through its own Signalsmith Stretch.
async function applyScrew() {
  const need = M.on && M.screw < -0.01;
  if (need && !M.stretch && S.stretchReady && window.SignalsmithStretch) {
    try {
      const n = await window.SignalsmithStretch(S.ctx);
      await n.schedule({ active: false, semitones: 0 });
      M.G.hp.connect(n); n.connect(M.G.wet);
      M.stretch = n;
    } catch (e) { setStatus('Screwed voice needs AudioWorklet, which this browser lacks.', 'err'); return; }
  }
  const st = M.stretch;
  if (!st) return;
  const now = S.ctx.currentTime, L = CS.dryLat();
  st.schedule({ semitones: M.screw });
  if (need && !M.wetOn) {
    M.wetOn = true; clearTimeout(M.wetTimer);
    st.schedule({ active: true, semitones: M.screw });
    CS.rampGain(M.G.dry.gain, 0, now + 2 * L + 0.03, 0.04);
    CS.rampGain(M.G.wet.gain, 1, now + 2 * L + 0.03, 0.04);
  } else if (!need && M.wetOn) {
    M.wetOn = false;
    CS.rampGain(M.G.wet.gain, 0, now + 0.01, 0.04);
    CS.rampGain(M.G.dry.gain, 1, now + 0.01, 0.04);
    M.wetTimer = setTimeout(() => { if (!M.wetOn) st.schedule({ active: false }); }, 800);
  }
}

function render() {
  if (!$('micOn')) return;
  const press = (id, on, a, b) => { const el = $(id); el.setAttribute('aria-pressed', String(on)); el.textContent = on ? a : b; };
  press('micOn', M.on, 'Mic on', 'Mic off');
  press('micEcho', M.echo, 'On', 'Off');
  press('micRev', M.reverb, 'On', 'Off');
  press('micDuck', M.duck, 'On', 'Off');
  press('micPhones', M.headphones, 'On', 'Off');
  $('micLevel').value = String(M.level);
  $('micLevel-r').textContent = (20 * Math.log10(levelGain() + 1e-9)).toFixed(1) + ' dB';
  $('micScrew').value = String(M.screw);
  $('micScrew-r').textContent = M.screw < -0.01 ? '−' + Math.abs(M.screw) + ' st' : 'Off';
  if (!M.on) { const bar = $('micMeterBar'); if (bar) bar.style.width = '0%'; }
}

CS.register({
  graph,
  mode(m) { if (m !== 'live' && M.on) { stop(); setStatus('Mic turned off with Easy mode.'); } },
});

function bind() {
  if (!$('micOn')) return;
  $('micOn').addEventListener('click', () => (M.on ? stop() : start()));
  $('micLevel').addEventListener('input', () => { M.level = +$('micLevel').value; applyFx(); render(); });
  $('micScrew').addEventListener('input', () => { M.screw = +$('micScrew').value; applyScrew(); render(); });
  $('micScrew').addEventListener('dblclick', () => { M.screw = 0; applyScrew(); render(); });
  $('micEcho').addEventListener('click', () => { M.echo = !M.echo; applyFx(); render(); });
  $('micRev').addEventListener('click', () => { M.reverb = !M.reverb; applyFx(); render(); });
  $('micDuck').addEventListener('click', () => { M.duck = !M.duck; if (!M.duck) setDuck(false); render(); });
  $('micPhones').addEventListener('click', async () => {
    M.headphones = !M.headphones;
    render();
    if (M.on) { stop(); await start(); }   // echo cancelling is fixed when the mic opens, so reopen it
  });
  render();
}
// Feed any audio node in as the mic (used by the tests, and handy for a line-in later).
function useSource(node) {
  CS.ensureCtx();
  node.connect(M.G.level);
  M.src = node; M.on = true;
  applyFx(); applyScrew();
  clearInterval(M.timer); M.timer = setInterval(meter, 40);
  render();
}
window.ChopShopMic = { M, start, stop, applyScrew, applyFx, setDuck, useSource, render };
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind); else bind();
})();

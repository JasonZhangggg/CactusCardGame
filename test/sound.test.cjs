#!/usr/bin/env node
// Sound engine checks. Renders every sound offline in real Chromium and measures the samples.
//
//   npx wrangler dev --port 8800 &
//   node test/sound.test.cjs [baseUrl]      (default http://localhost:8800/)
//
// This proves levels, lengths, clicks and clipping. It cannot prove a sound is pleasant: that needs ears.

const { chromium } = require('playwright');

const BASE = (process.argv.slice(2).find((a) => !a.startsWith('--')) || 'http://localhost:8800/').replace(/\/?$/, '/');

// Longest each sound may ring, in seconds, measured to -70 dBFS. Most are taps; only the musical cues ring.
const MAX_LEN = {
  tap: 0.06, deal: 0.08, draw: 0.2, flip: 0.1, place: 0.12, swap: 0.25, peek: 0.3, ace: 0.25,
  match: 0.45, miss: 0.35, turn: 0.7, nudgeSend: 0.18, nudged: 0.3, cactus: 0.7, win: 0.8, lose: 0.75,
  error: 0.2, join: 0.35, drop: 0.08, pickup: 0.06,
};
const HEADROOM_DB = -3;   // no single sound peaks above this
const SILENT_DB = -50;    // anything quieter than this counts as silent
const STACK_DB = -1;      // 40 stacked sounds through the limiter stay below this

let failures = 0;
function check(cond, msg) { console.log(`${cond ? 'PASS' : 'FAIL'} ${msg}`); if (!cond) failures++; }
const db = (x) => (x > 0 ? 20 * Math.log10(x) : -Infinity);
const f1 = (x) => (Number.isFinite(x) ? x.toFixed(1) : String(x));

// Runs in the page. Renders through the real output chain (what players hear) and raw (what the sound itself makes).
function inPage() {
  const SR = 48000;
  function stats(buf, end) {
    const L = buf.getChannelData(0), R = buf.getChannelData(1), n = L.length, thr = Math.pow(10, -70 / 20);
    const W = Math.round(0.03 * SR), endI = Math.min(n, Math.round(end * SR));
    let peak = 0, last = -1, startMax = 0, tailMax = 0, preEndMax = 0, sq = 0, rms = 0;
    for (let i = 0; i < n; i++) {
      const a = Math.max(Math.abs(L[i]), Math.abs(R[i])), m = (L[i] + R[i]) / 2;
      if (a > peak) peak = a;
      if (a > thr) last = i;
      if (i < Math.round(0.00025 * SR)) startMax = Math.max(startMax, a);
      if (i >= endI) tailMax = Math.max(tailMax, a);
      if (i >= endI - Math.round(0.003 * SR) && i < endI) preEndMax = Math.max(preEndMax, a);
      sq += m * m;
      if (i >= W) { const o = (L[i - W] + R[i - W]) / 2; sq -= o * o; }
      if (i >= W - 1) rms = Math.max(rms, Math.sqrt(Math.max(sq, 0) / W));
    }
    return { peak, len: (last + 1) / SR, first: Math.max(Math.abs(L[0]), Math.abs(R[0])), startMax, tailMax, preEndMax, rms };
  }
  window.__measure = async (name) => {
    const raw = new OfflineAudioContext(2, SR * 1.5, SR);
    const v = Sfx.build(raw, raw.destination, name, 0, {});
    const rawStats = stats(await raw.startRendering(), v.end);
    const live = new OfflineAudioContext(2, SR * 1.5, SR);
    Sfx.build(live, Sfx.chain(live), name, 0, {});
    const out = stats(await live.startRendering(), 99);
    return { end: v.end, raw: rawStats, out };
  };
  window.__stack = async (name, n, spacing, opts) => {
    const c = new OfflineAudioContext(2, SR * (n * spacing + 1.5), SR);
    const e = Sfx.engine(c);
    let played = 0;
    for (let i = 0; i < n; i++) if (e.play(name, { ...opts(i), delay: i * spacing })) played++;
    return { ...stats(await c.startRendering(), 99), played };
  };
}

(async () => {
  const browser = await chromium.launch();
  const ctx = await browser.newContext();
  await ctx.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.fulfill({ status: 200, contentType: 'text/css', body: '' }));
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

  await page.goto(BASE + 'sounds');
  await page.evaluate(inPage);

  // Before any gesture: silent no-op, no throw, no context.
  const pre = await page.evaluate(() => {
    try { Sfx.play('turn'); Sfx.play('nope'); Sfx.play('deal', { delay: 0.1, pitch: 2, gain: 1 }); return { ok: true, state: Sfx.state, voices: Sfx.voices }; } catch (e) { return { ok: false, err: String(e) }; }
  });
  check(pre.ok && pre.state === 'locked' && pre.voices === 0, `play() before a gesture is a silent no-op (state ${pre.state}, voices ${pre.voices})`);

  const names = await page.evaluate(() => Sfx.names.slice());
  check(names.length === Object.keys(MAX_LEN).length && Object.keys(MAX_LEN).every((n) => names.includes(n)), `Sfx.names lists every required sound (${names.length})`);

  const m = {};
  for (const name of names) {
    const r = (m[name] = await page.evaluate((n) => window.__measure(n), name));
    const pk = db(r.out.peak), rawPk = db(r.raw.peak);
    const bad = [];
    if (!(pk > SILENT_DB)) bad.push(`silent (${f1(pk)} dB)`);
    if (!(pk < HEADROOM_DB && rawPk < HEADROOM_DB)) bad.push(`too hot (${f1(rawPk)} raw, ${f1(pk)} out)`);
    if (!(r.raw.len <= (MAX_LEN[name] ?? 0.25))) bad.push(`too long (${r.raw.len.toFixed(3)} s)`);
    if (!(r.raw.len <= r.end + 0.005)) bad.push(`rings past its scheduled end (${r.raw.len.toFixed(3)} > ${r.end.toFixed(3)})`);
    // A click is a step: the first sample must be ~0 and the attack must take at least ~0.4 ms to reach full level.
    if (!(r.raw.first < 1e-3 && r.raw.startMax < 0.35 * r.raw.peak)) bad.push(`starts with a step (${r.raw.first.toFixed(4)}, ${(r.raw.startMax / r.raw.peak).toFixed(2)} of peak in 0.25 ms)`);
    if (!(r.raw.preEndMax < 0.01 && r.raw.tailMax < 1e-4)) bad.push(`ends with a step (${r.raw.preEndMax.toFixed(4)} / ${r.raw.tailMax.toExponential(1)})`);
    check(!bad.length, `${name.padEnd(9)} peak ${f1(pk).padStart(5)} dBFS, rms ${f1(db(r.out.rms)).padStart(5)}, ${(r.raw.len * 1000).toFixed(0).padStart(3)} ms${bad.length ? ': ' + bad.join(', ') : ''}`);
  }
  const lift = db(m.turn.out.rms) - db(m.tap.out.rms), liftPk = db(m.turn.out.peak) - db(m.tap.out.peak);
  check(lift >= 9 && liftPk >= 9, `turn is clearly louder than tap (+${f1(lift)} dB rms, +${f1(liftPk)} dB peak)`);

  const nudges = await page.evaluate(() => window.__stack('nudgeSend', 40, 1 / 40, (i) => ({ step: Math.min(i, 8) })));
  check(db(nudges.peak) < STACK_DB, `40 nudgeSend in one second stay unclipped (peak ${f1(db(nudges.peak))} dBFS, ${nudges.played} voices)`);
  const deal = await page.evaluate(() => window.__stack('deal', 40, 0.045, () => ({})));
  check(db(deal.peak) < STACK_DB, `40 staggered deals stay unclipped (peak ${f1(db(deal.peak))} dBFS, ${deal.played} voices)`);
  const wall = await page.evaluate(() => window.__stack('match', 40, 0, () => ({ gain: 1.5 })));
  check(db(wall.peak) < STACK_DB && wall.played <= 14, `40 simultaneous loudest matches are capped and unclipped (peak ${f1(db(wall.peak))} dBFS, ${wall.played} voices)`);

  // A gesture unlocks the shared context.
  await page.mouse.click(5, 300);
  await page.waitForFunction(() => Sfx.state === 'running', null, { timeout: 5000 }).catch(() => {});
  check((await page.evaluate(() => Sfx.state)) === 'running', 'after a click the context is running');
  const live = await page.evaluate(async () => {
    try {
      Sfx.play('nope'); Sfx.play('tap', { delay: NaN, pitch: -3, gain: Infinity }); Sfx.play('tap', null);
      for (let i = 0; i < 40; i++) setTimeout(() => Sfx.play('nudgeSend', { step: i }), i * 25);
      await new Promise((r) => setTimeout(r, 500));
      const during = Sfx.voices;
      await new Promise((r) => setTimeout(r, 1500));
      return { ok: true, during, after: Sfx.voices };
    } catch (e) { return { ok: false, err: String(e) }; }
  });
  check(live.ok && live.during > 0 && live.during <= 14, `live play() survives bad input and caps voices (${live.during} during a mash)`);
  check(live.ok && live.after === 0, `every voice is released after it ends (${live.after} left)`);

  // Mute persists across a reload, and defaults to on.
  check((await page.evaluate(() => Sfx.muted)) === false, 'sound defaults to on');
  await page.click('#mute');
  check((await page.evaluate(() => Sfx.muted)) === true, 'the mute button mutes');
  await page.reload();
  const after = await page.evaluate(() => ({ muted: Sfx.muted, pressed: document.querySelector('#mute').getAttribute('aria-pressed') }));
  check(after.muted === true && after.pressed === 'true', 'mute persists across a reload');
  await page.click('#mute');
  await page.reload();
  check((await page.evaluate(() => Sfx.muted)) === false, 'unmute persists across a reload');

  const blocked = await browser.newContext();
  const bp = await blocked.newPage();
  await bp.addInitScript(() => {
    Object.defineProperty(window, 'localStorage', { get() { throw new Error('blocked'); } });
    delete window.AudioContext; delete window.webkitAudioContext;
  });
  await bp.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.fulfill({ status: 200, contentType: 'text/css', body: '' }));
  const bErrors = [];
  bp.on('pageerror', (e) => bErrors.push(e.message));
  await bp.goto(BASE + 'sounds');
  await bp.mouse.click(5, 300);
  const b = await bp.evaluate(() => { try { Sfx.play('turn'); Sfx.toggle(); return Sfx.state; } catch (e) { return 'threw ' + e; } });
  check(b === 'unsupported' && !bErrors.length, `no Web Audio and no localStorage is tolerated (${b}${bErrors.length ? ', ' + bErrors[0] : ''})`);

  check(!errors.length, `no page errors${errors.length ? ': ' + errors.join(' | ') : ''}`);
  await browser.close();
  console.log(failures ? `\n${failures} failed` : '\nall passed');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

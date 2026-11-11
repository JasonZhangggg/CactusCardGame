#!/usr/bin/env node
// End-to-end suite for Cactus. Plays real games in real (headless Chromium) browsers.
//
//   cd /home/user/cactus-cf && npx wrangler dev --port 8790 --var TEST_HOOKS:1 &
//   node test/e2e.cjs [baseUrl]            (default http://localhost:8790/)
//   node test/e2e.cjs [baseUrl] --only=queen,ace   (run scenarios whose name contains a filter)
//
// Each scenario prints "PASS name" or "FAIL name: reason". Exit code is non-zero on any failure.
// The rig hook ({type:'rig', next, hands, discard}) needs TEST_HOOKS=1 on the server.
// Expected values come from the game rules, not from the implementation.

const { chromium, devices } = require('playwright');

const args = process.argv.slice(2);
const BASE = (args.find((a) => !a.startsWith('--')) || 'http://localhost:8790/').replace(/\/?$/, '/');
const ONLY = (args.find((a) => a.startsWith('--only=')) || '').slice(7).split(',').filter(Boolean);
const IPHONE = devices['iPhone 13'];

/* ---------- tiny assert helpers ---------- */
class Fail extends Error {}
function assert(cond, msg) { if (!cond) throw new Fail(msg); }
function eq(actual, expected, msg) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a !== e) throw new Fail(`${msg}: expected ${e}, got ${a}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- per-scenario harness ---------- */
let browser;
class T {
  constructor(name) { this.name = name; this.players = []; this.soft = []; this.errors = []; this.live = true; }
  // Soft check: records a failure but keeps the scenario running, so one bug doesn't hide the next.
  check(cond, msg) { if (!cond) this.soft.push(msg); return !!cond; }
  async player(label, { mobile = false, viewport } = {}) {
    const opts = mobile ? { ...IPHONE } : { viewport: viewport || { width: 1280, height: 900 } };
    const ctx = await browser.newContext(opts);
    // Google Fonts is an external dependency; stub it so a sandboxed network can't produce console noise.
    await ctx.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.fulfill({ status: 200, contentType: 'text/css', body: '' }));
    const page = await ctx.newPage();
    const p = { label, ctx, page, mobile };
    page.on('pageerror', (e) => { if (this.live) this.errors.push(`[${label}] pageerror: ${e.message}`); });
    page.on('console', (m) => { if (this.live && m.type() === 'error') this.errors.push(`[${label}] console.error: ${m.text()}`); });
    this.players.push(p);
    return p;
  }
  async close() { this.live = false; await Promise.all(this.players.map((p) => p.ctx.close().catch(() => {}))); }
}

/* ---------- page helpers ---------- */
const st = (p) => p.page.evaluate(() => S && JSON.parse(JSON.stringify(S)));
const until = (p, fn, arg, timeout = 6000, what = '') =>
  p.page.waitForFunction(fn, arg, { timeout, polling: 50 }).catch(async () => {
    const s = await st(p).catch(() => null);
    throw new Fail(`[${p.label}] timed out waiting for ${what || fn.toString().slice(0, 120)} (status=${s?.status} turn=${s?.turn} phase=${s?.phase} power=${s?.power})`);
  });
const wsSend = (p, m) => p.page.evaluate((m) => ws.send(JSON.stringify(m)), m);
async function tap(p, sel, timeout = 5000) {
  const loc = p.page.locator(sel).first();
  try { if (p.mobile) await loc.tap({ timeout }); else await loc.click({ timeout }); }
  catch (e) { throw new Fail(`[${p.label}] could not tap ${sel}: ${String(e.message).split('\n')[0]}`); }
}
const count = (p, sel) => p.page.locator(sel).count();
const face = (p, anchor) => p.page.evaluate((a) => { const el = document.querySelector(`[data-anchor="${a}"]`); return el ? el.dataset.face : undefined; }, anchor);
const handFaces = (p, pi) => p.page.evaluate((pi) => [...document.querySelectorAll(`[data-anchor^="p:${pi}:"]`)].sort((a, b) => +a.dataset.anchor.split(':')[2] - +b.dataset.anchor.split(':')[2]).map((e) => e.dataset.face), pi);
const toasts = (p) => p.page.evaluate(() => [...document.querySelectorAll('#toasts .toast')].map((t) => t.textContent));
async function waitToast(p, re, timeout = 4000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if ((await toasts(p)).some((t) => re.test(t))) return true; await sleep(50); }
  throw new Fail(`[${p.label}] no toast matching ${re} (toasts: ${JSON.stringify(await toasts(p))})`);
}
async function rig(p, m) {
  await wsSend(p, { type: 'rig', ...m });
  if (m.discard) await until(p, (top) => S && S.discardTop === top, m.discard[m.discard.length - 1], 4000, 'rig to apply');
  else await sleep(300);
}

async function createTable(p, name) {
  await p.page.goto(BASE);
  await p.page.fill('#nameIn', name);
  await tap(p, '#newBtn');
  await until(p, () => S && S.status === 'lobby' && S.you === 0, null, 8000, 'table created');
  return (await st(p)).code;
}
async function sit(p, name) {
  await p.page.waitForSelector('#sitName', { timeout: 8000 });
  await p.page.fill('#sitName', name);
  await tap(p, '#sitBtn');
  await until(p, () => S && S.you >= 0, null, 6000, 'seated');
}
async function joinByLink(p, code, name) { await p.page.goto(BASE + '#' + code); await sit(p, name); }
async function joinByCode(p, code, name) {
  await p.page.goto(BASE);
  await p.page.fill('#nameIn', name);
  await p.page.fill('#codeIn', code.toLowerCase());
  await tap(p, '#joinBtn');
  await sit(p, name);
}

// Seats n players (player 0 hosts), sets the peek count and deals. Returns players in seat order.
async function setup(t, n, { peek = 0, mobile = [] } = {}) {
  const ps = [];
  ps.push(await t.player('P0', { mobile: mobile.includes(0) }));
  const code = await createTable(ps[0], 'P0');
  for (let i = 1; i < n; i++) {
    ps.push(await t.player('P' + i, { mobile: mobile.includes(i) }));
    await joinByLink(ps[i], code, 'P' + i);
  }
  await until(ps[0], (n) => S.players.length === n, n, 6000, `${n} players seated`);
  if ((await st(ps[0])).peekCount !== peek) {
    await tap(ps[0], `[data-peek="${peek}"]`);
    await until(ps[0], (k) => S.peekCount === k, peek, 4000, 'peek count set');
  }
  await tap(ps[0], '#startBtn');
  for (const p of ps) await until(p, () => S && S.status === 'peek', null, 6000, 'deal');
  ps.code = code;
  return ps;
}
async function readyAll(ps) {
  for (const p of ps) await tap(p, '#readyBtn:not([disabled])');
  for (const p of ps) await until(p, () => S.status === 'play', null, 6000, 'play to start');
}
const H4 = { 0: ['2C', '3C', '4C', '5C'], 1: ['6C', '7C', '8C', '9C'], 2: ['2D', '3D', '4D', '5D'] };
// Draw from the deck by tapping it, then swap into slot si by tapping my card.
async function drawSwap(p, si) {
  const me = (await st(p)).you;
  await tap(p, '[data-anchor="deck"].click');
  await until(p, () => S.phase === 'decide', null, 4000, 'holding a drawn card');
  await tap(p, `[data-anchor="p:${me}:${si}"].click`);
  await until(p, () => S.phase !== 'decide' || S.turn !== S.you || S.status !== 'play', null, 4000, 'swap to land');
}
// Calling Cactus takes two steps: the button, then the inline confirm.
async function cactus(p) {
  await tap(p, '#cactusBtn');
  eq((await st(p)).cactusBy, null, `[${p.label}] Cactus must not be called before the confirm`);
  await tap(p, '#cactusConfirmBtn');
  await until(p, () => S.cactusBy === S.you && S.turn !== S.you, null, 4000, 'cactus called');
}

async function closeAndExpectAway(t, host, gone, idx) {
  await gone.page.close();
  const ok = await host.page.waitForFunction((i) => S.players[i].online === false, idx, { timeout: 5000, polling: 50 }).then(() => true, () => false);
  t.check(ok, `after P${idx} closed their tab, the others still show them online for 5s+ (no Away tag) until some unrelated move triggers a broadcast`);
  if (!ok) { // nudge a broadcast with a no-op rig so the rest of the flow can still be tested
    await wsSend(host, { type: 'rig', hands: {} });
    await until(host, (i) => S.players[i].online === false, idx, 4000, `P${idx} shown away after a nudge`);
  }
}

/* ---------- scenarios ---------- */
const scenarios = [];
const scenario = (name, fn) => scenarios.push({ name, fn });

scenario('create table, join via link and via code (iPhone)', async (t) => {
  const host = await t.player('host');
  const code = await createTable(host, 'Hana');
  assert(/^[A-Z0-9]{4,8}$/.test(code), `bad code ${code}`);
  assert((await host.page.url()).endsWith('#' + code), 'URL hash should be the table code (shareable link)');
  const a = await t.player('link');
  await joinByLink(a, code, 'Lee');
  const b = await t.player('code', { mobile: true });
  await joinByCode(b, code, 'Cam');
  for (const p of [host, a, b]) {
    await until(p, () => S.players.length === 3, null, 4000, '3 players');
    const names = await p.page.locator('.seats .spot:not(.open) .nm').allTextContents();
    eq(names, ['Hana', 'Lee', 'Cam'], `[${p.label}] lobby seats`);
  }
  eq((await st(b)).you, 2, 'code joiner seat');
  eq(await count(a, '#startBtn'), 0, 'non-host must not see Deal button in lobby');
  eq(await count(a, '[data-peek]:not([disabled])'), 0, 'non-host peek buttons must be disabled');
});

scenario('unknown code shows an error', async (t) => {
  const p = await t.player('p');
  await p.page.goto(BASE);
  await p.page.fill('#nameIn', 'Zed');
  await p.page.fill('#codeIn', 'QQ9Z7X');
  await tap(p, '#joinBtn');
  await p.page.waitForSelector('.err', { timeout: 6000 }).catch(() => { throw new Fail('no .err shown for unknown code'); });
  const txt = await p.page.textContent('.err');
  assert(/QQ9Z7X/.test(txt) && /no table/i.test(txt), `error text: ${txt}`);
  eq(await count(p, '#sitBtn'), 0, 'must not offer a seat at a missing table');
});

scenario('peek limit and Ready; peeked faces hidden after Ready', async (t) => {
  const ps = await setup(t, 2, { peek: 2 });
  const [a, b] = ps;
  await rig(a, { hands: { 0: ['AS', '2S', '3S', '4S'], 1: ['5H', '6H', '7H', '8H'] }, discard: ['9D'] });
  eq(await count(a, '#readyBtn[disabled]'), 1, 'Ready disabled before peeking');
  await tap(a, '[data-anchor="p:0:0"].click');
  await until(a, () => S.players[0].hand[0] !== 'X', null, 3000, 'peek 1');
  eq(await count(a, '#readyBtn[disabled]'), 1, 'Ready still disabled after 1 of 2 peeks');
  await tap(a, '[data-anchor="p:0:3"].click');
  await until(a, () => S.players[0].hand[3] !== 'X', null, 3000, 'peek 2');
  eq(await handFaces(a, 0), ['AS', 'X', 'X', '4S'], 'peeked faces visible to me');
  eq(await count(a, '[data-anchor^="p:0:"].click'), 0, 'no more cards tappable after reaching the limit');
  await wsSend(a, { type: 'peek', si: 1 });
  await waitToast(a, /can't peek/i);
  eq(await handFaces(a, 0), ['AS', 'X', 'X', '4S'], 'third peek must be refused');
  eq(await handFaces(b, 0), ['X', 'X', 'X', 'X'], 'other player never sees my peeked cards');
  eq(await count(a, '#readyBtn:not([disabled])'), 1, 'Ready enabled after peeking 2');
  await tap(a, '#readyBtn');
  await until(a, () => S.players[0].ready, null, 3000, 'ready');
  eq(await handFaces(a, 0), ['X', 'X', 'X', 'X'], 'peeked faces hidden after Ready');
  await wsSend(a, { type: 'peek', si: 2 });
  await waitToast(a, /over/i);
  await tap(b, '[data-anchor="p:1:0"].click'); await until(b, () => S.players[1].hand[0] !== 'X');
  await tap(b, '[data-anchor="p:1:1"].click'); await until(b, () => S.players[1].hand[1] !== 'X');
  await tap(b, '#readyBtn');
  for (const p of [a, b]) await until(p, () => S.status === 'play', null, 4000, 'play');
  eq(await handFaces(b, 1), ['X', 'X', 'X', 'X'], 'P1 faces hidden in play');
  eq((await st(a)).turn, 1, 'player after the dealer (host) goes first');
});

scenario('draw must be swapped: discard not tappable, server rejects discard', async (t) => {
  const [a, b] = await setup(t, 2);
  await rig(a, { hands: H4, discard: ['KS'], next: ['5H'] });
  await readyAll([a, b]);
  await tap(b, '[data-anchor="deck"].click');
  await until(b, () => S.phase === 'decide', null, 3000, 'drawn');
  eq(await face(b, 'held'), '5H', 'drawer sees the drawn card');
  eq(await face(a, 'held'), 'X', 'opponent sees drawn card face-down');
  eq(await count(b, '[data-anchor="discard"].click'), 0, 'discard pile must not be tappable while holding');
  eq(await count(b, '[data-anchor="deck"].click'), 0, 'deck must not be tappable while holding');
  eq(await count(b, '#matchBtn:not([disabled])'), 0, 'Match disabled while holding a card');
  await wsSend(b, { type: 'discard' });
  await waitToast(b, /swap/i);
  const s = await st(b);
  eq([s.phase, s.drawn, s.discardTop], ['decide', '5H', 'KS'], 'state after rejected discard');
  eq(await count(b, '[data-anchor^="p:1:"].click'), 4, 'all 4 of my cards tappable to swap');
  await tap(b, '[data-anchor="p:1:2"].click');
  await until(a, () => S.turn === 0 && S.discardTop === '8C', null, 3000, 'swap lands, 8C on discard');
  assert((await st(a)).log.some((l) => /card 3/.test(l) && /8♣/.test(l)), 'log names slot 3 and the 8♣');
});

scenario('take from discard then swap', async (t) => {
  const [a, b] = await setup(t, 2, { mobile: [1] });
  await rig(a, { hands: H4, discard: ['9D', '7S'] });
  await readyAll([a, b]);
  await tap(b, '[data-anchor="discard"].click');
  await until(a, () => S.phase === 'decide', null, 3000, 'taken');
  eq(await face(a, 'held'), '7S', 'taken discard is public');
  eq(await face(b, 'held'), '7S', 'taker sees it');
  eq((await st(b)).discardTop, '9D', 'discard shows the card underneath');
  await tap(b, '[data-anchor="p:1:0"].click');
  await until(a, () => S.turn === 0 && S.discardTop === '6C', null, 3000, '6C discarded');
});

scenario('Jack power swaps exactly the two chosen cards', async (t) => {
  const [a, b] = await setup(t, 2);
  await rig(a, { hands: { 0: ['5D', '6D', '7D', '8D'], 1: ['JC', '2C', '3C', '4C'] }, discard: ['10H'], next: ['9H', 'KH', '2D'] });
  await readyAll([a, b]);
  await drawSwap(b, 0);
  await until(b, () => S.phase === 'power' && S.power === 'J', null, 3000, 'jack power');
  assert(/jack/i.test(await b.page.textContent('.prompt')), 'Jack prompt shown');
  await tap(b, '[data-anchor="p:0:1"].click');
  await until(b, () => document.querySelector('[data-anchor="p:0:1"]').classList.contains('sel'), null, 2000, 'first jack pick highlighted');
  await tap(b, '[data-anchor="p:1:3"].click');
  await until(a, () => S.turn === 0 && S.phase === 'draw', null, 3000, 'jack done');
  await cactus(a);
  await drawSwap(b, 0); // KH replaces the 9H drawn earlier, round ends
  await until(a, () => S.status === 'roundEnd', null, 4000, 'round end');
  eq(await handFaces(a, 0), ['5D', '4C', '7D', '8D', '2D'], 'P0 hand after Jack, plus the 2D Cactus penalty (24 vs 11)');
  eq(await handFaces(a, 1), ['KH', '2C', '3C', '6D'], 'P1 hand after Jack');
});

scenario('Queen reveals only to the actor for about 3s', async (t) => {
  const [a, b] = await setup(t, 2);
  await rig(a, { hands: { 0: ['5D', '6D', '7D', '8D'], 1: ['QC', '2C', '3C', '4C'] }, discard: ['10H'], next: ['9H'] });
  await readyAll([a, b]);
  await drawSwap(b, 0);
  await until(b, () => S.phase === 'power' && S.power === 'Q', null, 3000, 'queen power');
  eq(await count(b, '[data-anchor^="p:"].click'), 8, 'every card on the table can be peeked');
  await tap(b, '[data-anchor="p:0:2"].click');
  await until(b, () => document.querySelector('[data-anchor="p:0:2"]')?.dataset.face === '7D', null, 2000, 'peeked card shown to actor');
  const t0 = Date.now();
  let leaked = false, gone = 0;
  while (Date.now() - t0 < 5000) {
    if ((await face(a, 'p:0:2')) !== 'X') leaked = true;
    if ((await face(b, 'p:0:2')) === 'X') { gone = Date.now() - t0; break; }
    await sleep(100);
  }
  assert(!leaked, 'target saw the peeked card face-up');
  assert(gone > 0, 'peeked card never flipped back');
  assert(gone >= 2300 && gone <= 4200, `reveal lasted ${gone}ms, expected about 3s`);
  eq((await st(a)).turn, 0, 'turn passes after Queen');
});

scenario('Ace makes the target draw exactly one card', async (t) => {
  const [a, b] = await setup(t, 2);
  await rig(a, { hands: { 0: ['5D', '6D', '7D', '8D'], 1: ['AC', '2C', '3C', '4C'] }, discard: ['10H'], next: ['9H', '3S'] });
  await readyAll([a, b]);
  await drawSwap(b, 0);
  await until(b, () => S.phase === 'power' && S.power === 'A', null, 3000, 'ace power');
  eq(await count(b, '[data-anchor^="p:1:"].click'), 0, 'my own cards are not Ace targets');
  const before = (await st(b)).deckCount;
  await tap(b, '[data-anchor="p:0:0"].click');
  await until(a, () => S.turn === 0 && S.players[0].hand.length === 5, null, 3000, 'P0 gets a card');
  await waitToast(a, /draw a card/i);
  const s = await st(a);
  eq(s.deckCount, before - 1, 'exactly one card left the deck');
  eq(s.players[1].hand.length, 4, 'actor hand unchanged');
  await cactus(a);
  await rig(a, { next: ['KD', '2H'] });
  await drawSwap(b, 1);
  await until(a, () => S.status === 'roundEnd', null, 4000, 'round end');
  eq((await handFaces(a, 0)).slice(0, 5), ['5D', '6D', '7D', '8D', '3S'], 'Ace card added at the end');
});

scenario('Cactus caller cannot be targeted by Jack or Ace; 3-player Cactus flow', async (t) => {
  const ps = await setup(t, 3);
  const [a, b, c] = ps;
  await rig(a, { hands: { 0: ['AH', '2S', '3S', '4S'], 1: ['5H', '6H', '7H', '8H'], 2: ['JC', '2C', '3C', '4C'] }, discard: ['10H'], next: ['9H', '9S', 'KS', 'QD'] });
  await readyAll(ps);
  await cactus(b);
  for (const p of ps) await until(p, () => S.cactusBy === 1 && S.turn === 2, null, 3000, 'cactus by P1, P2 to play');
  eq(await count(c, '#cactusBtn'), 0, 'no second Cactus call');
  await drawSwap(c, 0);
  await until(c, () => S.power === 'J', null, 3000, 'jack');
  eq(await count(c, '[data-anchor^="p:1:"].click'), 0, 'Cactus caller cards not tappable for Jack');
  await wsSend(c, { type: 'jack', a: [1, 0], b: [0, 0] });
  await waitToast(c, /can't swap/i);
  eq((await st(c)).phase, 'power', 'jack on Cactus caller refused');
  await tap(c, '[data-anchor="p:0:1"].click');
  await tap(c, '[data-anchor="p:2:1"].click');
  for (const p of ps) await until(p, () => S.turn === 0 && S.status === 'play', null, 3000, 'P0 last turn');
  await drawSwap(a, 0);
  await until(a, () => S.power === 'A', null, 3000, 'ace');
  eq(await count(a, '[data-anchor^="p:1:"].click'), 0, 'Cactus caller cards not tappable for Ace');
  await wsSend(a, { type: 'ace', pi: 1 });
  await waitToast(a, /locked/i);
  eq((await st(a)).players[1].hand.length, 4, 'Cactus caller got no card');
  await tap(a, '[data-anchor="p:2:0"].click');
  for (const p of ps) await until(p, () => S.status === 'roundEnd', null, 4000, 'round ends after everyone else had a turn');
  const s = await st(a);
  eq(s.players.map((p) => p.hand.length), [4, 5, 5], 'hand sizes (caller beaten 26 vs 18, so +1)');
  eq(s.players[1].hand, ['5H', '6H', '7H', '8H', 'QD'], 'caller hand untouched by Jack and Ace, then the QD Cactus penalty');
  eq(s.players[0].hand, ['9S', '2C', '3S', '4S'], 'P0 after Jack + swap');
  eq(s.players[2].hand, ['9H', '2S', '3C', '4C', 'KS'], 'P2 after Jack + Ace');
});

scenario('skip power', async (t) => {
  const [a, b] = await setup(t, 2);
  await rig(a, { hands: { 0: H4[0], 1: ['QC', '2C', '3C', '4C'] }, discard: ['10H'], next: ['9H'] });
  await readyAll([a, b]);
  await drawSwap(b, 0);
  await until(b, () => S.phase === 'power', null, 3000, 'power');
  await tap(b, '#skipBtn');
  await until(a, () => S.turn === 0 && S.phase === 'draw' && S.power === null, null, 3000, 'turn passes');
  eq((await st(a)).discardTop, 'QC', 'queen stays on discard');
  assert((await st(a)).log.some((l) => /skipped/.test(l)), 'log says skipped');
});

scenario('correct match leaves an empty slot; no match while holding', async (t) => {
  const [a, b] = await setup(t, 2);
  await rig(a, { hands: { 0: ['7D', '2C', '3C', '4C'], 1: ['7C', '7H', '8C', '9C'] }, discard: ['10H', '7S'], next: ['5H'] });
  await readyAll([a, b]);
  await tap(b, '[data-anchor="deck"].click');
  await until(b, () => S.phase === 'decide');
  await wsSend(b, { type: 'match', si: 0 });
  await waitToast(b, /swap the card you are holding/i);
  // P0 matches while P1 is holding a card (allowed: P0 is not mid-turn).
  await tap(a, '#matchBtn');
  assert(/throw/i.test(await a.page.textContent('.prompt')), 'match prompt');
  await tap(a, '[data-anchor="p:0:0"].click');
  for (const p of [a, b]) await until(p, () => S.discardTop === '7D' && S.players[0].hand[0] === null, null, 3000, 'matched');
  eq(await handFaces(a, 0), ['', 'X', 'X', 'X'], 'P0 sees empty slot');
  eq(await handFaces(b, 0), ['', 'X', 'X', 'X'], 'P1 sees empty slot');
  eq(await count(a, '[data-anchor="p:0:0"].empty'), 1, 'slot rendered as empty');
  await waitToast(b, /matched/i);
  eq((await st(b)).phase, 'decide', 'P1 still holding');
});

scenario('wrong match: penalty at end, positions kept, card shown face-up to others', async (t) => {
  const [a, b] = await setup(t, 2);
  await rig(a, { hands: { 0: ['5D', '2C', '3C', '4C'], 1: H4[1] }, discard: ['10H', '7S'], next: ['9H', '6H'] });
  await readyAll([a, b]);
  await tap(a, '#matchBtn');
  await tap(a, '[data-anchor="p:0:0"].click');
  // P1 should see the wrong card fly face-up during the animation.
  const seen = await b.page.waitForFunction(() => {
    const el = [...document.querySelectorAll('body > .card')].find((e) => !e.classList.contains('back'));
    return el && el.getAttribute('aria-label');
  }, null, { timeout: 2500, polling: 30 }).then((h) => h.jsonValue()).catch(() => null);
  t.check(seen && /^5 of ♦/.test(seen), `opponent should see the wrong 5♦ face-up (body > .card), saw ${JSON.stringify(seen)}`);
  for (const p of [a, b]) await until(p, () => S.players[0].hand.length === 5, null, 3000, 'penalty card');
  eq((await st(b)).discardTop, '7S', 'discard unchanged');
  await waitToast(a, /penalty/i);
  await sleep(1800); // let the animation finish
  eq(await handFaces(a, 0), ['X', 'X', 'X', 'X', 'X'], 'P0 hand face-down, 5 cards');
  eq(await b.page.evaluate(() => document.querySelectorAll('body > .card').length), 0, 'temporary card removed');
  eq(await b.page.evaluate(() => [...document.querySelectorAll('[data-anchor^="p:0:"]')].filter((e) => e.style.visibility === 'hidden').length), 0, 'no slot left hidden after animation');
  await cactus(b);
  await drawSwap(a, 4);
  await until(a, () => S.status === 'roundEnd', null, 4000, 'round end');
  eq(await handFaces(a, 0), ['5D', '2C', '3C', '4C', '6H'], 'original cards kept their positions');
});

scenario('scoring exactness (Joker -1, red K 0) and totals across two rounds', async (t) => {
  const [a, b] = await setup(t, 2, { mobile: [1] });
  await rig(a, { hands: { 0: ['*R', 'KH', 'AS', '10C'], 1: ['JD', 'QS', 'KS', '2H'] }, discard: ['8H'], next: ['3D', '5S'] });
  await readyAll([a, b]);
  await cactus(b);
  eq(await count(a, '.banner'), 1, 'Cactus banner shown');
  assert(/last turn/i.test(await a.page.textContent('.prompt')), 'P0 told it is the last turn');
  eq((await st(a)).status, 'play', 'round continues after the call');
  await drawSwap(a, 3);
  for (const p of [a, b]) await until(p, () => S.status === 'roundEnd', null, 4000, 'round end');
  let s = await st(a);
  eq(s.last.scores, [3, 37], 'round 1 scores (-1+0+1+3; caller 10+10+10+2 plus the 5S Cactus penalty)');
  eq(s.last.penalty, '5S', 'beaten Cactus caller drew the penalty card');
  eq(await handFaces(a, 1), ['JD', 'QS', 'KS', '2H', '5S'], 'penalty card is added to the caller and shown');
  eq(s.last.winners, [0], 'round 1 winner');
  const rows = await a.page.locator('.results .rrow').evaluateAll((rs) => rs.map((r) => [r.querySelector('.nm').textContent.trim(), r.querySelector('.pts').textContent, r.querySelector('.tot').textContent]));
  eq(rows, [['P0', '3', '3 total'], ['P1 Cactus +5♠ penalty', '37', '37 total']], 'results table');
  eq(await handFaces(b, 0), ['*R', 'KH', 'AS', '3D'], 'all hands revealed to everyone');
  await tap(a, '[data-peek="0"]');
  await tap(a, '#startBtn');
  await until(a, () => S.status === 'peek' && S.round === 2, null, 4000, 'round 2');
  await rig(a, { hands: { 0: ['*B', 'KD', '2S', '2D'], 1: ['AH', 'AD', 'AC', '*R'] }, discard: ['8H'], next: ['KH', 'KD'] });
  await readyAll([a, b]);
  eq((await st(a)).turn, 1, 'round 2: player after the winner starts');
  await cactus(b);
  await drawSwap(a, 2);
  for (const p of [a, b]) await until(p, () => S.status === 'roundEnd' && S.round === 2, null, 4000, 'round 2 end');
  s = await st(b);
  eq(s.last.scores, [1, 2], 'round 2 scores');
  eq(s.players.map((p) => p.total), [4, 39], 'totals');
  const board = await b.page.locator('.board .brow').evaluateAll((rs) => rs.map((r) => [r.querySelector('.nm').textContent, r.querySelector('.tot').textContent]));
  eq(board, [['P0', '4'], ['P1', '39']], 'scoreboard');
});

async function playToEnd(a, b, hands, next = ['KD']) {
  // Round with P1 (guest) starting when P0 dealt; P1 calls Cactus, P0 makes a harmless last move.
  await rig(a, { hands, discard: ['8H'], next });
  await readyAll([a, b]);
  const s = await st(a);
  const caller = s.turn === 0 ? a : b, other = caller === a ? b : a;
  await cactus(caller);
  await drawSwap(other, 0);
  for (const p of [a, b]) await until(p, () => S.status === 'roundEnd', null, 4000, 'round end');
}
scenario('only the winner sets peek count and deals; host stands in if winner offline', async (t) => {
  const [a, b] = await setup(t, 2);
  await playToEnd(a, b, { 0: ['KS', '10S', '9S', '8S'], 1: ['2H', '3H', '4H', '5H'] });
  let s = await st(a);
  eq(s.chooserIdx, 1, 'guest won and is the chooser');
  eq(await count(a, '#startBtn'), 0, 'host (loser) has no Deal button');
  eq(await count(a, '[data-peek]:not([disabled])'), 0, 'host peek buttons disabled');
  await wsSend(a, { type: 'setPeek', n: 4 }); await waitToast(a, /winner/i);
  await wsSend(a, { type: 'start' }); await waitToast(a, /winner/i);
  s = await st(a);
  eq([s.status, s.peekCount], ['roundEnd', 0], 'host could not change peek or deal');
  await tap(b, '[data-peek="3"]');
  await until(a, () => S.peekCount === 3 && document.querySelector('[data-peek="3"]').getAttribute('aria-pressed') === 'true', null, 3000, 'others see the choice');
  await tap(b, '#startBtn');
  await until(a, () => S.status === 'peek' && S.round === 2 && S.peekCount === 3, null, 3000, 'winner dealt round 2');
  for (const p of [a, b]) for (const si of [0, 1, 2]) {
    await tap(p, `[data-anchor="p:${(await st(p)).you}:${si}"].click`);
    await until(p, (si) => S.players[S.you].hand[si] !== 'X', si, 3000, 'peek');
  }
  await playToEnd(a, b, { 0: ['KS', '10S', '9S', '8S'], 1: ['2H', '3H', '4H', '5H'] });
  eq((await st(a)).chooserIdx, 1, 'guest won again');
  await closeAndExpectAway(t, a, b, 1);
  await tap(a, '#startBtn');
  await until(a, () => S.status === 'peek' && S.round === 3, null, 3000, 'host stood in');
});

scenario('reload mid-turn keeps seat, hand and held card (iPhone)', async (t) => {
  const [a, b] = await setup(t, 2, { mobile: [1] });
  await rig(a, { hands: H4, discard: ['KS'], next: ['5H'] });
  await readyAll([a, b]);
  await tap(b, '[data-anchor="deck"].click');
  await until(b, () => S.phase === 'decide');
  const pidBefore = await b.page.evaluate(() => localStorage.getItem('cactus-pid'));
  await b.page.reload();
  await until(b, () => S && S.status === 'play', null, 8000, 'reconnected');
  const s = await st(b);
  eq([s.you, s.turn, s.phase, s.drawn, s.players[1].hand.length], [1, 1, 'decide', '5H', 4], 'seat/turn/held card after reload');
  eq(await b.page.evaluate(() => localStorage.getItem('cactus-pid')), pidBefore, 'same identity');
  eq((await st(a)).players.length, 2, 'no duplicate seat');
  await tap(b, '[data-anchor="p:1:1"].click');
  await until(a, () => S.turn === 0 && S.discardTop === '7C', null, 3000, 'can finish the turn');
  await cactus(a);
  await drawSwap(b, 0);
  await until(b, () => S.status === 'roundEnd', null, 4000, 'end');
  eq(await handFaces(b, 1), [(await st(b)).players[1].hand[0], '5H', '8C', '9C'], 'hand kept across reload');
});

scenario('spectator mid-round cannot act, can sit at round end', async (t) => {
  const [a, b] = await setup(t, 2);
  await rig(a, { hands: H4, discard: ['KS'], next: ['5H'] });
  await readyAll([a, b]);
  const c = await t.player('spec', { mobile: true });
  await c.page.goto(BASE + '#' + (await st(a)).code);
  await until(c, () => S && S.you === -1, null, 6000, 'spectator view');
  assert(/in progress/i.test(await c.page.textContent('h2')), 'shows Round in progress');
  eq(await count(c, '#sitBtn'), 0, 'no Sit button mid-round');
  eq(await count(c, '.card.click'), 0, 'nothing tappable for spectator');
  await wsSend(c, { type: 'join', name: 'Spec' });
  await waitToast(c, /round is under way/i);
  await wsSend(c, { type: 'draw' });
  await waitToast(c, /not seated/i);
  eq((await st(a)).players.length, 2, 'spectator not seated');
  await cactus(b);
  await drawSwap(a, 0);
  await until(c, () => S.status === 'roundEnd', null, 4000, 'round end for spectator');
  await sit(c, 'Spec');
  await until(a, () => S.players.length === 3, null, 3000, 'host sees 3 players');
  const win = (await st(a)).chooserIdx;
  const dealer = win === 0 ? a : b;
  await tap(dealer, '#startBtn');
  await until(c, () => S.status === 'peek' && S.players[2].hand.length === 4, null, 4000, 'spectator dealt in');
});

scenario('9 players: two decks, no horizontal overflow at 390px', async (t) => {
  const ps = await setup(t, 9, { mobile: [4] });
  const s = await st(ps[0]);
  eq(s.deckCount, 108 - 36 - 1, 'two 54-card decks minus 36 dealt minus 1 discard');
  const phone = ps[4];
  const overflow = () => phone.page.evaluate(() => ({ sw: document.documentElement.scrollWidth, bw: document.body.scrollWidth, w: innerWidth }));
  let o = await overflow();
  assert(o.sw <= o.w && o.bw <= o.w, `peek phase overflows: ${JSON.stringify(o)}`);
  await readyAll(ps);
  // Give one player a long hand (penalties) to stress the layout.
  await rig(ps[0], { hands: { 1: ['2H', '3H', '4H', '5H'], 3: ['2C', '3C', '4C', '5C', '6C', '7C', '8C'] }, discard: ['KS'] });
  o = await overflow();
  assert(o.sw <= o.w && o.bw <= o.w, `play phase overflows: ${JSON.stringify(o)}`);
  const narrow = await t.player('desk390', { viewport: { width: 390, height: 800 } });
  await narrow.page.goto(BASE + '#' + ps.code);
  await until(narrow, () => S && S.status === 'play', null, 6000, 'spectator loads');
  o = await narrow.page.evaluate(() => ({ sw: document.documentElement.scrollWidth, w: innerWidth }));
  assert(o.sw <= o.w, `390px spectator overflows: ${JSON.stringify(o)}`);
  await drawSwap(ps[1], 0);
  await until(ps[0], () => S.turn === 2, null, 3000, 'turn advances');
});

scenario('How to play stays open while others act (iPhone)', async (t) => {
  const [a, b] = await setup(t, 2, { mobile: [0] });
  await rig(a, { hands: H4, discard: ['KS'], next: ['5H', '6H'] });
  await readyAll([a, b]);
  await a.page.locator('.side details.rules summary').scrollIntoViewIfNeeded();
  await tap(a, '.side details.rules summary');
  await until(a, () => document.querySelector('.side details.rules').open, null, 2000, 'rules open');
  await drawSwap(b, 0);
  await until(a, () => S.turn === 0, null, 3000, 'P1 acted');
  await sleep(300);
  eq(await a.page.evaluate(() => document.querySelector('.side details.rules').open), true, 'rules still open after re-render');
  await tap(b, '#matchBtn'); await tap(b, '#matchBtn'); // more re-renders on P1 only
  await drawSwap(a, 1);
  await sleep(300);
  eq(await a.page.evaluate(() => document.querySelector('.side details.rules').open), true, 'rules still open after my own move');
  await tap(a, '.side details.rules summary');
  await rig(a, { discard: ['QS'] });
  eq(await a.page.evaluate(() => document.querySelector('.side details.rules').open), false, 'closing sticks too');
});

scenario('deck exhaustion reshuffles the discard pile as soon as the deck empties', async (t) => {
  const [a, b] = await setup(t, 2);
  await rig(a, { hands: H4, discard: ['KS'] });
  await readyAll([a, b]);
  // P0 burns the deck down to 1 card with wrong matches (2 on a K never matches).
  const n = (await st(a)).deckCount;
  for (let i = 0; i < n - 1; i++) await wsSend(a, { type: 'match', si: 0 });
  await until(a, () => S.deckCount === 1, null, 15000, 'deck at 1');
  await rig(a, { hands: { 0: H4[0] }, discard: ['3H', '4H', '5H', '6H', 'KS'] });
  await drawSwap(b, 1); // P1 draws the last card
  await until(a, () => S.turn === 0 && S.deckCount === 4 && S.discardTop === '7C', null, 3000, 'deck refilled from the discard pile, P0 to play').catch(async e => { const x = await st(a); throw new Error(e.message + ' deck=' + x.deckCount + ' top=' + x.discardTop + ' log=' + x.log.slice(-4).join(' | ')); });
  eq(await count(a, '[data-anchor="deck"].click'), 1, 'the refilled deck is tappable');
  await tap(a, '[data-anchor="deck"].click');
  await until(a, () => S.phase === 'decide' || S.status !== 'play', null, 3000, 'draw after exhaustion');
  const s = await st(a);
  eq(s.status, 'play', 'round continues');
  eq([s.deckCount, s.discardTop], [3, '7C'], 'the old discard pile (minus its top KS) became the deck, and P0 drew one');
  assert(['3H', '4H', '5H', '6H'].includes(s.drawn), `drawn card comes from the old discard pile, got ${s.drawn}`);
  assert(s.log.some((l) => /shuffled/.test(l)), 'log announces the reshuffle');
});

scenario('host skips a disconnected player turn', async (t) => {
  const [a, b] = await setup(t, 2);
  await rig(a, { hands: H4, discard: ['KS'], next: ['5H'] });
  await readyAll([a, b]);
  await tap(b, '[data-anchor="deck"].click');
  await until(b, () => S.phase === 'decide');
  await closeAndExpectAway(t, a, b, 1);
  await tap(a, '#skipTurnBtn');
  await until(a, () => S.turn === 0 && S.phase === 'draw', null, 3000, 'turn skipped');
  eq((await st(a)).discardTop, '5H', 'held card goes to the discard');
});

scenario('host can start without a player who left during the peek phase', async (t) => {
  const [a, b, c] = await setup(t, 3);
  await rig(a, { hands: { 0: H4[0], 1: H4[1], 2: H4[0] }, discard: ['KS'] });
  await until(a, () => S.status === 'peek');
  await tap(a, '#readyBtn').catch(() => {});
  await wsSend(a, { type: 'ready' }); await wsSend(b, { type: 'ready' });
  await closeAndExpectAway(t, a, c, 2);
  eq(await count(b, '#skipTurnBtn'), 0, 'only the host gets the start-without button');
  await until(a, () => document.querySelector('#skipTurnBtn')?.textContent.includes('Start without'), null, 3000, 'host sees Start without');
  await tap(a, '#skipTurnBtn');
  await until(a, () => S.status === 'play', null, 3000, 'round starts without the away player');
  assert((await st(a)).log.some((l) => /started without/.test(l)), 'log says who was left out');
});

scenario('matching a Jack pauses the turn, lets the matcher swap, then the turn resumes', async (t) => {
  const [a, b] = await setup(t, 2);
  await rig(a, { hands: { 0: ['JD', '2C', '3C', '4C'], 1: ['6C', '7C', '8C', '9C'] }, discard: ['10H', 'JS'], next: ['5H'] });
  await readyAll([a, b]);
  await tap(b, '[data-anchor="deck"].click');
  await until(b, () => S.phase === 'decide');
  await tap(a, '#matchBtn');
  await tap(a, '[data-anchor="p:0:0"].click');
  await until(a, () => S.powers.some(p => !p.own) && S.powers.find(p => !p.own).power === 'J' && S.powers.find(p => !p.own).who === 0, null, 3000, 'P0 holds a pending Jack');
  assert(/Jack \(from your match\)/.test(await a.page.textContent('.prompt')), 'matcher is told to use the Jack');
  assert(/using a matched Jack/.test(await b.page.textContent('.prompt')), 'turn player is told to wait');
  eq(await count(b, '.mine .card.click'), 0, 'turn player cannot swap while the matched Jack waits');
  await wsSend(b, { type: 'swap', si: 0 });
  await waitToast(b, /wait for/i);
  await tap(a, '[data-anchor="p:0:1"].click');
  await tap(a, '[data-anchor="p:1:2"].click');
  await until(a, () => !S.powers.length, null, 3000, 'pending cleared');
  const s = await st(a);
  eq([s.turn, s.phase], [1, 'decide'], 'P1 is still mid-turn, holding the card');
  await tap(b, '[data-anchor="p:1:0"].click');
  await until(a, () => S.turn === 0 && S.phase === 'draw', null, 3000, 'P1 finishes the swap and the turn passes');
  const log = (await st(a)).log.join(' | ');
  assert(/swapped P0's card 2 with P1's card 3/.test(log), `jack swap logged: ${log}`);
});

scenario('matching a Queen reveals a card to the matcher; matching an Ace makes a player draw', async (t) => {
  const [a, b] = await setup(t, 2);
  await rig(a, { hands: { 0: ['QD', 'AC', '3C', '4C'], 1: ['6C', '7C', '8C', '9C'] }, discard: ['QS'], next: ['5H', 'AS', '2H'] });
  await readyAll([a, b]);
  await tap(a, '#matchBtn'); await tap(a, '[data-anchor="p:0:0"].click');
  await until(a, () => S.powers.some(p => !p.own) && S.powers.find(p => !p.own).power === 'Q', null, 3000, 'pending Queen');
  await tap(a, '[data-anchor="p:1:3"].click');
  await until(a, () => document.querySelector('[data-anchor="p:1:3"]').dataset.face === '9C', null, 3000, 'P0 sees P1 card 4');
  eq(await face(b, 'p:1:3'), 'X', 'P1 does not see the reveal');
  await until(a, () => !S.powers.length && S.turn === 1 && S.phase === 'draw', null, 3000, 'turn order unchanged after the Queen');
  await rig(a, { discard: ['AD'] });
  await tap(a, '#matchBtn'); await tap(a, '[data-anchor="p:0:1"].click');
  await until(a, () => S.powers.some(p => !p.own) && S.powers.find(p => !p.own).power === 'A', null, 3000, 'pending Ace');
  await tap(a, '[data-anchor="p:1:0"].click');
  await until(a, () => !S.powers.length && S.players[1].hand.length === 5, null, 3000, 'P1 drew one card from the matched Ace');
  eq((await st(a)).turn, 1, 'still P1 to play');
});

scenario('stacked power cards: a Jack matched onto a Jack being used waits its turn', async (t) => {
  const [a, b] = await setup(t, 2);
  await rig(a, { hands: { 0: ['JD', '2C', '3C', '4C'], 1: ['JC', '7C', '8C', '9C'] }, discard: ['10H'], next: ['5H'] });
  await readyAll([a, b]);
  await tap(b, '[data-anchor="deck"].click');
  await until(b, () => S.phase === 'decide');
  await tap(b, '[data-anchor="p:1:0"].click');
  await until(a, () => S.phase === 'power' && S.power === 'J' && S.discardTop === 'JC', null, 3000, 'P1 is using the swapped-out Jack');
  await tap(a, '#matchBtn');
  await tap(a, '[data-anchor="p:0:0"].click');
  await until(a, () => S.powers.length === 2 && S.powers[1].who === 0 && S.discardTop === 'JD', null, 3000, 'P0 matched a Jack onto it and is second in line');
  assert(/next in line/.test(await a.page.textContent('.prompt')), 'P0 is told their Jack is next');
  eq(await count(a, '[data-anchor^="p:"].card.click'), 0, 'P0 cannot use their Jack yet');
  await wsSend(a, { type: 'jack', a: [0, 1], b: [1, 2] });
  await waitToast(a, /no jack/i);
  eq(await count(b, '[data-anchor^="p:"].card.click'), 7, 'P1 uses their own Jack first');
  await tap(b, '[data-anchor="p:1:1"].click'); await tap(b, '[data-anchor="p:0:3"].click');
  await until(a, () => S.powers.length === 1 && S.powers[0].who === 0 && !S.powers[0].own, null, 3000, "P0's Jack is up after P1 finishes");
  eq((await st(a)).turn, 0, "P1's turn ended; P0 is next but must use the Jack first");
  eq(await count(a, '[data-anchor="deck"].click'), 0, 'P0 cannot draw while their matched Jack is waiting');
  await tap(a, '[data-anchor="p:0:1"].click'); await tap(a, '[data-anchor="p:1:2"].click');
  await until(a, () => S.powers.length === 0 && S.turn === 0 && S.phase === 'draw', null, 3000, 'both Jacks used, P0 can draw');
  const log = (await st(a)).log.join(' | ');
  assert(/P1 swapped P1's card 2 with P0's card 4/.test(log) && /P0 swapped P0's card 2 with P1's card 3/.test(log), `both swaps logged in order: ${log}`);
});

scenario('stacked power cards: several players match power cards while one is being used', async (t) => {
  const [a, b, c] = await setup(t, 3);
  await rig(a, { hands: { 0: ['JD', '2C', '3C', '4C'], 1: ['6C', '7C', '8C', '9C'], 2: ['JH', '2D', '3D', '4D'] }, discard: ['JS'] });
  await readyAll([a, b, c]);
  await tap(a, '#matchBtn'); await tap(a, '[data-anchor="p:0:0"].click');
  await until(c, () => S.powers.length === 1 && S.powers[0].who === 0, null, 3000, 'P0 matched a Jack');
  await tap(c, '#matchBtn'); await tap(c, '[data-anchor="p:2:0"].click');
  await until(c, () => S.powers.length === 2 && S.powers[1].who === 2 && S.discardTop === 'JH', null, 3000, 'P2 matched a second Jack on top, queued behind P0');
  eq(await count(c, '[data-anchor^="p:"].card.click'), 0, 'P2 waits for P0');
  await tap(a, '[data-anchor="p:0:1"].click'); await tap(a, '[data-anchor="p:1:2"].click');
  await until(c, () => S.powers.length === 1 && S.powers[0].who === 2, null, 3000, "P2's Jack is up");
  await tap(c, '[data-anchor="p:2:1"].click'); await tap(c, '[data-anchor="p:0:2"].click');
  await until(a, () => S.powers.length === 0 && S.status === 'play', null, 3000, 'line is empty, game continues');
  eq(await count(b, '[data-anchor="deck"].click'), 1, 'P1 can take their turn');
});

scenario('stacked power cards: one player matches two in a row, including on their own turn', async (t) => {
  const [a, b] = await setup(t, 2);
  // P1 moves first (P0 dealt). P1 holds two Queens, the top is a Queen.
  await rig(a, { hands: { 0: ['6C', '7C', '8C', '9C'], 1: ['QD', 'QH', 'AC', 'AD'] }, discard: ['QS'], next: ['5H', '2S'] });
  await readyAll([a, b]);
  await until(b, () => S.turn === 1 && S.phase === 'draw');
  for (const si of [0, 1]) {
    await tap(b, '#matchBtn'); await tap(b, `[data-anchor="p:1:${si}"].click`);
    await until(b, () => S.powers.some(p => !p.own) && S.powers.find(p => !p.own).power === 'Q', null, 3000, `queen ${si} pending`);
    await tap(b, `[data-anchor="p:0:${si}"].click`);
    await until(b, () => !S.powers.length, null, 3000, `queen ${si} used`);
  }
  await rig(a, { discard: ['AS'] });
  for (const si of [2, 3]) {
    await tap(b, '#matchBtn'); await tap(b, `[data-anchor="p:1:${si}"].click`);
    await until(b, () => S.powers.some(p => !p.own) && S.powers.find(p => !p.own).power === 'A', null, 3000, `ace ${si} pending`);
    await tap(b, '[data-anchor="p:0:0"].click');
    await until(b, () => !S.powers.length, null, 3000, `ace ${si} used`);
  }
  const s = await st(b);
  eq([s.turn, s.phase, s.players[0].hand.length, s.players[1].hand.filter(Boolean).length], [1, 'draw', 6, 0], 'P1 still to draw; P0 got two cards; P1 emptied their hand');
  await tap(b, '[data-anchor="deck"].click');
  await until(b, () => S.phase === 'decide', null, 3000, 'P1 can still draw');
  eq(await count(b, '.mine .card.click'), 4, 'with an empty hand, every empty slot can take the drawn card');
  await tap(b, '[data-anchor="p:1:2"].click');
  await until(a, () => S.turn === 0 && S.phase === 'draw' && S.players[1].hand[2] === 'X', null, 3000, 'the drawn card fills the empty slot and the turn passes');
});

scenario('Cactus caller with the lowest or tied-lowest total draws no penalty', async (t) => {
  const [a, b] = await setup(t, 2);
  await rig(a, { hands: { 0: ['5C', '5D', '5H', '5S'], 1: ['AH', 'AD', '2C', '3C'] }, discard: ['8H'], next: ['9C', '9D'] });
  await readyAll([a, b]);
  await cactus(b);
  await drawSwap(a, 0);
  for (const p of [a, b]) await until(p, () => S.status === 'roundEnd', null, 4000, 'round end');
  let s = await st(a);
  eq([s.last.scores, s.last.penalty, s.players[1].hand.length], [[24, 7], null, 4], 'lowest caller: no penalty card');
  await tap(b, '#startBtn');
  await until(a, () => S.status === 'peek' && S.round === 2, null, 4000, 'round 2');
  await rig(a, { hands: { 0: ['2C', '2D', '3C', '3D'], 1: ['4C', '6D', '9H', 'KH'] }, discard: ['8H'], next: ['KD', '9C'] });
  await readyAll([a, b]);
  await cactus(a);
  await drawSwap(b, 2);
  for (const p of [a, b]) await until(p, () => S.status === 'roundEnd' && S.round === 2, null, 4000, 'round 2 end');
  s = await st(a);
  eq([s.last.scores, s.last.penalty, s.players[0].hand.length], [[10, 10], null, 4], 'tied-lowest caller: no penalty card');
});

/* ---------- runner ---------- */
(async () => {
  browser = await chromium.launch();
  let failed = 0;
  for (const sc of scenarios) {
    if (ONLY.length && !ONLY.some((f) => sc.name.toLowerCase().includes(f.toLowerCase()))) continue;
    const t = new T(sc.name);
    let err = null;
    try {
      await Promise.race([sc.fn(t), sleep(90000).then(() => { throw new Fail('scenario timed out (90s)'); })]);
    } catch (e) { err = e instanceof Fail ? e.message : `exception: ${e.stack || e}`; }
    await sleep(200);
    const msgs = [...(err ? [err] : []), ...t.soft, ...[...new Set(t.errors)].slice(0, 5)];
    await t.close();
    if (msgs.length) { failed++; console.log(`FAIL ${sc.name}: ${msgs.join(' | ')}`); } else console.log(`PASS ${sc.name}`);
  }
  await browser.close();
  console.log(failed ? `\n${failed} scenario(s) failed` : '\nall scenarios passed');
  process.exit(failed ? 1 : 0);
})();

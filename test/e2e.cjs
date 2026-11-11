#!/usr/bin/env node
// End-to-end suite for Cactus. Plays real games in real (headless Chromium) browsers.
//
//   npx wrangler dev --port 8790 --var TEST_HOOKS:1 &    (from the repository root)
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
// SHOTS=<dir> saves screenshots of the layout scenarios there, for a human to look at.
const shot = (p, name) => (process.env.SHOTS ? p.page.screenshot({ path: `${process.env.SHOTS}/${name}.png` }) : null);

/* ---------- per-scenario harness ---------- */
let browser;
class T {
  constructor(name) { this.name = name; this.players = []; this.soft = []; this.errors = []; this.live = true; }
  // Soft check: records a failure but keeps the scenario running, so one bug doesn't hide the next.
  check(cond, msg) { if (!cond) this.soft.push(msg); return !!cond; }
  // mobile: iPhone 13 (390x664 visible), viewport overrides its size. gate: lets the test cut the WebSocket.
  async player(label, { mobile = false, viewport, gate = false, reduced = false } = {}) {
    const opts = mobile ? { ...IPHONE, ...(viewport ? { viewport } : {}) } : { viewport: viewport || { width: 1280, height: 900 } };
    if (reduced) opts.reducedMotion = 'reduce';
    const ctx = await browser.newContext(opts);
    // Google Fonts is an external dependency; stub it so a sandboxed network can't produce console noise.
    await ctx.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.fulfill({ status: 200, contentType: 'text/css', body: '' }));
    const p = { label, ctx, mobile };
    if (gate) {
      // While blocked, every connection attempt is closed before it reaches the server.
      p.gate = { blocked: false, socks: [] };
      await ctx.routeWebSocket(/\/ws\//, (ws) => {
        if (p.gate.blocked) return void ws.close().catch(() => {});
        p.gate.socks.push({ ws, server: ws.connectToServer() });
      });
    }
    const page = await ctx.newPage();
    p.page = page;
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
// Joining by code with a name seats you directly: no second form asking for the same name.
async function joinByCode(p, code, name) {
  await p.page.goto(BASE);
  await p.page.fill('#nameIn', name);
  await p.page.fill('#codeIn', code.toLowerCase());
  await tap(p, '#joinBtn');
  await until(p, () => S && S.you >= 0, null, 6000, 'seated straight from the join form');
  eq(await p.page.evaluate(() => !!document.querySelector('#sitName') && !document.querySelector('#sitName').closest('[hidden]')), false, `[${p.label}] no second name form after joining by code`);
}

// Seats n players (player 0 hosts), sets the peek count and deals. Returns players in seat order.
async function setup(t, n, { peek = 0, mobile = [], viewport, reduced = false } = {}) {
  const ps = [];
  ps.push(await t.player('P0', { mobile: mobile.includes(0), viewport: mobile.includes(0) ? viewport : undefined, reduced }));
  const code = await createTable(ps[0], 'P0');
  for (let i = 1; i < n; i++) {
    ps.push(await t.player('P' + i, { mobile: mobile.includes(i), viewport: mobile.includes(i) ? viewport : undefined, reduced }));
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

/* ---------- drag helpers: mouse on desktop, real touch events (CDP) on phones ---------- */
async function centerOf(p, sel) {
  const loc = p.page.locator(sel).first();
  await loc.scrollIntoViewIfNeeded().catch(() => {});
  const b = await loc.boundingBox();
  if (!b) throw new Fail(`[${p.label}] nothing to drag at ${sel}`);
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
}
async function touch(p, type, pt) {
  p.cdp = p.cdp || (await p.ctx.newCDPSession(p.page));
  await p.cdp.send('Input.dispatchTouchEvent', { type, touchPoints: pt ? [{ x: pt.x, y: pt.y }] : [] });
}
async function dragStart(p, sel) {
  const a = await centerOf(p, sel);
  p.at = a;
  if (p.mobile) await touch(p, 'touchStart', a);
  else { await p.page.mouse.move(a.x, a.y); await p.page.mouse.down(); }
}
// Moves the pointer onto sel (or by an offset {dx, dy}) in small steps, like a finger would.
async function dragMove(p, to, steps = 8) {
  const b = typeof to === 'string' ? await centerOf(p, to) : { x: p.at.x + to.dx, y: p.at.y + to.dy };
  for (let i = 1; i <= steps; i++) {
    const pt = { x: p.at.x + ((b.x - p.at.x) * i) / steps, y: p.at.y + ((b.y - p.at.y) * i) / steps };
    if (p.mobile) await touch(p, 'touchMove', pt); else await p.page.mouse.move(pt.x, pt.y);
  }
  p.at = b;
}
async function dragEnd(p) { if (p.mobile) await touch(p, 'touchEnd'); else await p.page.mouse.up(); }
async function drag(p, from, to) { await dragStart(p, from); await dragMove(p, to); await dragEnd(p); }
const ghosts = (p) => p.page.evaluate(() => document.querySelectorAll('#layer .ghost').length);
// The play area (turn bar to actions) is fully on screen without scrolling, and nothing overflows sideways.
async function fits(p, what) {
  await p.page.evaluate(() => scrollTo(0, 0));
  const m = await p.page.evaluate(() => ({ bottom: Math.ceil(document.querySelector('.play').getBoundingClientRect().bottom), h: innerHeight, sw: document.documentElement.scrollWidth, w: innerWidth }));
  assert(m.bottom <= m.h, `[${p.label}] ${what}: play area ends at ${m.bottom}px, below the ${m.h}px viewport`);
  assert(m.sw <= m.w, `[${p.label}] ${what}: page overflows sideways (${m.sw} > ${m.w})`);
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

/* ---------- card places: a slot's grid cell depends only on its index ---------- */
// Where the player sees each slot of player pi's hand: {slot, row, col, face}, measured from the settled DOM
// (card centres relative to the hand container, divided by the card pitch).
const settle = (p) => p.page.waitForFunction(() => !document.getAnimations().some((x) => x.constructor === Animation && (x.playState === "running" || x.playState === "paused")), null, { timeout: 4000, polling: 50 }).catch(() => {});
async function cells(p, pi) {
  await settle(p);
  return p.page.evaluate((pi) => {
    const els = [...document.querySelectorAll(`[data-anchor^="p:${pi}:"]`)];
    if (!els.length) return [];
    const box = els[0].parentElement, b = box.getBoundingClientRect(), cs = getComputedStyle(box);
    const r0 = els[0].getBoundingClientRect();
    const px = r0.width + (parseFloat(cs.columnGap) || 0), py = r0.height + (parseFloat(cs.rowGap) || 0);
    return els.map((el) => {
      const r = el.getBoundingClientRect(), x = (r.left + r.width / 2 - b.left - r0.width / 2) / px, y = (r.top + r.height / 2 - b.top - r0.height / 2) / py;
      return { slot: +el.dataset.anchor.split(':')[2], row: Math.round(y), col: Math.round(x), off: Math.max(Math.abs(x - Math.round(x)), Math.abs(y - Math.round(y))), face: el.dataset.face };
    }).sort((a, c) => a.slot - c.slot);
  }, pi);
}
// The rule: slots 0-3 are the 2x2 base, then columns of two grow to the right.
const cellOf = (si) => (si < 4 ? { row: si >> 1, col: si & 1 } : { row: si & 1, col: si >> 1 });
const where = (cs) => cs.map((c) => `${c.slot}:${c.row},${c.col}`).join(' ');

/* ---------- scenarios ---------- */
const scenarios = [];
const scenario = (name, fn, timeout = 90000) => scenarios.push({ name, fn, timeout });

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
  for (const p of [a, b]) {
    eq(await p.page.locator('.peekrow [data-peek]').filter({ visible: true }).count(), 0, `[${p.label}] a guest sees no greyed-out peek buttons`);
    eq((await p.page.locator('.peek-val').textContent()).trim(), '2', `[${p.label}] a guest reads the chosen peek count`);
  }
  await tap(host, '[data-peek="3"]');
  await until(b, () => document.querySelector('.peek-val').textContent === '3', null, 3000, 'the guest sees the new count');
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
  await until(b, () => S.phase === 'decide', null, 3000, 'taker got the state');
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
  await until(a, () => S.peekCount === 3 && document.querySelector('.results .peek-val:not([hidden])')?.textContent === '3', null, 3000, 'others see the choice');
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
  eq(s.deckCount, 108 - 36, 'two 54-card decks minus 36 dealt; the discard pile starts empty');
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

scenario('phone: scores, table talk and How to play live in a sheet; it stays open while others act and marks news', async (t) => {
  const [a, b] = await setup(t, 2, { mobile: [0] });
  await rig(a, { hands: H4, discard: ['KS'], next: ['5H', '6H', '7H'] });
  await readyAll([a, b]);
  eq(await a.page.evaluate(() => getComputedStyle(document.querySelector('.side')).visibility), 'hidden', 'the side panels are tucked away during play');
  await tap(a, '#sideBtn');
  await until(a, () => document.body.classList.contains('sheet') && document.querySelector('.side').getBoundingClientRect().top >= 0 && getComputedStyle(document.querySelector('.side')).transform === 'none', null, 2000, 'the sheet opens over the table');
  await tap(a, '.side details.rules summary');
  await until(a, () => document.querySelector('.side details.rules').open, null, 2000, 'rules open');
  await drawSwap(b, 0);
  await until(a, () => S.turn === 0, null, 3000, 'P1 acted');
  await sleep(300);
  eq(await a.page.evaluate(() => [document.querySelector('.side details.rules').open, document.body.classList.contains('sheet')]), [true, true], 'rules and sheet still open after a re-render');
  eq(await a.page.evaluate(() => [document.documentElement.scrollHeight <= innerHeight, document.documentElement.scrollWidth <= innerWidth]), [true, true], 'the page itself never scrolls');
  await tap(a, '#sheetClose');
  await until(a, () => !document.body.classList.contains('sheet'), null, 2000, 'closed');
  await sleep(400);
  await drawSwap(a, 1); // the table is fully usable again
  await until(a, () => document.querySelector('#sideBtn').classList.contains('unread'), null, 2000, 'new log lines put a dot on the Scores button');
  await tap(a, '#sideBtn');
  await until(a, () => !document.querySelector('#sideBtn').classList.contains('unread'), null, 2000, 'opening clears the dot');
  eq(await a.page.evaluate(() => document.querySelector('.side details.rules').open), true, 'rules still open after my own move');
  await tap(a, '.side details.rules summary');
  await rig(a, { discard: ['QS'] });
  eq(await a.page.evaluate(() => document.querySelector('.side details.rules').open), false, 'closing sticks too');
  await a.page.keyboard.press('Escape');
  await until(a, () => !document.body.classList.contains('sheet'), null, 2000, 'Escape closes the sheet');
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

scenario('the host leaves mid-round: the next player takes over skipping, dealing and starting', async (t) => {
  const ps = await setup(t, 3);
  const [a, b, c] = ps;
  // P0 (host) has the lowest hand, so they win the round while away.
  await rig(a, { hands: { 0: ['AS', 'AH', 'AD', 'AC'], 1: ['KS', 'QS', 'JS', '10S'], 2: ['KC', 'QC', 'JC', '10C'] }, discard: ['9H'], next: ['9D', '9C', '9S', '8D', '8C'] });
  await readyAll(ps);
  await drawSwap(b, 0);
  await drawSwap(c, 0);
  await until(a, () => S.turn === 0 && S.phase === 'draw', null, 3000, "the host's turn");
  await tap(a, '#leaveBtn');
  const ask = await a.page.textContent('.dock');
  assert(/stay seated as Away/.test(ask) && /rejoin with the link/.test(ask) && /skip your turns/.test(ask), `the confirm says what leaving mid-round means: ${ask}`);
  await tap(a, '#leaveConfirmBtn');
  await a.page.waitForSelector('#nameIn', { timeout: 3000 });
  eq(await a.page.inputValue('#codeIn'), ps.code, 'the entry page offers the table code to come back');
  for (const p of [b, c]) await until(p, () => S.players[0].online === false, null, 2000, 'the host shows as Away at once');
  await until(b, () => S.hostIdx === 1, null, 3000, 'P1 is the acting host');
  await until(b, () => /^Skip P0$/.test(document.querySelector('#skipTurnBtn')?.textContent.trim() || ''), null, 3000, 'P1 is offered Skip P0');
  eq(await count(c, '#skipTurnBtn'), 0, 'only the acting host can skip');
  await tap(b, '#skipTurnBtn');
  await until(c, () => S.turn === 1 && S.phase === 'draw', null, 3000, "the skip passes the turn on to P1");
  await cactus(b);
  await drawSwap(c, 3);
  await until(b, () => S.turn === 0, null, 3000, "the away host's last turn");
  await tap(b, '#skipTurnBtn');
  for (const p of [b, c]) await until(p, () => S.status === 'roundEnd', null, 4000, 'round end');
  eq((await st(b)).chooserIdx, 0, 'the away host won');
  const hint = await c.page.textContent('.prompt');
  assert(/P0 is away, so P1/.test(hint) && !/P0 won, so they/.test(hint), `a bystander is told who deals instead: ${hint}`);
  await seesNudge(c, 'Nudge P1', 'the bystander nudges the stand-in dealer');
  assert(/away, so you can deal/.test(await b.page.textContent('.prompt')), 'the acting host is told to deal');
  await tap(b, '[data-peek="0"]');
  await until(b, () => S.peekCount === 0, null, 3000, 'the acting host picks the peek count');
  await tap(b, '#startBtn');
  for (const p of [b, c]) await until(p, () => S.status === 'peek' && S.round === 2, null, 4000, 'round 2 dealt');
  await rig(b, { hands: H4, discard: ['KS'], next: ['5H'] });
  for (const p of [b, c]) await tap(p, '#readyBtn:not([disabled])');
  await until(b, () => /Start without P0/.test(document.querySelector('#skipTurnBtn')?.textContent || ''), null, 3000, 'the acting host can start without P0');
  await tap(b, '#skipTurnBtn');
  for (const p of [b, c]) await until(p, () => S.status === 'play', null, 3000, 'round 2 starts without the away host');
  const s = await st(c);
  const up = [a, b, c][s.turn];
  eq(s.players[s.turn].online, true, 'an online player is up');
  await drawSwap(up, 0);
  await until(c, (n) => S.turn !== n, s.turn, 3000, 'play continues');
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
  assert(/Have an A\?/.test(await a.page.textContent('.prompt')), `"an" before A: ${await a.page.textContent('.prompt')}`);
  await tap(a, '#matchBtn');
  assert(/Only an A matches/.test(await a.page.textContent('.prompt')), `"an" before A in match mode: ${await a.page.textContent('.prompt')}`);
  await tap(a, '#matchBtn');
  await rig(a, { discard: ['AD', '8S'] });
  assert(/Have an 8\?/.test(await a.page.textContent('.prompt')), `"an" before 8: ${await a.page.textContent('.prompt')}`);
  await rig(a, { discard: ['8S', 'AD'] });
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
  await waitToast(a, /^Matched! Your Jack is next in line\.$/);
  eq((await toasts(a)).filter((x) => /Now use/.test(x)), [], 'no toast telling P0 to use the Jack now');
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

/* ---------- direct manipulation, responsiveness and safety ---------- */
scenario('drag the drawn card onto a slot to swap; an illegal drop snaps back (touch)', async (t) => {
  const [a, b] = await setup(t, 2, { mobile: [1] });
  await rig(a, { hands: H4, discard: ['KS'], next: ['5H'] });
  await readyAll([a, b]);
  await tap(b, '[data-anchor="deck"].click');
  await until(b, () => S.phase === 'decide', null, 3000, 'holding');
  // Dropped on an opponent's card: not a legal target, so nothing is sent and the card goes back.
  await dragStart(b, '[data-anchor="held"]');
  await dragMove(b, '[data-anchor="p:1:0"]');
  eq(await b.page.evaluate(() => [...document.querySelectorAll('.drop-ok')].map((e) => e.dataset.anchor).sort()), ['p:1:0', 'p:1:1', 'p:1:2', 'p:1:3'], 'my 4 cards highlight as drop targets');
  await dragMove(b, '[data-anchor="p:0:0"]');
  await dragEnd(b);
  await sleep(500);
  eq([(await st(b)).phase, await ghosts(b)], ['decide', 0], 'illegal drop: still holding, the card snapped back');
  await drag(b, '[data-anchor="held"]', '[data-anchor="p:1:2"]');
  await until(a, () => S.turn === 0 && S.discardTop === '8C', null, 3000, 'swap by drag lands, 8C on the discard');
  assert((await st(a)).log.some((l) => /card 3/.test(l)), 'log names slot 3');
  await sleep(300);
  eq([await ghosts(b), await count(b, '.lifted')], [0, 0], 'drag leftovers cleaned up');
});

scenario('drag my card onto the discard pile to match, right and wrong', async (t) => {
  const [a, b] = await setup(t, 2);
  await rig(a, { hands: { 0: ['7D', '2C', '3C', '4C'], 1: H4[1] }, discard: ['10H', '7S'], next: ['5H', '9H'] });
  await readyAll([a, b]);
  await dragStart(a, '[data-anchor="p:0:0"]');
  await dragMove(a, '[data-anchor="discard"]');
  eq(await count(a, '[data-anchor="discard"].drop-hover'), 1, 'the pile lights up under the dragged card');
  await dragEnd(a);
  for (const p of [a, b]) await until(p, () => S.discardTop === '7D' && S.players[0].hand[0] === null, null, 3000, 'matched by drag');
  await waitToast(b, /matched/i);
  // A wrong guess: everyone sees the real card, then it goes home and a penalty card is added.
  await drag(a, '[data-anchor="p:0:1"]', '[data-anchor="discard"]');
  const seen = await b.page.waitForFunction(() => {
    const el = [...document.querySelectorAll('body > .card')].find((e) => !e.classList.contains('back'));
    return el && el.getAttribute('aria-label');
  }, null, { timeout: 2500, polling: 30 }).then((h) => h.jsonValue()).catch(() => null);
  t.check(seen && /^2 of ♣/.test(seen), `opponent should see the wrong 2♣ face-up, saw ${JSON.stringify(seen)}`);
  for (const p of [a, b]) await until(p, () => S.players[0].hand[0] !== null, null, 3000, 'penalty card');
  await waitToast(a, /penalty/i);
  eq((await st(a)).discardTop, '7D', 'discard unchanged by the wrong match');
  await sleep(1800);
  eq(await handFaces(a, 0), ['X', 'X', 'X', 'X'], 'slot 2 kept its card, the penalty card filled the empty slot 1');
});

scenario('Jack by drag: drop one card onto another', async (t) => {
  const [a, b] = await setup(t, 2);
  await rig(a, { hands: { 0: ['5D', '6D', '7D', '8D'], 1: ['JC', '2C', '3C', '4C'] }, discard: ['10H'], next: ['9H'] });
  await readyAll([a, b]);
  await drawSwap(b, 0);
  await until(b, () => S.phase === 'power' && S.power === 'J', null, 3000, 'jack power');
  await dragStart(b, '[data-anchor="p:0:1"]');
  await dragMove(b, '[data-anchor="p:1:3"]');
  eq(await count(b, '.drop-ok'), 7, 'every other card on the table is a target');
  await dragEnd(b);
  await until(a, () => S.turn === 0 && S.phase === 'draw', null, 3000, 'jack done');
  assert((await st(a)).log.some((l) => /swapped P0's card 2 with P1's card 4/.test(l)), 'log shows the dragged swap');
});

scenario("a drag in progress survives another player's move, and cancels cleanly if it becomes illegal", async (t) => {
  const [a, b] = await setup(t, 2);
  await rig(a, { hands: { 0: ['7D', '2C', '3C', '4C'], 1: H4[1] }, discard: ['10H', '7S'], next: ['5H'] });
  await readyAll([a, b]);
  await dragStart(a, '[data-anchor="p:0:0"]');
  await dragMove(a, { dx: 0, dy: -40 });
  eq(await ghosts(a), 1, 'drag started');
  await tap(b, '[data-anchor="deck"].click'); // P1's draw arrives on P0's screen mid-drag
  await until(a, () => S.phase === 'decide', null, 3000, "P1's move arrived");
  eq(await ghosts(a), 1, "the drag survived P1's move");
  eq(await count(a, '[data-anchor="discard"].drop-ok'), 1, 'the pile is still a drop target');
  await dragMove(a, '[data-anchor="discard"]');
  await dragEnd(a);
  await until(a, () => S.players[0].hand[0] === null, null, 3000, 'the surviving drag still matches');
  // A state update takes the dragged card away: the drag cancels without sending anything.
  await dragStart(a, '[data-anchor="p:0:1"]');
  await dragMove(a, { dx: 0, dy: -40 });
  eq(await ghosts(a), 1, 'second drag started');
  await wsSend(b, { type: 'rig', hands: { 0: [null, null, '3C', '4C'] } });
  await until(a, () => S.players[0].hand[1] === null, null, 3000, 'card removed under the drag');
  await waitToast(a, /isn't possible any more/i);
  await sleep(350);
  eq([await ghosts(a), await count(a, '.lifted')], [0, 0], 'drag cancelled cleanly');
  await dragMove(a, '[data-anchor="discard"]');
  await dragEnd(a);
  await sleep(300);
  eq((await st(a)).discardTop, '7D', 'nothing was sent');
});

scenario('double tap on the deck sends one draw: instant feedback, no error', async (t) => {
  const [a, b] = await setup(t, 2);
  await rig(a, { hands: H4, discard: ['KS'], next: ['5H'] });
  await readyAll([a, b]);
  const before = (await st(b)).deckCount;
  await b.page.evaluate(() => { const real = ws.send.bind(ws); window.__sent = []; ws.send = (m) => { window.__sent.push(JSON.parse(m).type); real(m); }; });
  const sentAtOnce = await b.page.evaluate(() => { const d = document.querySelector('[data-anchor="deck"]'); d.click(); return d.classList.contains('sent'); });
  assert(sentAtOnce, 'the deck shows the sent state in the same frame as the tap');
  await b.page.locator('[data-anchor="deck"]').dblclick();
  await until(b, () => S.phase === 'decide', null, 3000, 'drawn');
  await sleep(800);
  eq(await b.page.evaluate(() => window.__sent), ['draw'], 'exactly one draw sent for three quick taps');
  eq((await st(b)).deckCount, before - 1, 'one card left the deck');
  eq(await toasts(b), [], 'no error toast');
  eq(await count(b, '.card.sent'), 0, 'sent state cleared once the server answered');
});

scenario('Cactus needs a confirm; cancelling leaves the game untouched', async (t) => {
  const [a, b] = await setup(t, 2, { mobile: [1] });
  await rig(a, { hands: H4, discard: ['KS'] });
  await readyAll([a, b]);
  await tap(b, '#cactusBtn');
  const text = await b.page.textContent('.prompt');
  assert(/last turn/i.test(text) && /penalty/i.test(text), `the confirm explains the consequence: ${text}`);
  eq(await count(b, '#cactusConfirmBtn'), 1, 'confirm button shown');
  await tap(b, '#cactusCancelBtn');
  eq(await count(b, '#cactusConfirmBtn'), 0, 'confirm gone after cancel');
  await sleep(300);
  const s = await st(a);
  eq([s.cactusBy, s.turn, s.phase], [null, 1, 'draw'], 'cancel: nothing happened');
  await tap(b, '#cactusBtn');
  await sleep(6600);
  eq([await count(b, '#cactusConfirmBtn'), await count(b, '#cactusBtn')], [0, 1], 'the confirm cancels itself after a few seconds');
  eq((await st(a)).cactusBy, null, 'still no Cactus');
  await cactus(b);
  await until(a, () => S.cactusBy === 1 && S.turn === 0, null, 3000, 'the confirmed call reaches the other player');
});

scenario('Queen reveal: big card for the peeker only, dismissed by a tap', async (t) => {
  const [a, b] = await setup(t, 2);
  await rig(a, { hands: { 0: ['5D', '6D', '7D', '8D'], 1: ['QC', '2C', '3C', '4C'] }, discard: ['10H'], next: ['9H'] });
  await readyAll([a, b]);
  await drawSwap(b, 0);
  await until(b, () => S.phase === 'power' && S.power === 'Q', null, 3000, 'queen power');
  await tap(b, '[data-anchor="p:0:2"].click');
  await b.page.waitForSelector('.reveal .card', { timeout: 3000 }).catch(() => { throw new Fail('no reveal overlay for the peeker'); });
  const label = await b.page.textContent('.reveal');
  assert(/P0's card 3/.test(label) && /bottom left/.test(label), `the reveal names whose card and where: ${label}`);
  eq(await b.page.getAttribute('.reveal .card', 'aria-label'), '7 of ♦, 7 points', 'the reveal shows the peeked card');
  eq(await face(b, 'p:0:2'), '7D', 'the table card exposes the face during the reveal');
  await sleep(300);
  eq(await count(a, '.reveal'), 0, 'the other player sees no reveal');
  await b.page.locator('.reveal-panel').click();
  await until(b, () => !document.querySelector('.reveal'), null, 1000, 'reveal dismissed by a tap');
  await until(b, () => document.querySelector('[data-anchor="p:0:2"]').dataset.face === 'X', null, 1000, 'card face-down again');
});

scenario('a Queen peek makes nobody send a nudge; the peeked card gets an outline, not a wiggle, for the others', async (t) => {
  const ps = await setup(t, 3);
  const [a, b, c] = ps;
  await rig(a, { hands: { 0: ['5D', '6D', '7D', '8D'], 1: ['QC', '2C', '3C', '4C'], 2: H4[2] }, discard: ['10H'], next: ['9H'] });
  await readyAll(ps);
  for (const p of ps) await p.page.evaluate(() => { const real = ws.send.bind(ws); window.__sent = []; ws.send = (m) => { window.__sent.push(JSON.parse(m).type); real(m); }; });
  await drawSwap(b, 0);
  await until(b, () => S.phase === 'power' && S.power === 'Q', null, 3000, 'queen power');
  await sleep(1500);
  // The Queen itself legitimately flies to the discard pile; the hands and the peeked card must stay put.
  const still = [a, c].map((p) => sampleBoxes(p, 1000, '.hand .card, .hand, .seat, .mine, .opps'));
  await tap(b, '[data-anchor="p:0:2"].click');
  for (const p of [a, c]) await until(p, () => [...document.querySelector('[data-anchor="p:0:2"]').getAnimations()].some((x) => x.constructor === Animation), null, 2000, 'the peeked card shows an indicator');
  await sleep(500);
  for (const p of [a, c]) eq(await p.page.evaluate(() => { const cs = getComputedStyle(document.querySelector('[data-anchor="p:0:2"]')); return cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0; }), true, `[${p.label}] the outline indicator is visible mid-peek`);
  await sleep(900);
  for (const p of [a, c]) eq(await p.page.evaluate(() => [...document.querySelector('[data-anchor="p:0:2"]').getAnimations()].filter((x) => x.constructor === Animation).length), 0, `[${p.label}] the indicator lasts about a second`);
  await stillBoxes(still[0], 'peek seen by P0'); await stillBoxes(still[1], 'peek seen by P2');
  for (const p of ps) {
    eq((await p.page.evaluate(() => window.__sent)).filter((x) => x === 'nudge'), [], `[${p.label}] sent no nudge`);
    eq((await toasts(p)).filter((x) => /nudge/i.test(x)), [], `[${p.label}] no nudge toast or nudge error`);
  }
});

scenario('a dropped connection shows Reconnecting and disables controls until it is back', async (t) => {
  const a = await t.player('P0', { gate: true });
  const code = await createTable(a, 'P0');
  const b = await t.player('P1');
  await joinByLink(b, code, 'P1');
  await until(a, () => S.players.length === 2, null, 4000, 'two seated');
  await tap(a, '[data-peek="0"]');
  await until(a, () => S.peekCount === 0, null, 3000, 'peek 0');
  await tap(a, '#startBtn');
  await until(b, () => S.status === 'peek', null, 4000, 'dealt');
  await rig(a, { hands: H4, discard: ['KS'], next: ['5H'] });
  await readyAll([a, b]);
  await drawSwap(b, 0);
  await until(a, () => S.turn === 0, null, 3000, 'P0 to play');
  eq(await count(a, '[data-anchor="deck"].click'), 1, 'deck tappable while online');
  a.gate.blocked = true;
  for (const s of a.gate.socks) { await s.ws.close().catch(() => {}); await s.server.close().catch(() => {}); }
  await until(a, () => /Reconnecting/.test(document.querySelector('#conn')?.textContent || ''), null, 3000, 'Reconnecting status');
  assert(/Reconnecting/.test(await a.page.textContent('.prompt')), 'the instruction says it is reconnecting');
  eq(await count(a, '.card.click'), 0, 'no card is tappable while offline');
  eq(await count(a, '.dock button:not([disabled])'), 0, 'action buttons disabled while offline');
  await a.page.locator('[data-anchor="deck"]').click();
  await sleep(200);
  eq((await st(b)).phase, 'draw', 'a tap while offline sends nothing');
  a.gate.blocked = false;
  await until(a, () => !document.querySelector('#conn')?.textContent && document.querySelector('[data-anchor="deck"].click'), null, 8000, 'back online with controls live');
  await waitToast(a, /back at the table/i);
  await tap(a, '[data-anchor="deck"].click');
  await until(a, () => S.phase === 'decide', null, 3000, 'can play again');
});

for (const n of [2, 4]) scenario(`phone 390x844: the play area fits without scrolling (${n} players)`, async (t) => {
  const ps = await setup(t, n, { peek: 2, mobile: [1], viewport: { width: 390, height: 844 } });
  const ph = ps[1];
  await rig(ps[0], { hands: { 0: ['JC', '2C', '3C', '4C'], 1: ['5H', '6H', '7H', '8H'], 2: H4[2], 3: H4[1] }, discard: ['KS'], next: ['5S', '9D'] });
  await tap(ph, '[data-anchor="p:1:0"].click');
  await until(ph, () => S.players[1].hand[0] !== 'X', null, 3000, 'peeked');
  await fits(ph, 'peek');
  for (const p of [ps[0], ...ps.slice(2)]) await wsSend(p, { type: 'ready' });
  await tap(ph, '[data-anchor="p:1:1"].click');
  await tap(ph, '#readyBtn:not([disabled])');
  await until(ph, () => S.status === 'play' && S.turn === 1, null, 4000, 'phone player first');
  await fits(ph, 'my turn');
  await tap(ph, '#cactusBtn');
  await fits(ph, 'Cactus confirm');
  await tap(ph, '#cactusCancelBtn');
  await tap(ph, '[data-anchor="deck"].click');
  await until(ph, () => S.phase === 'decide', null, 3000, 'holding');
  await fits(ph, 'holding a card');
  await drag(ph, '[data-anchor="held"]', '[data-anchor="p:1:3"]');
  await until(ph, () => S.turn !== 1, null, 3000, 'swapped by touch drag');
  await fits(ph, 'watching');
});

/* ---------- layout on real screen sizes ---------- */
// Nothing scrolls sideways, the phone keeps its real width (a page wider than the screen makes it zoom out),
// and every name-bearing element stays inside the screen.
async function noSideways(p, what) {
  await p.page.evaluate(() => scrollTo(0, 0));
  // Measure the settled layout: a card in flight may briefly reach past the edge.
  await p.page.waitForFunction(() => !document.getAnimations().some((x) => x.constructor === Animation && x.playState === 'running'), null, { timeout: 3000, polling: 50 }).catch(() => {});
  const m = await p.page.evaluate(() => {
    const out = [...document.querySelectorAll('.plate, .turnbar, #nudgeBtn, .btn, .toast, .rrow, .brow, .spot, .pile-label, .reveal-who b')]
      .filter((e) => e.offsetParent || e.getClientRects().length)
      .map((e) => { const r = e.getBoundingClientRect(); return { k: e.className || e.id, l: Math.floor(r.left), r: Math.ceil(r.right) }; })
      .filter((x) => x.l < 0 || x.r > innerWidth);
    const nb = document.querySelector('#nudgeBtn'), ns = nb?.querySelector('span');
    const label = ns ? ns.getBoundingClientRect().right <= nb.getBoundingClientRect().right - 8 : true;
    return { w: innerWidth, sw: document.documentElement.scrollWidth, out, label };
  });
  eq(m.w, p.viewport, `[${p.label}] ${what}: the page keeps the screen width`);
  assert(m.sw <= m.w, `[${p.label}] ${what}: the page scrolls sideways (${m.sw} > ${m.w})`);
  eq(m.out, [], `[${p.label}] ${what}: elements outside the screen`);
  assert(m.label, `[${p.label}] ${what}: the Nudge label overruns its button`);
}
// Every card of my hand is fully on screen and above the instruction panel.
async function handVisible(p, what) {
  await p.page.waitForFunction(() => !document.getAnimations().some((x) => x.constructor === Animation && x.playState === 'running'), null, { timeout: 3000, polling: 50 }).catch(() => {});
  const m = await p.page.evaluate(() => {
    const dock = document.querySelector('.dock').getBoundingClientRect();
    const cards = [...document.querySelectorAll('.mine .hand .card')].map((c) => c.getBoundingClientRect());
    return { n: cards.length, bottom: Math.max(...cards.map((r) => r.bottom)), top: Math.min(...cards.map((r) => r.top)), dockTop: dock.top, h: innerHeight };
  });
  assert(m.n > 0, `[${p.label}] ${what}: no hand shown`);
  assert(m.top >= 0 && m.bottom <= m.h, `[${p.label}] ${what}: my hand spans ${Math.round(m.top)}..${Math.round(m.bottom)}px, outside the ${m.h}px screen`);
  assert(m.bottom <= m.dockTop, `[${p.label}] ${what}: the instruction panel (top ${Math.round(m.dockTop)}px) covers my hand (bottom ${Math.round(m.bottom)}px)`);
  return m;
}
const W16 = 'W'.repeat(16);

scenario('16-character names: the phone page never scrolls sideways in lobby, play and round end', async (t) => {
  const a = await t.player('host');
  const code = await createTable(a, W16);
  const ph = await t.player('phone', { mobile: true, viewport: { width: 390, height: 844 } });
  ph.viewport = 390;
  await joinByLink(ph, code, W16);
  const c = await t.player('third');
  await joinByLink(c, code, W16);
  await until(ph, () => S.players.length === 3, null, 4000, 'three seated');
  await seesNudge(ph, `Nudge ${W16}`, 'lobby');
  await noSideways(ph, 'lobby');
  await shot(ph, '3-longnames-lobby-phone');
  await tap(a, '[data-peek="0"]');
  await until(a, () => S.peekCount === 0, null, 3000, 'peek 0');
  await tap(a, '#startBtn');
  for (const p of [a, ph, c]) await until(p, () => S.status === 'peek', null, 4000, 'dealt');
  await rig(a, { hands: { 0: ['5D', '6D', '7D', '8D'], 1: ['7C', '2C', '3C', '4C'], 2: ['KS', 'QS', '9S', '10S'] }, discard: ['9H', '7S'], next: ['5H', '6H', '2H'] });
  await readyAll([a, ph, c]);
  await noSideways(ph, 'my turn');
  await drawSwap(ph, 3);
  await until(ph, () => S.turn === 2, null, 3000, 'third player up');
  await tap(c, '[data-anchor="deck"].click');
  await until(ph, () => S.phase === 'decide', null, 3000, 'the third player holds a card');
  await seesNudge(ph, `Nudge ${W16}`, 'play');
  await noSideways(ph, 'watching a long-named player hold a card');
  await shot(ph, '3-longnames-play-phone');
  await tap(a, '#matchBtn');
  await tap(a, '[data-anchor="p:0:3"].click');
  await waitToast(ph, /^W{10}…/);
  await noSideways(ph, 'a toast naming a long-named player');
  await tap(c, '[data-anchor="p:2:3"].click');
  await until(c, () => S.turn === 0, null, 3000, 'host up');
  await cactus(a);
  await drawSwap(ph, 2);
  await drawSwap(c, 2);
  for (const p of [a, ph, c]) await until(p, () => S.status === 'roundEnd', null, 4000, 'round end');
  await sleep(600);
  await noSideways(ph, 'round end');
  await handVisible(ph, 'round end, three players and a penalty card');
  await shot(ph, '3-longnames-roundend-phone');
});

scenario('phone: a big hand stays fully visible above the instruction panel (7 cards at 390x664, 10 players at 390x844)', async (t) => {
  const [a, b] = await setup(t, 2, { mobile: [0] });
  await rig(a, { hands: { 0: ['2C', '3C', '4C', '5C', '6C', '7C', '8C'], 1: H4[1] }, discard: ['4S'], next: ['5H'] });
  await readyAll([a, b]);
  await tap(b, '[data-anchor="deck"].click');
  await until(a, () => S.phase === 'decide', null, 3000, 'P1 holds a card');
  await handVisible(a, '7 cards while P1 holds a card');
  await fits(a, '7 cards while P1 holds a card');
  await shot(a, '4-bighand-7cards-390x664');
  await tap(b, '[data-anchor="p:1:0"].click');
  await until(a, () => S.turn === 0, null, 3000, 'my turn');
  await tap(a, '[data-anchor="deck"].click');
  await until(a, () => S.phase === 'decide', null, 3000, 'holding');
  await handVisible(a, '7 cards while I hold a card');
  await fits(a, '7 cards while I hold a card');
  // A huge hand still fits the screen: it grows sideways in columns of two and shrinks, nothing scrolls.
  await rig(b, { hands: { 0: Array.from({ length: 16 }, () => '2D') } });
  await until(a, () => S.players[0].hand.length === 16, null, 3000, '16 cards');
  await sleep(400);
  await handVisible(a, '16 cards');
  await fits(a, '16 cards');
});

scenario('phone 390x844 with 10 players: my whole hand is above the panel', async (t) => {
  const ps = await setup(t, 10, { mobile: [1], viewport: { width: 390, height: 844 } });
  const ph = ps[1];
  await readyAll(ps);
  await handVisible(ph, '10 players, my turn');
  await fits(ph, '10 players, my turn');
  await shot(ph, '4-layout-10p-390x844');
  await rig(ps[0], { hands: { 1: ['2C', '3C', '4C', '5C', '6C'] } });
  await until(ph, () => S.players[1].hand.length === 5, null, 3000, '5 cards');
  await handVisible(ph, '10 players, 5 cards');
  await fits(ph, '10 players, 5 cards');
});

for (const n of [2, 4]) scenario(`phone on its side 844x390: hand, piles and panel fit on screen (${n} players)`, async (t) => {
  const ps = await setup(t, n, { peek: 2, mobile: [1], viewport: { width: 844, height: 390 } });
  const ph = ps[1];
  ph.viewport = 844;
  await rig(ps[0], { hands: { 0: H4[0], 1: ['5H', '6H', '7H', '8H'], 2: H4[2], 3: H4[1] }, discard: ['KS'], next: ['5S', '9D'] });
  await tap(ph, '[data-anchor="p:1:0"].click');
  await tap(ph, '[data-anchor="p:1:1"].click');
  await until(ph, () => S.players[1].hand[1] !== 'X', null, 3000, 'peeked');
  await fits(ph, 'peek');
  await handVisible(ph, 'peek');
  for (const p of [ps[0], ...ps.slice(2)]) await wsSend(p, { type: 'ready' });
  await tap(ph, '#readyBtn:not([disabled])');
  await until(ph, () => S.status === 'play' && S.turn === 1, null, 4000, 'phone player first');
  await tap(ph, '[data-anchor="deck"].click');
  await until(ph, () => S.phase === 'decide', null, 3000, 'holding');
  await fits(ph, 'holding a card');
  await handVisible(ph, 'holding a card');
  const vis = await ph.page.evaluate(() => ['[data-anchor="deck"]', '[data-anchor="discard"]', '[data-anchor="held"]', '.dock'].map((sel) => { const r = document.querySelector(sel).getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight && r.right <= innerWidth; }));
  eq(vis, [true, true, true, true], 'deck, discard, held card and panel are on screen');
  await noSideways(ph, 'holding a card');
  await shot(ph, `5-landscape-${n}p-844x390`);
  await drag(ph, '[data-anchor="held"]', '[data-anchor="p:1:3"]');
  await until(ph, () => S.turn !== 1, null, 3000, 'swapped by touch drag');
  await fits(ph, 'watching');
});

scenario('round end: results come into view and my revealed hand stays on screen (1280x800 and 390x844)', async (t) => {
  const a = await t.player('desk', { viewport: { width: 1280, height: 800 } });
  const code = await createTable(a, 'P0');
  const ph = await t.player('phone', { mobile: true, viewport: { width: 390, height: 844 } });
  await joinByLink(ph, code, 'P1');
  await until(a, () => S.players.length === 2, null, 4000, 'two seated');
  await tap(a, '[data-peek="0"]');
  await until(a, () => S.peekCount === 0, null, 3000, 'peek 0');
  // Scrolled down in the lobby: the deal brings the table into view.
  await ph.page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
  await tap(a, '#startBtn');
  await until(ph, () => S.status === 'peek', null, 4000, 'dealt');
  await until(ph, () => scrollY === 0, null, 2000, 'the deal scrolls the phone back to the table');
  await rig(a, { hands: { 0: ['5D', '6D', '7D', '8D'], 1: ['AS', '2S', '3S', '4S'] }, discard: ['KS'], next: ['9H', '9C'] });
  await readyAll([a, ph]);
  // Both scroll down to read the log while the round finishes.
  for (const p of [a, ph]) await p.page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
  await cactus(ph);
  for (const p of [a, ph]) await p.page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
  await tap(a, '[data-anchor="deck"].click');
  await until(a, () => S.phase === 'decide', null, 3000, 'holding');
  for (const p of [a, ph]) await p.page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
  await tap(a, '[data-anchor="p:0:0"].click');
  for (const p of [a, ph]) await until(p, () => S.status === 'roundEnd', null, 4000, 'round end');
  await sleep(1900); // past the Cactus banner;
  for (const p of [a, ph]) {
    const m = await p.page.evaluate(() => {
      const r = document.querySelector('.results').getBoundingClientRect();
      const cards = [...document.querySelectorAll('.mine .hand .card')].map((c) => c.getBoundingClientRect());
      return { y: scrollY, rTop: r.top, rBottom: r.bottom, handBottom: Math.max(...cards.map((c) => c.bottom)), handTop: Math.min(...cards.map((c) => c.top)), h: innerHeight };
    });
    eq(m.y, 0, `[${p.label}] round end scrolls back to the table`);
    assert(m.rTop >= 0 && m.rBottom <= m.h, `[${p.label}] the results are on screen (${Math.round(m.rTop)}..${Math.round(m.rBottom)} of ${m.h})`);
    assert(m.handTop >= 0 && m.handBottom <= m.h, `[${p.label}] my revealed hand is on screen (${Math.round(m.handTop)}..${Math.round(m.handBottom)} of ${m.h})`);
    await shot(p, `6-roundend-${p.label}`);
  }
});

scenario('toasts never cover the turn bar, the instruction or the cards (phone and desktop)', async (t) => {
  const [a, b] = await setup(t, 2, { mobile: [1], viewport: { width: 390, height: 844 } });
  await rig(a, { hands: H4, discard: ['KS'] });
  await readyAll([a, b]);
  await tap(a, '#nudgeBtn');
  await waitToast(b, /nudged you/);
  await tap(b, '#nudgeBtn').catch(() => {});
  await rig(a, { hands: { 0: ['5D', '2C', '3C', '4C'] }, discard: ['KS', '7S'] });
  await tap(a, '#matchBtn'); await tap(a, '[data-anchor="p:0:0"].click');
  for (const p of [a, b]) {
    await waitToast(p, /match|nudge/i);
    const m = await p.page.evaluate(() => {
      const hit = (r, s) => r.bottom > s.top && r.top < s.bottom && r.right > s.left && r.left < s.right;
      const tb = [...document.querySelectorAll('#toasts .toast')].map((x) => x.getBoundingClientRect());
      const zones = ['.turnbar', '.dock', '.card[data-anchor]'].flatMap((sel) => [...document.querySelectorAll(sel)].map((e) => [sel, e.getBoundingClientRect()]));
      return { n: tb.length, over: zones.filter(([, r]) => tb.some((x) => hit(x, r))).map(([sel]) => sel) };
    });
    assert(m.n > 0, `[${p.label}] a toast is showing`);
    eq(m.over, [], `[${p.label}] toasts overlap`);
  }
  await shot(b, '11-toast-phone');
});

scenario("phone: after Cactus the turn bar stays one line ('Your last turn')", async (t) => {
  const [a, b] = await setup(t, 2, { mobile: [0], viewport: { width: 390, height: 844 } });
  await rig(a, { hands: H4, discard: ['KS'] });
  await readyAll([a, b]);
  const before = await a.page.evaluate(() => document.querySelector('.turnbar').offsetHeight);
  await cactus(b);
  await until(a, () => S.turn === 0, null, 3000, 'my last turn');
  await sleep(1900); // the banner fades
  const m = await a.page.evaluate(() => ({ bar: document.querySelector('.turnbar').offsetHeight, who: document.querySelector('.turnbar .who').getBoundingClientRect().height, text: document.querySelector('.turnbar').textContent }));
  assert(/Your last turn/.test(m.text) && /Cactus/.test(m.text), `turn bar text: ${m.text}`);
  eq(m.bar, before, 'the turn bar keeps its height');
  assert(m.who <= 26, `the turn bar's text is one line (${m.who}px tall)`);
  await shot(a, '12-cactus-turnbar-phone');
});

scenario('phone: while reconnecting the header keeps Leave on screen; lobby tap targets are 44px', async (t) => {
  const a = await t.player('P0', { gate: true, mobile: true });
  a.viewport = 390;
  const code = await createTable(a, 'P0');
  const sizes = await a.page.evaluate(() => [...document.querySelectorAll('button')].filter((e) => e.getClientRects().length).map((e) => [e.id || e.dataset.peek || e.textContent.trim(), e.offsetHeight]).filter(([, h]) => h < 44));
  eq(sizes, [], 'buttons shorter than 44px on a phone');
  await shot(a, '14-lobby-host-phone');
  const b = await t.player('P1', { mobile: true });
  b.viewport = 390;
  await joinByLink(b, code, 'P1');
  await until(b, () => S.players.length === 2, null, 4000, 'two seated');
  await shot(b, '14-lobby-guest-phone');
  await tap(a, '#startBtn');
  await until(a, () => S.status === 'peek', null, 4000, 'dealt');
  a.gate.blocked = true;
  for (const s of a.gate.socks) { await s.ws.close().catch(() => {}); await s.server.close().catch(() => {}); }
  await until(a, () => /Reconnecting/.test(document.querySelector('#conn')?.textContent || ''), null, 3000, 'Reconnecting status');
  const m = await a.page.evaluate(() => { const r = document.querySelector('#leaveBtn').getBoundingClientRect(), c = document.querySelector('#conn').getBoundingClientRect(); return { right: r.right, top: r.top, w: innerWidth, conn: c.width > 0 }; });
  assert(m.right <= m.w && m.top >= 0, `Leave is on screen while reconnecting (right edge ${m.right} of ${m.w})`);
  assert(m.conn, 'the reconnecting indicator shows');
  await noSideways(a, 'reconnecting');
  await shot(a, '13-offline-phone');
});

scenario('a swap never blanks the discard pile, and the card flying to it passes over the hand', async (t) => {
  const [a, b] = await setup(t, 2);
  await rig(a, { hands: { 0: H4[0], 1: ['JC', '7C', '8C', '9C'] }, discard: ['10S'], next: ['6H'] });
  await readyAll([a, b]);
  for (const p of [a, b]) await p.page.evaluate(() => {
    window.__frames = [];
    const tick = () => {
      const d = document.querySelector('[data-anchor="discard"]');
      const flying = d.getAnimations().some((x) => x.constructor === Animation && x.playState === 'running');
      if (flying) {
        const under = document.querySelector('.stack.disc .card.under');
        const r = d.getBoundingClientRect();
        const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.closest('.card');
        window.__frames.push({ under: under ? under.dataset.face : null, onTop: top === d });
      }
      if (window.__frames.length < 400) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  await tap(b, '[data-anchor="deck"].click');
  await until(b, () => S.phase === 'decide', null, 3000, 'holding');
  await tap(b, '[data-anchor="p:1:0"].click');
  await until(a, () => S.discardTop === 'JC', null, 3000, 'JC on the pile');
  await sleep(120);
  await shot(a, '8-swap-midflight-observer');
  await sleep(900);
  for (const p of [a, b]) {
    const f = await p.page.evaluate(() => window.__frames);
    assert(f.length > 5, `[${p.label}] the swap animated (${f.length} frames)`);
    eq([...new Set(f.map((x) => x.under))], ['10S'], `[${p.label}] the old top (10S) shows under the incoming card for the whole flight`);
    eq(f.filter((x) => !x.onTop).length, 0, `[${p.label}] frames where the flying card was under something`);
    eq(await p.page.evaluate(() => document.querySelectorAll('.card.under').length), 0, `[${p.label}] the stand-in card is removed after landing`);
  }
});

// What the discard pile looks like: an outlined empty slot (no blank card behind it) or a card, and whether it is tappable.
const pileLook = (p) => p.page.evaluate(() => {
  const d = document.querySelector('[data-anchor="discard"]'), stack = d.parentElement, deck = document.querySelector('[data-anchor="deck"]');
  return {
    face: d.dataset.face, slot: d.classList.contains('empty') && getComputedStyle(d).borderStyle === 'dashed',
    blankBehind: getComputedStyle(stack, '::before').display !== 'none', tappable: d.classList.contains('click'),
    sameSize: Math.abs(d.offsetWidth - deck.offsetWidth) < 1 && Math.abs(d.offsetHeight - deck.offsetHeight) < 1,
    label: document.querySelector('.pile-label.disc').textContent,
  };
});
scenario('an empty discard pile: an outlined slot, nothing to take or match, until the first card lands', async (t) => {
  const [a, b] = await setup(t, 2);
  await wsSend(a, { type: 'rig', hands: H4, discard: [], next: ['5H', '9D'] });
  for (const p of [a, b]) await until(p, () => S.discardTop === null, null, 3000, 'an empty pile');
  await readyAll([a, b]);
  for (const p of [a, b]) {
    eq(await pileLook(p), { face: '', slot: true, blankBehind: false, tappable: false, sameSize: true, label: 'Discard' }, `[${p.label}] the empty pile`);
    eq(await count(p, '#matchBtn'), 0, `[${p.label}] no Match button with nothing to match`);
    assert(!/Have a|match/i.test(await p.page.textContent('.prompt')), `[${p.label}] no match hint: ${await p.page.textContent('.prompt')}`);
  }
  const hint = await b.page.textContent('.prompt');
  assert(/draw/i.test(hint) && !/discard|take/i.test(hint), `the first player is told to draw only: ${hint}`);
  eq(await count(b, '[data-anchor="discard"].click'), 0, 'the pile cannot be tapped');
  await wsSend(b, { type: 'take' });
  await waitToast(b, /./);
  eq((await st(b)).phase, 'draw', 'taking from an empty pile is refused');
  // The first card lands on the empty slot: the slot stays outlined under it until it lands, never a blank card.
  await a.page.evaluate(() => {
    window.__frames = [];
    const tick = () => {
      const d = document.querySelector('[data-anchor="discard"]');
      if (d.getAnimations().some((x) => x.constructor === Animation && x.playState === 'running')) {
        const u = document.querySelector('.stack.disc .card.under');
        window.__frames.push({ slot: !!u && u.classList.contains('empty'), blank: getComputedStyle(d.parentElement, '::before').display !== 'none' });
      }
      if (window.__frames.length < 400) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  await drawSwap(b, 0);
  await until(a, () => S.discardTop === '6C', null, 3000, 'the first card on the pile');
  await sleep(900);
  const f = await a.page.evaluate(() => window.__frames);
  assert(f.length > 5, `the first card flew onto the pile (${f.length} frames)`);
  eq([...new Set(f.map((x) => `${x.slot}/${x.blank}`))], ['true/false'], 'during the flight the empty slot shows under the card, with no blank card');
  eq(await pileLook(a), { face: '6C', slot: false, blankBehind: true, tappable: true, sameSize: true, label: 'Tap to take' }, 'the pile after the first swap');
  await until(b, () => /Have a 6\?/.test(document.querySelector('.prompt').textContent), null, 2000, 'the match hint once there is a card');
  eq(await count(a, '#matchBtn'), 1, 'the Match button appears');
  // Taking the only card empties the pile again: straight back to the slot.
  await tap(a, '[data-anchor="discard"].click');
  await until(b, () => S.phase === 'decide' && S.discardTop === null, null, 3000, 'the only discard taken');
  await sleep(500);
  eq(await pileLook(b), { face: '', slot: true, blankBehind: false, tappable: false, sameSize: true, label: 'Discard' }, 'the pile is an empty slot again');
  eq(await count(b, '#matchBtn'), 0, 'no Match button again');
  await shot(b, 'discard-empty-again');
});

/* ---------- the game is exactly the screen ---------- */
const FIT_VIEWS = [[320, 568], [390, 664], [390, 844], [844, 390], [1280, 800]];
const FIT_HANDS = [4, 7, 12];
const MIN_TAP = 40;
const plainHand = (k, off = 0) => Array.from({ length: k }, (_, i) => `${2 + ((i + off) % 9)}${'CDHS'[Math.floor((i + off) / 9) % 4]}`);
// No document scrolling either way; my hand and the piles fully on screen and clear of the panel; every tappable card big enough;
// at round end the results and every revealed hand on screen too.
async function fitCheck(v, what, { piles = true, ended = false } = {}) {
  await v.page.waitForFunction(() => !document.getAnimations().some((x) => x.constructor === Animation && x.playState === 'running'), null, { timeout: 3000, polling: 50 }).catch(() => {});
  const bad = await v.page.evaluate(({ piles, ended, min }) => {
    const out = [], d = document.documentElement, dock = document.querySelector('.dock').getBoundingClientRect();
    const inside = (r) => r.left >= -0.5 && r.top >= -0.5 && r.right <= innerWidth + 0.5 && r.bottom <= innerHeight + 0.5;
    const underDock = (r) => r.bottom > dock.top + 0.5 && r.top < dock.bottom - 0.5 && r.right > dock.left && r.left < dock.right;
    if (d.scrollHeight > innerHeight) out.push(`page scrolls down (${d.scrollHeight} > ${innerHeight})`);
    if (d.scrollWidth > innerWidth) out.push(`page scrolls sideways (${d.scrollWidth} > ${innerWidth})`);
    const check = (sel, label) => document.querySelectorAll(sel).forEach((el) => {
      const r = el.getBoundingClientRect(), id = el.dataset.anchor || label;
      if (!inside(r)) out.push(`${id} off screen (${Math.round(r.left)},${Math.round(r.top)},${Math.round(r.right)},${Math.round(r.bottom)})`);
      else if (underDock(r)) out.push(`${id} under the panel`);
    });
    check('.mine .hand .card', 'my card');
    const dk = document.querySelector('.dock').getBoundingClientRect(), pl = document.querySelector('.play').getBoundingClientRect();
    if (!inside(dk) || dk.bottom > pl.bottom + 0.5) out.push(`the instruction panel is cut off (bottom ${Math.round(dk.bottom)}, play ends ${Math.round(pl.bottom)})`);
    if (piles) check('[data-anchor="deck"], [data-anchor="discard"]', 'pile');
    if (ended) { check('.results', 'results'); check('.seat .card', 'opponent card'); }
    document.querySelectorAll('.card.click').forEach((el) => { const r = el.getBoundingClientRect(); if (Math.min(r.width, r.height) < min - 0.5) out.push(`${el.dataset.anchor} tappable but only ${Math.round(r.width)}x${Math.round(r.height)}`); });
    return [...new Set(out)].slice(0, 6);
  }, { piles, ended, min: MIN_TAP });
  eq(bad, [], `[${v.label}] ${what}`);
}
for (const n of [2, 4, 6, 10]) scenario(`the game is exactly the screen: ${n} players, hands of ${FIT_HANDS.join('/')} at ${FIT_VIEWS.length} sizes, in peek, play and round end`, async (t) => {
  const ps = await setup(t, n);
  const pid = await ps[1].page.evaluate(() => localStorage.getItem('cactus-pid'));
  // P1's seat, open in one tab per screen size (tabs of one player stay in sync).
  const views = [];
  for (const [w, h] of FIT_VIEWS) {
    const v = await t.player(`P1@${w}x${h}`, { mobile: w < 900, viewport: { width: w, height: h } });
    await v.ctx.addInitScript((id) => { try { localStorage.setItem('cactus-pid', id); } catch {} }, pid);
    await v.page.goto(BASE + '#' + ps.code);
    views.push(v);
  }
  for (const v of views) await until(v, () => S && S.you === 1 && S.status === 'peek', null, 8000, 'same seat');
  const others = Object.fromEntries(ps.map((_, i) => [i, plainHand(4, i)]));
  const sizes = async (phase, opts) => {
    for (const k of FIT_HANDS) {
      await wsSend(ps[0], { type: 'rig', hands: { 1: plainHand(k, 3) } });
      for (const v of views) {
        await until(v, (k) => S.players[1].hand.length === k, k, 4000, `${k} cards`);
        await fitCheck(v, `${phase}, ${k} cards`, opts);
        if ((n === 10 && k === 12 && phase !== 'peek') || (n === 2 && k === 4 && v.label.includes('844x390'))) await shot(v, `fit-${n}p-${k}cards-${v.label.split('@')[1]}-${phase}`);
      }
    }
  };
  await sizes('peek');
  await rig(ps[0], { hands: others, discard: ['KS'], next: plainHand(12, 20) });
  for (const p of ps) await wsSend(p, { type: 'ready' });
  await until(views[0], () => S.status === 'play' && S.turn === 1, null, 4000, 'P1 up');
  await wsSend(ps[1], { type: 'draw' });
  await until(views[0], () => S.phase === 'decide', null, 3000, 'P1 holds a card');
  await sizes('holding a card');
  // Play the round out: P1 swaps, the next player calls Cactus, everyone else draws and swaps.
  await wsSend(ps[0], { type: 'rig', hands: { 1: plainHand(4, 3) } });
  await until(views[0], () => S.players[1].hand.length === 4, null, 3000, 'back to 4');
  await wsSend(ps[1], { type: 'swap', si: 0 });
  await until(views[0], () => S.turn !== 1, null, 3000, 'turn passed');
  await wsSend(ps[(await st(views[0])).turn], { type: 'cactus' });
  await until(views[0], () => S.cactusBy !== null, null, 3000, 'Cactus called');
  for (let i = 0; i < n + 2; i++) {
    const s = await st(views[0]);
    if (s.status !== 'play') break;
    await wsSend(ps[s.turn], { type: 'draw' });
    await until(views[0], () => S.phase === 'decide' || S.status !== 'play', null, 3000, 'drawn');
    await wsSend(ps[s.turn], { type: 'swap', si: 1 });
    await until(views[0], (tn) => S.turn !== tn || S.status !== 'play', s.turn, 3000, 'swapped');
  }
  for (const v of views) await until(v, () => S.status === 'roundEnd', null, 4000, 'round end');
  await sleep(1900); // past the Cactus banner
  await sizes('round end', { piles: false, ended: true });
}, 180000);

/* ---------- nudge: real clients, real server, real socket ---------- */
// Text of the Nudge button as the player sees it, or null when there is none.
const nudgeLabel = (p) => p.page.evaluate(() => document.querySelector('#nudgeBtn span')?.textContent.trim() ?? null);
async function seesNudge(p, expected, what) {
  await p.page.waitForFunction((e) => (document.querySelector('#nudgeBtn span')?.textContent.trim() ?? null) === e, expected, { timeout: 4000, polling: 50 })
    .catch(async () => { throw new Fail(`[${p.label}] ${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(await nudgeLabel(p))}`); });
}
// Animations a script started (WAAPI), as opposed to the CSS transitions and keyframes that also run on these elements.
const scripted = (p, sel) => p.page.evaluate((sel) => [...document.querySelector(sel).getAnimations()].filter((x) => x.constructor === Animation).length, sel);
// Samples every card and every card container each frame; resolves with the largest drift from the first frame.
const BOX_SEL = '.card, .hand, .seat, .mine, .dock, .prompt, .zone, .center, .opps, .play, .stack, .pile-col, .held';
const sampleBoxes = (p, ms, sel = BOX_SEL) => p.page.evaluate(([sel, ms]) => new Promise((done) => {
  const snap = () => [...document.querySelectorAll(sel)].map((e) => { const r = e.getBoundingClientRect(); return [r.left, r.top, r.width, r.height]; });
  const first = snap(), t0 = performance.now();
  let worst = 0, n = 0;
  const tick = () => {
    const now = snap();
    if (now.length !== first.length) worst = Infinity;
    else now.forEach((b, i) => b.forEach((v, k) => { worst = Math.max(worst, Math.abs(v - first[i][k])); }));
    n++;
    if (performance.now() - t0 < ms) requestAnimationFrame(tick); else done({ worst, n, count: first.length });
  };
  requestAnimationFrame(tick);
}), [sel, ms]);
const stillBoxes = async (pending, what) => { const r = await pending; assert(r.n > 10 && r.count > 8, `${what}: sampled ${r.n} frames of ${r.count} boxes`); assert(r.worst <= 0.5, `${what}: something moved or resized by ${r.worst.toFixed(2)}px`); };
const nudgeToasts = async (p) => (await toasts(p)).filter((x) => /nudged/.test(x));
// Starts a 3-player round (P0 dealt, P1 is up), everyone ready.
async function nudgeTable(t) {
  const ps = await setup(t, 3);
  await rig(ps[0], { hands: H4, discard: ['KS'] });
  await readyAll(ps);
  return ps;
}

scenario('nudge button: offered to the right people in lobby, peek, play, a queued power and round end', async (t) => {
  const a = await t.player('P0'), b = await t.player('P1'), c = await t.player('P2');
  const code = await createTable(a, 'P0');
  await seesNudge(a, null, 'alone in the lobby');
  await joinByLink(b, code, 'P1');
  await seesNudge(b, 'Nudge P0', 'lobby: the guest is offered the host');
  await seesNudge(a, null, 'lobby: the host waits on nobody');
  await joinByLink(c, code, 'P2');
  await seesNudge(c, 'Nudge P0', 'lobby: a second guest');
  await tap(a, '[data-peek="0"]');
  await until(a, () => S.peekCount === 0, null, 4000, 'peek count set');
  await tap(a, '#startBtn');
  for (const p of [a, b, c]) await until(p, () => S.status === 'peek', null, 6000, 'deal');
  await rig(a, { hands: H4, discard: ['KS'] });
  await tap(a, '#readyBtn:not([disabled])');
  await seesNudge(a, 'Nudge 2 players', 'peek: ready player, two still memorizing');
  await seesNudge(b, null, 'peek: a not-ready player has no button');
  await seesNudge(c, null, 'peek: the other not-ready player has no button');
  await tap(b, '#readyBtn:not([disabled])');
  await seesNudge(a, 'Nudge P2', 'peek: one left');
  await seesNudge(b, 'Nudge P2', 'peek: second ready player');
  await seesNudge(c, null, 'peek: the last one has no button');
  await tap(c, '#readyBtn:not([disabled])');
  for (const p of [a, b, c]) await until(p, () => S.status === 'play', null, 6000, 'play');
  await seesNudge(a, 'Nudge P1', 'play: others nudge the player to act');
  await seesNudge(c, 'Nudge P1', 'play: the other bystander');
  await seesNudge(b, null, 'play: the player to act has no button');
  const spec = await t.player('spec');
  await spec.page.goto(BASE + '#' + code);
  await until(spec, () => S && S.you === -1 && S.status === 'play', null, 6000, 'spectator view');
  await seesNudge(spec, null, 'play: spectator');
  // A matched Jack waits for P0 while it is P1's turn: the power holder is waited on, not the turn player.
  await rig(a, { hands: { 0: ['JD', '2C', '3C', '4C'], 1: H4[1], 2: H4[2] }, discard: ['10H', 'JS'], next: ['5H', '2H', '3H'] });
  await tap(b, '[data-anchor="deck"].click');
  await until(b, () => S.phase === 'decide', null, 3000, 'P1 holding');
  await tap(a, '#matchBtn');
  await tap(a, '[data-anchor="p:0:0"].click');
  await until(a, () => S.powers.some((p) => !p.own && p.who === 0), null, 3000, 'P0 holds a pending Jack');
  await seesNudge(b, 'Nudge P0', 'power: the turn player is offered the power holder');
  await seesNudge(c, 'Nudge P0', 'power: a bystander names the power holder, not the turn player');
  await seesNudge(a, null, 'power: the holder has no button');
  await seesNudge(spec, null, 'power: spectator');
  await tap(a, '[data-anchor="p:0:1"].click');
  await tap(a, '[data-anchor="p:1:2"].click');
  await until(a, () => !S.powers.length, null, 3000, 'Jack used');
  await seesNudge(a, 'Nudge P1', 'power done: back to the turn player');
  await tap(b, '[data-anchor="p:1:0"].click');
  await until(c, () => S.turn === 2 && S.phase === 'draw', null, 3000, 'P2 is up');
  // End the round: P2 calls Cactus, P0 and P1 take their last turns.
  await cactus(c);
  await drawSwap(a, 3);
  await drawSwap(b, 3);
  for (const p of [a, b, c, spec]) await until(p, () => S.status === 'roundEnd', null, 6000, 'round end');
  const s = await st(a);
  const dealer = s.chooserIdx;
  eq(dealer, s.last.winners[0], 'the winner deals next');
  for (const [i, p] of [a, b, c].entries()) await seesNudge(p, i === dealer ? null : `Nudge P${dealer}`, `round end: P${i}`);
  await seesNudge(spec, null, 'round end: spectator');
});

scenario('a real nudge: the target is told and shakes, a bystander sees the poke, the sender gets no error', async (t) => {
  const [a, b, c] = await nudgeTable(t);
  await sleep(2500); // let the deal finish flying
  const still = [b, c].map((p) => sampleBoxes(p, 800));
  await tap(a, '#nudgeBtn');
  await waitToast(b, /^P0 nudged you$/);
  await until(b, () => [...document.querySelector('.mine .plate').getAnimations()].some((x) => x.constructor === Animation), null, 1000, 'the target name plate shakes');
  await until(c, () => [...document.querySelector('[data-who="1"] .plate').getAnimations()].some((x) => x.constructor === Animation), null, 1000, "the bystander sees P1's name plate poked");
  await sleep(600);
  await stillBoxes(still[0], 'target'); await stillBoxes(still[1], 'bystander');
  eq(await nudgeToasts(c), [], 'a bystander gets no toast');
  eq(await nudgeToasts(a), [], 'the sender gets no nudge toast');
  eq(await toasts(a), [], 'the sender gets no error');
});

scenario('nudge spam: five real clicks make a combo and one counting toast; the button stays live', async (t) => {
  const [a, b] = await nudgeTable(t);
  await a.page.evaluate(() => { window.__dis = 0; new MutationObserver((rs) => { for (const r of rs) if (r.target.id === 'nudgeBtn' && r.target.disabled) window.__dis++; }).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['disabled'] }); });
  const moving = [];
  await sleep(2500);
  const still = [b, a].map((p) => sampleBoxes(p, 800));
  for (let i = 0; i < 5; i++) {
    await tap(a, '#nudgeBtn');
    moving.push(await scripted(a, '#nudgeBtn'));
  }
  // The button also carries CSS transitions and its entrance animation; only the scripted press must not stack.
  eq(moving, [1, 1, 1, 1, 1], 'each click retargets the one press animation instead of stacking');
  eq(await a.page.evaluate(() => [document.querySelector('#nudgeBtn').disabled, window.__dis]), [false, 0], 'the button was never disabled');
  eq(await a.page.evaluate(() => { const c = document.querySelector('#nudgeBtn .combo'); return [c.textContent, c.classList.contains('on')]; }), ['×5', true], 'the sender combo reads ×5');
  await until(b, () => [...document.querySelectorAll('#toasts .toast')].some((x) => x.textContent === 'P0 nudged you ×5'), null, 4000, 'the toast to count up to ×5');
  await sleep(400);
  await stillBoxes(still[0], 'target during five nudges'); await stillBoxes(still[1], 'sender during five nudges');
  eq(await b.page.evaluate(() => [...document.querySelector('.mine .plate').getAnimations()].filter((x) => x.constructor === Animation).length <= 1), true, 'one running shake on the plate, restarted');
  eq(await nudgeToasts(b), ['P0 nudged you ×5'], 'one toast, not five');
  eq(await toasts(a), [], 'the sender sees no error');
  await until(a, () => !document.querySelector('#nudgeBtn .combo').classList.contains('on'), null, 2500, 'the combo to settle');
  await tap(a, '#nudgeBtn');
  eq(await a.page.evaluate(() => document.querySelector('#nudgeBtn .combo').classList.contains('on')), false, 'a fresh click starts a new combo');
});

scenario('nudge flood: 40 sends in under a second reach the target at most 10 times, quietly', async (t) => {
  const [a, b] = await nudgeTable(t);
  await a.page.evaluate(() => { for (let i = 0; i < 40; i++) ws.send(JSON.stringify({ type: 'nudge' })); });
  await until(b, () => [...document.querySelectorAll('#toasts .toast')].some((x) => /nudged you ×10$/.test(x.textContent)), null, 4000, 'the count to reach ×10');
  await sleep(1200);
  eq(await nudgeToasts(b), ['P0 nudged you ×10'], 'the count stops at the cap of 10');
  eq(await toasts(a), [], 'the flooding sender sees no error');
  eq((await st(a)).turn, 1, 'the game is untouched');
});

scenario('nudge with reduced motion: the toast still shows and nothing is left mid-animation', async (t) => {
  const [a, b] = await setup(t, 2, { reduced: true });
  await rig(a, { hands: H4, discard: ['KS'] });
  await readyAll([a, b]);
  for (let i = 0; i < 3; i++) await tap(a, '#nudgeBtn');
  await waitToast(b, /^P0 nudged you( ×\d)?$/);
  await until(b, () => [...document.querySelector('.mine .plate').getAnimations()].some((x) => x.constructor === Animation && x.effect.getKeyframes().every((k) => !k.transform || k.transform === 'none') && x.effect.getKeyframes().some((k) => k.backgroundColor)), null, 1500, 'a non-moving tint on the name plate');
  await until(b, () => /×3$/.test(document.querySelector('#toasts .toast')?.textContent || ''), null, 3000, 'the toast to count to ×3');
  eq(await a.page.evaluate(() => document.querySelector('#nudgeBtn .combo').textContent), '×3', 'the combo still counts');
  await sleep(1000);
  for (const p of [a, b]) eq(await p.page.evaluate(() => document.getAnimations().filter((x) => x.constructor === Animation).length), 0, `[${p.label}] no scripted animation left running`);
  eq(await b.page.evaluate(() => [...document.querySelectorAll('.dock, .mine .hand, [data-who], .plate')].filter((e) => e.style.transform).length), 0, 'nothing is left displaced');
});

/* ---------- sound ---------- */
// Nobody can hear a test, so every page records what the client asks the engine to play, from before its scripts run.
const SFX_RECORDER = () => {
  window.__sfx = [];
  let real;
  Object.defineProperty(window, 'Sfx', {
    configurable: true,
    get: () => real,
    set(v) {
      const play = v.play;
      v.play = function (name, opts) { window.__sfx.push({ name, opts: { ...(opts || {}) }, at: performance.now() }); return play.call(this, name, opts); };
      real = v;
    },
  });
};
function heard(t) {
  const player = t.player.bind(t);
  t.player = async (label, o) => { const p = await player(label, o); await p.ctx.addInitScript(SFX_RECORDER); return p; };
  return t;
}
const sfx = (p) => p.page.evaluate(() => window.__sfx.slice());
const sfxOf = async (p, name) => (await sfx(p)).filter((x) => x.name === name);
const sfxNames = async (p) => (await sfx(p)).map((x) => x.name);
const sfxClear = (ps) => Promise.all(ps.map((p) => p.page.evaluate(() => (window.__sfx.length = 0))));
const nOf = (list, name) => list.filter((x) => x === name).length;
const delays = (xs) => xs.map((x) => x.opts.delay || 0);
const rising = (xs) => xs.every((x, i) => i === 0 || x > xs[i - 1]);
const end = (xs) => Math.max(0, ...delays(xs));

scenario('sound: silent on load, a join chimes, a deal lands one sound per card on every page', async (t) => {
  heard(t);
  const a = await t.player('P0');
  const code = await createTable(a, 'P0');
  const b = await t.player('P1');
  await b.page.goto(BASE + '#' + code);
  await until(b, () => S && S.status === 'lobby', null, 8000, 'lobby shown');
  await sleep(400);
  eq(await sfxNames(b), [], 'nothing plays on page load');
  await sfxClear([a]);
  await sit(b, 'P1');
  await until(a, () => S.players.length === 2, null, 4000, 'guest seated');
  await sleep(200);
  eq(await sfxNames(a), ['join'], 'the host hears the guest sit down, once');
  await sfxClear([a, b]);
  await tap(a, '#startBtn');
  for (const p of [a, b]) await until(p, () => S && S.status === 'peek', null, 6000, 'deal');
  await sleep(300);
  for (const p of [a, b]) {
    const d = delays(await sfxOf(p, 'deal'));
    eq(d.length, 8, `[${p.label}] one deal sound per card dealt to the table`);
    assert(rising(d), `[${p.label}] deal sounds are staggered with the flights: ${d}`);
    assert(d[0] > 0.1 && d[0] < 0.4 && d[7] - d[0] > 0.25 && d[7] - d[0] < 0.4, `[${p.label}] each lands with its card (45 ms apart): ${d}`);
  }
  eq((await sfxNames(a)).filter((n) => n !== 'deal'), ['tap'], 'the dealer also hears the button, at once');
});

scenario('sound: the turn chime, a draw with its flip for the drawer only, and a swap that lands', async (t) => {
  const [a, b] = await setup(heard(t), 2);
  await rig(a, { hands: H4, discard: ['KS'], next: ['5H'] });
  await sfxClear([a, b]);
  await readyAll([a, b]);
  await sleep(500);
  eq((await st(a)).turn, 1, 'P1 starts');
  eq(nOf(await sfxNames(b), 'turn'), 1, 'the player whose turn starts hears it once');
  eq(nOf(await sfxNames(a), 'turn'), 0, 'the other player does not');
  eq(nOf(await sfxNames(a), 'tap'), 1, 'Ready taps at once');

  await sfxClear([a, b]);
  await tap(b, '[data-anchor="deck"].click');
  for (const p of [a, b]) await until(p, () => S.phase === 'decide', null, 3000, 'holding');
  await sleep(300);
  const bd = (await sfx(b)).filter((x) => x.name === 'draw' || x.name === 'flip');
  eq(bd.map((x) => x.name), ['draw', 'flip'], 'the drawer hears the card leave the deck, then turn over');
  assert(bd[1].opts.delay > bd[0].opts.delay + 0.3, `the flip waits for the card to arrive: ${delays(bd)}`);
  const ad = (await sfx(a)).filter((x) => x.name === 'draw' || x.name === 'flip');
  eq(ad.map((x) => x.name), ['draw'], 'others hear the draw but no flip (they never see the face)');
  assert(ad[0].opts.gain < 1, "another player's draw is quieter");

  await sfxClear([a, b]);
  await tap(b, '[data-anchor="p:1:0"].click');
  for (const p of [a, b]) await until(p, () => S.turn === 0, null, 3000, 'swap done');
  await sleep(300);
  const bs = await sfx(b), as = await sfx(a);
  eq(bs.map((x) => x.name), ['place', 'place'], 'the swapper hears two cards settle: in the hand, then on the pile');
  eq(as.map((x) => x.name), ['place', 'place', 'turn'], 'the next player hears the swap, then their turn');
  assert(rising(delays(bs.filter((x) => x.name === 'place'))), 'the two landings are spaced');
  assert(as.filter((x) => x.name === 'place').every((x) => x.opts.gain < 1), "another player's swap is quieter");
  const turn = as.find((x) => x.name === 'turn');
  assert(turn.opts.delay > end(as.filter((x) => x.name === 'place')) + 0.1, `the turn chime waits until the swap has landed: ${delays(as)}`);
});

scenario('sound: Jack swap for everyone, Queen peek for the peeker only, Ace for everyone', async (t) => {
  const [a, b] = await setup(heard(t), 2);
  await rig(a, { hands: { 0: ['5D', '6D', '7D', '8D'], 1: ['JC', '2C', '3C', '4C'] }, discard: ['10H'], next: ['9H'] });
  await readyAll([a, b]);
  await drawSwap(b, 0);
  await until(b, () => S.phase === 'power' && S.power === 'J', null, 3000, 'jack power');
  await sfxClear([a, b]);
  await tap(b, '[data-anchor="p:0:1"].click');
  await tap(b, '[data-anchor="p:1:3"].click');
  for (const p of [a, b]) await until(p, () => S.turn === 0 && S.phase === 'draw', null, 3000, 'jack done');
  await sleep(300);
  eq((await sfxNames(b)).filter((n) => n !== 'tap'), ['swap'], 'the Jack player hears one swap');
  eq(nOf(await sfxNames(b), 'tap'), 2, 'each pick ticks at once');
  eq(await sfxNames(a), ['swap', 'turn'], 'the other player hears the swap, then their turn');

  await rig(a, { hands: { 0: ['QC', '2D', '3D', '4D'] }, next: ['9S'] });
  await drawSwap(a, 0);
  await until(a, () => S.phase === 'power' && S.power === 'Q', null, 3000, 'queen power');
  await sfxClear([a, b]);
  await tap(a, '[data-anchor="p:1:2"].click');
  await until(a, () => !!document.querySelector('.reveal'), null, 3000, 'reveal shown');
  await until(b, () => S.turn === 1, null, 3000, 'queen done');
  await sleep(300);
  eq(nOf(await sfxNames(a), 'peek'), 1, 'the peeker hears the peek');
  eq(nOf(await sfxNames(b), 'peek'), 0, 'nobody else does: it is private');

  await rig(a, { hands: { 1: ['AC', '2C', '3C', '4C'] }, next: ['3S', '9C'] });
  await drawSwap(b, 0);
  await until(b, () => S.phase === 'power' && S.power === 'A', null, 3000, 'ace power');
  await sfxClear([a, b]);
  await tap(b, '[data-anchor="p:0:0"].click');
  for (const p of [a, b]) await until(p, () => S.players[0].hand.length === 5 && S.turn === 0, null, 3000, 'ace done');
  await waitToast(a, /draw a card/i);
  await sleep(200);
  eq((await sfxNames(b)), ['ace'], 'the Ace player hears the ace');
  eq((await sfxNames(a)), ['ace', 'turn'], 'the target hears the ace (not an error for its warning toast), then their turn');
});

scenario('sound: right and wrong matches are heard at the whole table', async (t) => {
  const ps = await setup(heard(t), 3);
  const [a] = ps;
  await rig(a, { hands: { 0: ['7D', '2C', '3C', '4C'], 1: ['6C', '7C', '8C', '9C'], 2: ['2D', '3D', '4D', '5D'] }, discard: ['10H', '7S'], next: ['9H', '6H'] });
  await readyAll(ps);
  await sfxClear(ps);
  await tap(a, '#matchBtn');
  await tap(a, '[data-anchor="p:0:0"].click');
  for (const p of ps) await until(p, () => S.discardTop === '7D', null, 3000, 'matched');
  await sleep(300);
  for (const p of ps) eq((await sfxNames(p)).filter((n) => n !== 'tap'), ['match'], `[${p.label}] a right match`);
  await sfxClear(ps);
  await tap(a, '#matchBtn');
  await tap(a, '[data-anchor="p:0:1"].click');
  for (const p of ps) await until(p, () => S.players[0].hand[0] !== null, null, 3000, 'penalty card fills the slot the match emptied');
  await sleep(300);
  for (const p of ps) {
    const s = (await sfx(p)).filter((x) => x.name !== 'tap');
    eq(s.map((x) => x.name), ['miss', 'place'], `[${p.label}] a wrong match, then its penalty card arriving`);
    assert(s[1].opts.delay > 1.4, `[${p.label}] the penalty card sounds when it lands, after the wrong card went home: ${delays(s)}`);
  }
  eq(nOf(await sfxNames(a), 'error'), 0, 'the miss is not also an error');
});

scenario('sound: nudge combo climbs the scale, the target hears it only a few times', async (t) => {
  const [a, b, c] = await nudgeTable(heard(t));
  await sfxClear([a, b, c]);
  // Mashing: five real clicks 120 ms apart, without waiting for the button's press animation to settle.
  const at = await centerOf(a, '#nudgeBtn');
  for (let i = 0; i < 5; i++) { await a.page.mouse.click(at.x, at.y); await sleep(120); }
  await until(b, () => /×5$/.test(document.querySelector('#toasts .toast')?.textContent || ''), null, 4000, 'five nudges arrive');
  await sleep(300);
  const sends = await sfxOf(a, 'nudgeSend');
  eq(sends.map((x) => x.opts.step), [0, 1, 2, 3, 4], 'five presses, five sends, each a step higher');
  eq(nOf(await sfxNames(a), 'tap'), 0, 'the nudge button plays its own sound, not a tap too');
  const got = nOf(await sfxNames(b), 'nudged');
  assert(got >= 1 && got <= 3, `the target hears 1 to 3 knocks for five fast nudges, heard ${got}`);
  eq(nOf(await sfxNames(c), 'nudged'), 0, 'a bystander hears no knock');
});

scenario('sound: Cactus on every page, then win for the winner and lose for the rest', async (t) => {
  const [a, b] = await setup(heard(t), 2);
  await rig(a, { hands: { 0: ['5S', '2S', '3S', '4S'], 1: ['KS', 'QS', 'JS', '10S'] }, discard: ['8H'], next: ['KD', '5C'] });
  await readyAll([a, b]);
  await sfxClear([a, b]);
  await cactus(b);
  await until(a, () => S.cactusBy === 1, null, 3000, 'cactus seen');
  await sleep(300);
  eq((await sfxNames(b)).filter((n) => n !== 'tap'), ['cactus'], 'the caller hears Cactus');
  const as = await sfx(a);
  eq(as.map((x) => x.name), ['cactus', 'turn'], 'the other player hears Cactus, then their turn');
  assert(as[1].opts.delay >= 0.6, `the turn chime waits for the Cactus call to finish: ${delays(as)}`);
  await sfxClear([a, b]);
  await drawSwap(a, 0);
  for (const p of [a, b]) await until(p, () => S.status === 'roundEnd', null, 4000, 'round end');
  await sleep(300);
  eq((await st(a)).last.winners, [0], 'P0 won');
  const an = await sfxNames(a), bn = await sfxNames(b);
  eq([nOf(an, 'win'), nOf(an, 'lose')], [1, 0], 'the winner hears win');
  eq([nOf(bn, 'win'), nOf(bn, 'lose')], [0, 1], 'the loser hears lose');
  assert(nOf(bn, 'place') >= 1, "the beaten caller's penalty card is heard landing");
});

scenario('sound: a drag picks up and drops at once; a refused move is an error', async (t) => {
  const [a, b] = await setup(heard(t), 2);
  await rig(a, { hands: H4, discard: ['KS'], next: ['5H'] });
  await readyAll([a, b]);
  await tap(b, '[data-anchor="deck"].click');
  await until(b, () => S.phase === 'decide', null, 3000, 'holding');
  await sleep(700);
  await sfxClear([a, b]);
  await dragStart(b, '[data-anchor="held"]');
  await dragMove(b, { dx: 10, dy: 10 }, 3);
  eq(await sfxNames(b), ['pickup'], 'the card is picked up under the finger');
  await dragMove(b, '[data-anchor="p:1:2"]');
  await dragEnd(b);
  eq(await sfxNames(b), ['pickup', 'drop'], 'and dropped the moment it is let go, before the server answers');
  for (const p of [a, b]) await until(p, () => S.turn === 0, null, 3000, 'swap done');
  await sleep(300);
  eq(await sfxNames(b), ['pickup', 'drop', 'place'], 'only the replaced card is heard landing on the pile: the dropped one already landed');
  await sfxClear([b]);
  await wsSend(b, { type: 'draw' });
  await waitToast(b, /not your turn/i);
  eq(await sfxNames(b), ['error'], 'an error toast sounds');
});

scenario('sound: a reload or a re-sent state mid-game is silent until something new happens', async (t) => {
  const [a, b] = await setup(heard(t), 2);
  await rig(a, { hands: H4, discard: ['KS'], next: ['5H'] });
  await readyAll([a, b]);
  await tap(b, '[data-anchor="deck"].click');
  await until(a, () => S.phase === 'decide', null, 3000, 'holding');
  await a.page.reload();
  await until(a, () => S && S.status === 'play' && S.phase === 'decide', null, 8000, 'back at the table');
  await sleep(500);
  eq(await sfxNames(a), [], 'nothing plays after a reload');
  await sfxClear([b]);
  await wsSend(b, { type: 'rig', hands: {} });
  await sleep(500);
  eq([await sfxNames(a), await sfxNames(b)], [[], []], 'a re-sent state plays nothing');
  await tap(b, '[data-anchor="p:1:0"].click');
  await until(a, () => S.turn === 0, null, 3000, 'swap done');
  await sleep(300);
  eq(await sfxNames(a), ['place', 'place', 'turn'], 'the next real move is heard');
});

scenario('sound: with reduced motion sounds still play, timed for the instant animations', async (t) => {
  const [a, b] = await setup(heard(t), 2, { reduced: true });
  const d = delays(await sfxOf(a, 'deal'));
  eq(d.length, 8, 'one deal sound per card');
  assert(rising(d) && d[0] === 0 && d[7] < 0.3, `a quick ripple with no flight to wait for: ${d}`);
  await rig(a, { hands: H4, discard: ['KS'], next: ['5H'] });
  await readyAll([a, b]);
  await sfxClear([b]);
  await tap(b, '[data-anchor="deck"].click');
  await until(b, () => S.phase === 'decide', null, 3000, 'holding');
  await sleep(200);
  const s = await sfx(b);
  eq(s.map((x) => x.name), ['draw', 'flip'], 'draw and flip');
  assert(s[1].opts.delay < 0.3, `the flip is not held back for a turn-over that does not run: ${delays(s)}`);
});

scenario('sound: the speaker toggle mutes the game, survives a reload and agrees with the soundboard (iPhone)', async (t) => {
  const [a, b] = await setup(heard(t), 2, { mobile: [0] });
  const btn = async (p) => p.page.evaluate(() => { const e = document.querySelector('#soundBtn'), r = e.getBoundingClientRect(); return { pressed: e.getAttribute('aria-pressed'), label: e.getAttribute('aria-label'), w: r.width, h: r.height, muted: Sfx.muted, visible: r.width > 0 && getComputedStyle(e).visibility !== 'hidden' }; });
  let s = await btn(a);
  assert(s.visible && s.w >= 44 && s.h >= 44, `the toggle is on screen and at least 44px: ${JSON.stringify(s)}`);
  eq([s.pressed, s.muted, /mute/i.test(s.label)], ['false', false, true], 'sound starts on, and the label says what the button does');
  assert(await a.page.evaluate(() => { const h = document.querySelector('.top'); return h.scrollWidth <= h.clientWidth && document.documentElement.scrollWidth <= innerWidth; }), 'the header still fits at phone width');
  await tap(a, '#soundBtn');
  s = await btn(a);
  eq([s.pressed, s.muted], ['true', true], 'muted after one tap');
  await rig(a, { hands: H4, discard: ['KS'], next: ['5H'] });
  await sfxClear([a, b]);
  await readyAll([a, b]);
  await tap(b, '[data-anchor="deck"].click');
  await until(a, () => S.phase === 'decide', null, 3000, 'holding');
  await tap(b, '[data-anchor="p:1:0"].click');
  await until(a, () => S.turn === 0, null, 3000, 'swap done');
  await sleep(300);
  eq(await sfxNames(a), [], 'while muted nothing is played: no tap, draw, place or turn');
  assert((await sfxNames(b)).includes('draw'), 'the other player, not muted, still hears the game');
  await a.page.reload();
  await until(a, () => S && S.status === 'play', null, 8000, 'back at the table');
  s = await btn(a);
  eq([s.pressed, s.muted], ['true', true], 'mute survives a reload');
  // The soundboard in another tab shares the setting both ways.
  const board = await a.ctx.newPage();
  await board.goto(BASE + 'sounds');
  eq(await board.textContent('#mute'), 'Sound off', 'the soundboard shows the game’s mute');
  await board.tap('#mute');
  await until(a, () => document.querySelector('#soundBtn').getAttribute('aria-pressed') === 'false' && !Sfx.muted, null, 3000, 'unmuting on the soundboard reaches the game');
  await tap(a, '#soundBtn');
  await board.reload();
  eq(await board.textContent('#mute'), 'Sound off', 'muting in the game reaches the soundboard');
  await board.close();
  // The entry screen has the toggle, and How to play links to the soundboard.
  await a.page.goto(BASE);
  await a.page.waitForSelector('#nameIn');
  s = await btn(a);
  eq([s.visible, s.pressed], [true, 'true'], 'the toggle is on the entry screen too');
  eq(await a.page.getAttribute('details.rules a[href="/sounds"]', 'href'), '/sounds', 'How to play links to the soundboard');
});

/* ---------- a power card played, then a second one matched onto it by the same player ---------- */
// P1 (the turn player) holds two cards of one power rank. Swapping the first out starts their own power; they
// then match the second onto the pile, which queues a second power for them. Both must be usable, back to back.
// order 'before': match while the first power is still pending. 'after': use the first power, then match.
// reuse: for Queen/Ace/drag-Jack, aim the second use at exactly the same target as the first.
const timeline = [];
async function stackedPowers(t, { power, how = 'tap', order = 'before', cactusFirst = false, reuse = false }) {
  const [a, b] = await setup(t, 2);
  const mk = (r) => [r + 'C', r + 'D'];
  const [X, Y] = mk(power);
  await rig(a, { hands: { 0: ['5D', '6D', '7D', '8D'], 1: [X, Y, '7C', '8C'] }, discard: ['10H'], next: ['5H', '9S', '4H'] });
  await readyAll([a, b]);
  if (cactusFirst) { // P1 deals first, so P1 calls Cactus and P0 gets the last turn instead
    throw new Fail('use swapped roles');
  }
  const mark = (what) => timeline.push(`${t.name}: ${what}`);
  await tap(b, '[data-anchor="deck"].click');
  await until(b, () => S.phase === 'decide', null, 3000, 'P1 holds a card');
  await tap(b, '[data-anchor="p:1:0"].click');
  await until(b, (x) => S.phase === 'power' && S.power === x, power, 3000, 'own power pending');
  const doMatch = async () => {
    await tap(b, '#matchBtn');
    await tap(b, '[data-anchor="p:1:1"].click');
    await until(b, () => S.discardTop && S.powers.some((p) => !p.own) , null, 3000, 'second power queued');
  };
  // One use of the power at the front of the line. Returns once the server has accepted it.
  const use = async (n) => {
    const before = (await st(b)).powers.length;
    const t0 = Date.now();
    const target = power === 'Q' ? (reuse || n === 1 ? 'p:0:2' : 'p:0:3') : 'p:0:0';
    if (power === 'J') {
      if (how === 'drag') await drag(b, '[data-anchor="p:0:0"].click', '[data-anchor="p:0:1"].click');
      else { await tap(b, '[data-anchor="p:0:0"].click'); await tap(b, '[data-anchor="p:0:1"].click'); }
    } else await tap(b, `[data-anchor="${target}"].click`);
    return { t0, before };
  };
  const server = async () => { const s = await st(b); return `powers=${JSON.stringify(s.powers)} turn=${s.turn} phase=${s.phase}`; };
  if (order === 'before') await doMatch();
  mark(`before first use: ${await server()}`);
  const u1 = await use(1);
  await until(b, (n) => S.powers.length < n, u1.before, 3000, 'first use accepted');
  mark(`first use accepted after ${Date.now() - u1.t0}ms: ${await server()}`);
  if (order === 'after') {
    await doMatch();
    mark(`matched after first use: ${await server()}`);
  }
  await until(b, () => S.powers.length === 1 && !S.powers[0].own && S.powers[0].who === 1, null, 3000, 'second power is the only one left');
  if (power === 'Q') await tap(b, '.reveal'); // the peeked card is shown full screen until tapped away
  const offered = await b.page.evaluate(() => ({ title: document.querySelector('.prompt')?.textContent, clickable: document.querySelectorAll('[data-anchor^="p:"].click').length, pending: !!pending }));
  mark(`second power on offer: ${JSON.stringify(offered)}`);
  assert(offered.clickable > 0, `the second ${power} is not offered: ${JSON.stringify(offered)}`);
  assert(/from your match/.test(offered.title), `prompt does not say it is from the match: ${offered.title}`);
  t.check(!offered.pending, `the page is still holding the first move in flight (pending) when the second power is on offer`);
  const u2 = await use(2);
  let ok = true;
  await until(b, () => S.powers.length === 0, null, 1500, 'second use accepted within 1.5s').catch(() => { ok = false; });
  mark(`second use ${ok ? 'accepted after ' + (Date.now() - u2.t0) + 'ms' : 'NOT accepted in 1.5s'}: ${await server()}`);
  assert(ok, `second ${power} not accepted within 1.5s of tapping (page still locked?): ${timeline.slice(-4).join(' ; ')}`);
  eq((await st(b)).turn, 0, 'then the next player draws');
}
const stackVariants = [
  ['J', 'tap', 'before'], ['J', 'drag', 'before', true], ['J', 'tap', 'after'], ['J', 'drag', 'after', true],
  ['Q', 'tap', 'before', true], ['Q', 'tap', 'before', false], ['A', 'tap', 'before', true], ['A', 'tap', 'after', true],
];
for (const [power, how, order, reuse] of stackVariants)
  scenario(`own ${power} then a matched ${power} by the same player: both usable (${how}, matched ${order}${reuse ? ', same target' : ''})`, (t) => stackedPowers(t, { power, how, order, reuse }));

scenario('Cactus last turn: a matched Jack still queued when the round ends is dropped (open rule question)', async (t) => {
  const [a, b] = await setup(t, 2);
  await rig(a, { hands: { 0: ['5D', '6D', '7D', '8D'], 1: ['JC', 'JD', '7C', '8C'] }, discard: ['10H'], next: ['5H', '9S', '4H'] });
  await readyAll([a, b]);
  await tap(b, '[data-anchor="deck"].click'); await until(b, () => S.phase === 'decide');
  await tap(b, '[data-anchor="p:1:2"].click'); // 7C out, no power
  await until(a, () => S.turn === 0 && S.phase === 'draw', null, 3000, 'P0 to play');
  await cactus(a);
  await tap(b, '[data-anchor="deck"].click'); await until(b, () => S.phase === 'decide');
  await tap(b, '[data-anchor="p:1:0"].click');
  await until(b, () => S.phase === 'power' && S.power === 'J', null, 3000, 'own Jack on the last turn');
  await tap(b, '#matchBtn'); await tap(b, '[data-anchor="p:1:1"].click');
  await until(b, () => S.powers.length === 2, null, 3000, 'second Jack queued');
  await tap(b, '[data-anchor="p:1:2"].click'); await tap(b, '[data-anchor="p:1:3"].click');
  await until(b, () => S.powers.length < 2, null, 3000, 'first swap done');
  const s = await st(b);
  timeline.push(`cactus last turn after the first swap: status=${s.status} powers=${JSON.stringify(s.powers)} turn=${s.turn}`);
  // Open rule question, pinned as today's behavior: the round ends and the queued matched Jack is dropped.
  eq([s.status, s.powers.length], ['roundEnd', 0], 'last-turn end with a matched Jack still queued')
});

/* ---------- card places never change: players remember where their cards are ---------- */
// Every slot sits in the cell its index gives, measured on screen, with the empty slots as holes in their place.
async function placesHold(p, pi, what) {
  const cs = await cells(p, pi);
  assert(cs.length >= 4, `[${p.label}] ${what}: P${pi}'s hand shows ${cs.length} cards`);
  const bad = cs.filter((c) => c.off > 0.2 || c.row !== cellOf(c.slot).row || c.col !== cellOf(c.slot).col);
  eq(where(bad), '', `[${p.label}] ${what}: P${pi}'s slots out of place (slot:row,col) in ${where(cs)}`);
  return cs;
}
// A view of P1's seat at another screen size (tabs of one player stay in sync).
async function seatView(t, ps, seat, w, h) {
  const pid = await ps[seat].page.evaluate(() => localStorage.getItem('cactus-pid'));
  const v = await t.player(`P${seat}@${w}x${h}`, { mobile: w < 900, viewport: { width: w, height: h } });
  await v.ctx.addInitScript((id) => { try { localStorage.setItem('cactus-pid', id); } catch {} }, pid);
  await v.page.goto(BASE + '#' + ps.code);
  await until(v, (s) => S && S.you === s, seat, 8000, 'same seat');
  return v;
}
const withHoles = (cards, holes) => cards.map((c, i) => (holes.includes(i) ? null : c));

scenario('card places: slots 0-3 are a 2x2, then columns of two to the right; mine and opponents\', 4 to 12 slots, three screens', async (t) => {
  const ps = await setup(t, 4, { mobile: [1], viewport: { width: 390, height: 844 } });
  const views = [ps[1], await seatView(t, ps, 1, 320, 568), ps[0]];
  await readyAll(ps);
  for (const k of [4, 5, 6, 7, 9, 12]) {
    // P2's hand has holes (a matched-away card leaves one); the last slot always holds a card, as the server trims.
    await rig(ps[0], { hands: { 1: plainHand(k), 2: withHoles(plainHand(k, 5), k > 4 ? [1, k - 2] : [1]) } });
    for (const v of views) {
      await until(v, (k) => S.players[1].hand.length === k && S.players[2].hand.length === k, k, 3000, `${k} slots`);
      await placesHold(v, 1, `${k} slots`);
      const opp = await placesHold(v, 2, `${k} slots with holes`);
      eq(opp.filter((c) => c.face === '').map((c) => c.slot), k > 4 ? [1, k - 2] : [1], `[${v.label}] the holes are outlined in their own places`);
    }
  }
}, 120000);

scenario('card places: no card moves through peek, play, matches, penalties, an Ace, a trim, the Scores sheet, rotating, resizing, round end, a join and the next deal', async (t) => {
  const ps = await setup(t, 3, { peek: 2, mobile: [1], viewport: { width: 390, height: 844 } });
  const [desk, ph] = ps;
  await desk.page.setViewportSize({ width: 1280, height: 800 });
  // P1 seen by P1 on the phone and by P0 at the desk; P2 seen by P1 as an opponent.
  const look = async () => ({ mine: await cells(ph, 1), desk: await cells(desk, 1), opp: await cells(ph, 2) });
  let last = null;
  const kept = async (what) => {
    for (const [v, pi] of [[ph, 1], [desk, 1], [ph, 2]]) await placesHold(v, pi, what);
    const now = await look();
    if (last) for (const k of Object.keys(now)) {
      const was = new Map(last[k].map((c) => [c.slot, `${c.row},${c.col}`]));
      const moved = now[k].filter((c) => was.has(c.slot) && was.get(c.slot) !== `${c.row},${c.col}`).map((c) => `slot ${c.slot}: ${was.get(c.slot)} -> ${c.row},${c.col}`);
      eq(moved, [], `${what}: cards that moved (${k})`);
    }
    last = now;
    return now;
  };
  await rig(desk, { hands: { 0: H4[0], 1: ['5H', '6H', '7H', '8H'], 2: H4[2] }, discard: ['KS'], next: ['9D', '9C', '9S', '9H'] });
  await kept('peek');
  await tap(ph, '[data-anchor="p:1:0"].click');
  await until(ph, () => S.players[1].hand[0] !== 'X', null, 3000, 'peeked');
  await kept('a peeked card');
  for (const p of ps) await wsSend(p, { type: 'ready' });
  await until(ph, () => S.status === 'play', null, 4000, 'play');
  await kept('play starts');

  await tap(ph, '#sideBtn');
  await until(ph, () => document.body.classList.contains('sheet'), null, 2000, 'sheet open');
  await kept('the Scores sheet open');
  await tap(ph, '#sheetClose');
  await kept('the Scores sheet closed');
  await ph.page.setViewportSize({ width: 844, height: 390 });
  await kept('phone turned on its side');
  await ph.page.setViewportSize({ width: 390, height: 844 });
  await kept('phone upright again');
  await desk.page.setViewportSize({ width: 1000, height: 700 });
  await kept('desktop window resized to 1000x700');

  // A match leaves a hole in place; a wrong match fills the lowest hole, then adds a column; matching that card trims it.
  await rig(desk, { hands: { 1: ['5H', 'KH', '7H', '8H'] }, next: ['2S', 'KC', '9D', '9C', '9S', '9H'] });
  await kept('rigged');
  await wsSend(ph, { type: 'match', si: 1 });
  await until(ph, () => S.players[1].hand[1] === null, null, 3000, 'matched away');
  const hole = (await kept('a card matched away')).mine[1];
  eq([hole.face, hole.row, hole.col], ['', 0, 1], 'the hole is an empty outline where the card was');
  await wsSend(ph, { type: 'match', si: 0 });
  await until(ph, () => !!S.players[1].hand[1], null, 3000, 'penalty into the hole');
  eq((await st(ph)).players[1].hand.length, 4, 'the penalty filled the hole');
  await kept('a wrong match: the penalty fills the hole');
  await wsSend(ph, { type: 'match', si: 2 });
  await until(ph, () => S.players[1].hand.length === 5, null, 3000, 'penalty at the end');
  await kept('a wrong match: the penalty starts a new column');
  await wsSend(ph, { type: 'match', si: 4 });
  await until(ph, () => S.players[1].hand.length === 4, null, 3000, 'trimmed');
  await kept('the trailing empty column trimmed away');

  // P0 plays an Ace at P1.
  for (let i = 0; i < 4 && (await st(desk)).turn !== 0; i++) {
    const s = await st(desk);
    await wsSend(ps[s.turn], { type: 'draw' });
    await until(desk, () => S.phase === 'decide', null, 3000, 'drawn');
    await wsSend(ps[s.turn], { type: 'swap', si: 3 });
    await until(desk, (tn) => S.turn !== tn, s.turn, 3000, 'swapped');
    await kept(`P${s.turn} swapped a card`);
  }
  await rig(desk, { hands: { 0: ['AH', '2C', '3C', '4C'] }, next: ['9D', '6C', '9S', '9H'] });
  await wsSend(desk, { type: 'draw' });
  await until(desk, () => S.phase === 'decide', null, 3000, 'P0 holds');
  await wsSend(desk, { type: 'swap', si: 0 });
  await until(desk, () => S.power === 'A', null, 3000, 'Ace power');
  await wsSend(desk, { type: 'ace', pi: 1 });
  await until(ph, () => S.players[1].hand.length === 5, null, 3000, 'P1 draws from the Ace');
  await kept('an Ace card received');

  await wsSend(ps[(await st(desk)).turn], { type: 'cactus' });
  await until(desk, () => S.cactusBy !== null, null, 3000, 'Cactus called');
  for (let i = 0; i < 5; i++) {
    const s = await st(desk);
    if (s.status !== 'play') break;
    await wsSend(ps[s.turn], { type: 'draw' });
    await until(desk, () => S.phase === 'decide' || S.status !== 'play', null, 3000, 'drawn');
    await wsSend(ps[s.turn], { type: 'swap', si: 2 });
    await until(desk, (tn) => S.turn !== tn || S.status !== 'play', s.turn, 3000, 'swapped');
  }
  for (const p of ps) await until(p, () => S.status === 'roundEnd', null, 4000, 'round end');
  await sleep(1900); // past the Cactus banner
  await kept('round end');
  const late = await t.player('P3');
  await joinByLink(late, ps.code, 'P3');
  await until(ph, () => S.players.length === 4, null, 4000, 'P3 seated');
  await kept('a player joins at round end');
  const dealer = ps[(await st(desk)).last.winners[0]];
  await tap(dealer, '#startBtn');
  await until(ph, () => S.status === 'peek' && S.round === 2, null, 4000, 'the next deal');
  await kept('the next round dealt');
}, 180000);

// Samples three of my cards every frame while something changes the table, then checks the motion a player sees.
// Judged in time, not frames: a busy machine drops frames, and a card legitimately covers more ground across a long gap.
// A jump is a displacement faster than the glide's own steepest moment (cubic-bezier(.45,0,.3,1) peaks at 2.43x the
// average speed) over the card's travel in 380ms; the cards must also never pass each other.
async function smooth(p, what, act) {
  await settle(p);
  await p.page.evaluate(() => {
    const me = S.you, t0 = performance.now();
    let moved = false, still = t0;
    window.__frames = [];
    window.__sampling = true;
    // The frame's own time, not the clock when this callback got to run: a late callback still reads the position of its frame.
    // On a loaded machine the change can arrive late, so sampling goes on until it has happened and settled (or 8s).
    const tick = (ts) => {
      const row = [0, 1, 2].map((i) => { const r = document.querySelector(`[data-anchor="p:${me}:${i}"]`).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, t: ts }; });
      const last = __frames[__frames.length - 1]?.[0];
      if (last && Math.hypot(row[0].x - last.x, row[0].y - last.y) + Math.abs(row[0].w - last.w) > 0.3) { moved = true; still = ts; }
      __frames.push(row);
      if (ts - t0 < 8000 && (ts - t0 < 1400 || !moved || ts - still < 400)) requestAnimationFrame(tick); else window.__sampling = false;
    };
    requestAnimationFrame(tick);
  });
  await act();
  for (let i = 0; i < 100 && await p.page.evaluate(() => window.__sampling); i++) await sleep(100);
  const f = await p.page.evaluate(() => __frames);
  assert(f.length > 8, `[${p.label}] ${what}: only ${f.length} frames sampled`);
  let worst = 0, order = 0;
  for (let k = 0; k < 3; k++) {
    const dist = (i, j) => Math.hypot(f[i][k].x - f[j][k].x, f[i][k].y - f[j][k].y);
    let reach = 0;
    for (let i = 1; i < f.length; i++) reach = Math.max(reach, dist(i, 0));
    for (let i = 1; i < f.length; i++) {
      const allowed = 2.5 * reach * (f[i][k].t - f[i - 1][k].t) / 380;
      const over = dist(i, i - 1) - allowed;
      worst = Math.max(worst, over / Math.min(f[i][k].w, f[i - 1][k].w));
    }
  }
  const a = f[0][0], z = f[f.length - 1][0];
  for (const [c0, c1, c2] of f) if (!(c0.x < c1.x && c0.y < c2.y)) order++;
  assert(Math.abs(a.w - z.w) > 3 || Math.hypot(a.x - z.x, a.y - z.y) > 10, `[${p.label}] ${what}: nothing changed size or place, so nothing was tested`);
  // Without the glide the cards jump one to two card widths in a single frame.
  assert(worst <= 0.12, `[${p.label}] ${what}: a card jumped ${Math.round(worst * 100)}% of its width faster than the glide moves (${f.length} frames)`);
  eq(order, 0, `[${p.label}] ${what}: frames where slot 0 was not left of slot 1 and above slot 2`);
}

scenario('card places: when the table rescales, my cards glide there and never jump or cross (320x568, 4 players)', async (t) => {
  const ps = await setup(t, 4, { mobile: [1], viewport: { width: 320, height: 568 } });
  const ph = ps[1];
  await readyAll(ps);
  await smooth(ph, 'eight cards arrive', () => wsSend(ps[0], { type: 'rig', hands: { 1: plainHand(12) } }));
  await placesHold(ph, 1, '12 slots');
  await smooth(ph, 'back to four cards', () => wsSend(ps[0], { type: 'rig', hands: { 1: plainHand(4) } }));
  await placesHold(ph, 1, '4 slots');
  await smooth(ph, 'a fifth card starts a column', () => wsSend(ps[0], { type: 'rig', hands: { 1: plainHand(5) } }));
  await placesHold(ph, 1, '5 slots');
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
      await Promise.race([sc.fn(t), sleep(sc.timeout).then(() => { throw new Fail(`scenario timed out (${sc.timeout / 1000}s)`); })]);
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

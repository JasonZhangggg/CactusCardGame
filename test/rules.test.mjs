// Rules-engine tests: targeted cases plus a seeded fuzz that checks invariants after every move.
// Run: node --test test/rules.test.mjs     Replay a game: FUZZ_SEED=<seed> FUZZ_GAMES=1 node --test test/rules.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { act, join, view, waitingOn, nudgeTargets, deal, endTurn, powerLine, handScore, val, newGame, setRandom } from "../src/rules.js";

const GAMES = +(process.env.FUZZ_GAMES || 2000);
const BASE_SEED = process.env.FUZZ_SEED !== undefined ? +process.env.FUZZ_SEED : 20240611;

function mulberry32(a) {
  return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

// Independent restatement of the rules, written from the README/user's description rather than from the engine.
const RANKS = ["A", "2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K"];
const valueOf = (c) => {
  if (c[0] === "*") return -1;
  const r = c.slice(0, -1), su = c.slice(-1);
  if (r === "K") return su === "H" || su === "D" ? 0 : 10;
  if (r === "A") return 1;
  if (r === "J" || r === "Q") return 10;
  return +r;
};
const deckCount = (players) => Math.max(1, Math.ceil((players * 4 + 20) / 54));
function expectedMultiset(players) {
  const m = new Map(), add = (c, k) => m.set(c, (m.get(c) || 0) + k), d = deckCount(players);
  for (const r of RANKS) for (const su of "SHDC") add(r + su, d);
  add("*R", d); add("*B", d);
  return m;
}
function multisetOf(s) {
  const m = new Map(), add = (c) => m.set(c, (m.get(c) || 0) + 1);
  s.deck.forEach(add); s.discard.forEach(add);
  s.players.forEach((p) => p.hand.forEach((c) => c && add(c)));
  if (s.drawn) add(s.drawn);
  return m;
}
const sameMultiset = (a, b) => !diffMultiset(a, b);
const diffMultiset = (a, b) => [...new Set([...a.keys(), ...b.keys()])].filter((k) => (a.get(k) || 0) !== (b.get(k) || 0)).map((k) => `${k}: have ${a.get(k) || 0}, want ${b.get(k) || 0}`).join("; ");

function seat(n) {
  const s = newGame({ code: "TEST", hostId: "p0", name: "P0" });
  for (let i = 1; i < n; i++) s.players.push({ id: "p" + i, name: "P" + i, hand: [], ready: false, peeked: [], total: 0 });
  return s;
}
const allOnline = (s) => new Set(s.players.map((p) => p.id));
// Builds a table in `play` at a chosen position. Deck top is the END of the array, like the engine.
function table(n, { hands, deck, discard = ["9S"], turn = 0, phase = "draw", drawn = null, drawnFrom = null, power = null, queue = [], cactusBy = null, turnsLeft = null } = {}) {
  setRandom(mulberry32(7));
  const s = seat(n);
  deal(s);
  s.players.forEach((p, i) => { p.hand = hands?.[i] ? [...hands[i]] : ["2S", "3S", "4S", "5S"]; p.ready = true; });
  s.deck = deck ? [...deck] : ["8D", "8C", "7D", "7C", "6D", "6C"]; s.discard = [...discard];
  Object.assign(s, { status: "play", turn, phase, drawn, drawnFrom, power, queue, cactusBy, turnsLeft });
  return s;
}
const ok = (s, pid, m, online = allOnline(s)) => { const r = act(s, pid, m, online); assert.ok(typeof r !== "string", `${JSON.stringify(m)} by ${pid} rejected: ${r}`); return r; };
const bad = (s, pid, m, online = allOnline(s)) => {
  const before = JSON.stringify({ ...s, queue: s.queue || [] });
  const r = act(s, pid, m, online);
  assert.equal(typeof r, "string", `${JSON.stringify(m)} by ${pid} should be rejected`);
  assert.equal(JSON.stringify({ ...s, queue: s.queue || [] }), before, "rejected move changed state");
  return r;
};

/* ---------------- targeted cases ---------------- */

test("scoring table: Joker -1, red K 0, A 1, 2-10 face value, J/Q/black K 10", () => {
  for (const r of RANKS) for (const su of "SHDC") {
    const c = r + su, exp = r === "K" ? (su === "H" || su === "D" ? 0 : 10) : r === "A" ? 1 : r === "J" || r === "Q" ? 10 : +r;
    assert.equal(val(c), exp, c);
  }
  assert.equal(val("*R"), -1); assert.equal(val("*B"), -1);
  assert.equal(handScore(["*R", "KH", "AS", "10D"]), -1 + 0 + 1 + 10);
  assert.equal(handScore(["JS", null, "QH", "KC", "2D"]), 10 + 10 + 10 + 2, "empty slots count 0");
});

test("round scoring adds each hand to the running total; the lowest wins and ties share", () => {
  const s = table(3, { hands: [["*R", "KH", "AS", "2D"], ["3S", "KH", null, null], ["JS", "QS", "KS", "10S"]], cactusBy: 0, turnsLeft: 1, turn: 2 });
  s.players.forEach((p) => (p.total = 5));
  endTurn(s);
  assert.equal(s.status, "roundEnd");
  assert.deepEqual(s.last.scores, [2, 3, 40]);
  assert.deepEqual(s.players.map((p) => p.total), [7, 8, 45]);
  assert.deepEqual(s.last.winners, [0]);
  assert.equal(s.chooserId, "p0");
  const t = table(2, { hands: [["2S", "3S"], ["2H", "3H"]], cactusBy: 0, turnsLeft: 1, turn: 1 });
  endTurn(t);
  assert.deepEqual(t.last.winners, [0, 1]); assert.equal(t.last.penalty, null, "tied for lowest: no penalty");
  assert.equal(t.chooserId, "p0", "first tied winner chooses");
});

test("Cactus penalty: a beaten caller draws one counted card; lowest or tied-lowest does not", () => {
  let s = table(2, { hands: [["5S", "5H", "5D", "5C"], ["2S", "2H", "2D", "2C"]], deck: ["JS", "4D", "3D"] });
  ok(s, "p0", { type: "cactus" });
  ok(s, "p1", { type: "draw" }); // 3D
  ok(s, "p1", { type: "swap", si: 0 });
  assert.equal(s.status, "roundEnd");
  assert.equal(s.last.penalty, "4D");
  assert.equal(s.players[0].hand.length, 5);
  assert.equal(s.last.scores[0], 20 + 4, "penalty card counts");
  // lowest
  s = table(2, { hands: [["2S", "2H", "2D", "2C"], ["5S", "5H", "5D", "5C"]], deck: ["JS", "4D", "3D"] });
  ok(s, "p0", { type: "cactus" }); ok(s, "p1", { type: "draw" }); ok(s, "p1", { type: "swap", si: 0 });
  assert.equal(s.last.penalty, null); assert.equal(s.players[0].hand.length, 4); assert.deepEqual(s.last.winners, [0]);
  // tied-lowest: caller 2+3+4+5 = 14; p1 ends 2+3+4+5 = 14 after swapping the 9D for the 5D
  s = table(2, { hands: [["2S", "3H", "4D", "5C"], ["2H", "3S", "4C", "9D"]], deck: ["JS", "5D"] });
  ok(s, "p0", { type: "cactus" }); ok(s, "p1", { type: "draw" }); ok(s, "p1", { type: "swap", si: 3 });
  assert.equal(s.last.penalty, null); assert.deepEqual(s.last.winners, [0, 1]);
});

test("power queue: own power first, matched powers after in match order; the turn can't advance while one waits", () => {
  const s = table(4, {
    hands: [["JS", "3S", "4S", "5S"], ["JH", "3H", "4H", "5H"], ["AD", "3D", "4D", "5D"], ["JC", "3C", "4C", "5C"]],
    discard: ["9S", "JD"], phase: "decide", drawn: "7H", drawnFrom: "deck",
  });
  ok(s, "p0", { type: "swap", si: 0 }); // JS lands on the pile: p0's own Jack
  assert.equal(s.phase, "power");
  ok(s, "p3", { type: "match", si: 0 }); // JC: queued first
  ok(s, "p1", { type: "match", si: 0 }); // JH: queued second
  assert.deepEqual(powerLine(s).map((x) => [x.who, x.power, !!x.own]), [[0, "J", true], [3, "J", false], [1, "J", false]]);
  bad(s, "p0", { type: "draw" });
  bad(s, "p3", { type: "jack", a: [0, 1], b: [2, 1] }); // not first in line
  ok(s, "p0", { type: "skip" }); // own power done: turn passes to p1
  assert.equal(s.turn, 1);
  assert.deepEqual(powerLine(s).map((x) => x.who), [3, 1]);
  bad(s, "p1", { type: "draw" });
  bad(s, "p1", { type: "skip" } && { type: "jack", a: [0, 1], b: [2, 1] });
  ok(s, "p3", { type: "jack", a: [0, 1], b: [2, 1] });
  assert.deepEqual(powerLine(s).map((x) => x.who), [1]);
  assert.equal(s.players[0].hand[1], "3D"); assert.equal(s.players[2].hand[1], "3S");
  ok(s, "p1", { type: "skip" });
  assert.equal(powerLine(s).length, 0);
  ok(s, "p1", { type: "draw" });
});

test("the drawn card can't be discarded", () => {
  const s = table(2, { phase: "decide", drawn: "8H", drawnFrom: "deck" });
  const before = JSON.stringify(s);
  assert.match(act(s, "p0", { type: "discard" }), /can't throw away/);
  assert.equal(JSON.stringify(s), before);
  assert.equal(s.drawn, "8H");
});

test("a player with no cards left puts the drawn card in an empty slot; others can't use an empty slot", () => {
  let s = table(2, { hands: [[null, null, null, null], ["2S", "3S", "4S", "5S"]], phase: "decide", drawn: "8H", drawnFrom: "deck" });
  bad(s, "p0", { type: "swap", si: 4 });
  ok(s, "p0", { type: "swap", si: 2 });
  assert.deepEqual(s.players[0].hand, [null, null, "8H", null]);
  assert.equal(s.drawn, null); assert.equal(s.turn, 1); assert.equal(s.discard.length, 1, "nothing is discarded");
  s = table(2, { hands: [["2S", null, "4S", "5S"], ["2S", "3S", "4S", "5S"]], phase: "decide", drawn: "8H", drawnFrom: "deck" });
  bad(s, "p0", { type: "swap", si: 1 });
});

test("a deal leaves the discard pile empty: only the deck can be drawn from", () => {
  for (const [n, decks] of [[2, 1], [9, 2]]) {
    const s = table(n);
    deal(s);
    assert.deepEqual(s.discard, []);
    assert.equal(s.deck.length, 54 * decks - 4 * n, `${n} players: ${decks} deck(s), 4 cards each`);
    assert.equal(view(s, "p0", allOnline(s)).discardTop, null);
    Object.assign(s, { status: "play", turn: 0, phase: "draw" }); s.players.forEach((p) => (p.ready = true));
    const before = JSON.stringify(s);
    assert.match(act(s, "p0", { type: "take" }, allOnline(s)), /not your turn to draw/);
    assert.match(act(s, "p1", { type: "match", si: 0 }, allOnline(s)), /Nothing to match/);
    assert.equal(JSON.stringify(s), before, "refusals change nothing and cost no penalty card");
    ok(s, "p0", { type: "draw" });
  }
});

test("deck exhaustion reshuffles the discard pile minus its top", () => {
  const s = table(2, { deck: [], discard: ["2D", "3D", "4D", "5D"] });
  setRandom(mulberry32(3));
  ok(s, "p0", { type: "draw" });
  assert.deepEqual(s.discard, ["5D"], "top stays");
  assert.ok(["2D", "3D", "4D"].includes(s.drawn));
  assert.deepEqual([...s.deck, s.drawn].sort(), ["2D", "3D", "4D"]);
  assert.ok(s.log.some((l) => /shuffled/.test(l)));
  const t = table(2, { deck: [], discard: ["5D"] }); // nothing to reshuffle: the round ends rather than hanging
  ok(t, "p0", { type: "draw" });
  assert.equal(t.status, "roundEnd");
});

test("only the last winner deals; the host stands in only when the winner is offline", () => {
  const s = seat(3); s.status = "roundEnd"; s.chooserId = "p2"; s.round = 1;
  const all = allOnline(s), noP2 = new Set(["p0", "p1"]);
  bad(s, "p0", { type: "start" }, all); bad(s, "p1", { type: "start" }, all);
  bad(s, "p0", { type: "setPeek", n: 1 }, all);
  bad(s, "p1", { type: "start" }, noP2); // neither host nor winner
  ok(s, "p2", { type: "setPeek", n: 1 }, all);
  assert.equal(s.peekCount, 1);
  ok(s, "p0", { type: "setPeek", n: 3 }, noP2);
  assert.equal(s.peekCount, 3);
  setRandom(mulberry32(1));
  ok(s, "p0", { type: "start" }, noP2);
  assert.equal(s.status, "peek");
  const u = seat(3); u.status = "roundEnd"; u.chooserId = "p2";
  ok(u, "p2", { type: "start" }, all);
  assert.equal(u.status, "peek");
});

test("host can skip an away player's turn, their power and their peek; nobody else can", () => {
  const away = new Set(["p0", "p2"]); // p1 is away
  let s = table(3, { turn: 1, phase: "decide", drawn: "8H", drawnFrom: "deck" });
  bad(s, "p2", { type: "skipTurn" }, away);
  ok(s, "p0", { type: "skipTurn" }, away);
  assert.equal(s.turn, 2); assert.equal(s.drawn, null); assert.equal(s.phase, "draw");
  assert.equal(s.discard.at(-1), "8H", "held card goes to the pile");
  s = table(3, { turn: 1, phase: "power", power: "J" });
  ok(s, "p0", { type: "skipTurn" }, away);
  assert.equal(s.turn, 2); assert.equal(s.phase, "draw");
  s = table(3, { turn: 2, queue: [{ who: 1, power: "Q" }] });
  bad(s, "p2", { type: "skipTurn" }, away);
  ok(s, "p0", { type: "skipTurn" }, away);
  assert.deepEqual(s.queue, []); assert.equal(s.turn, 2);
  s = seat(3); setRandom(mulberry32(5)); deal(s);
  bad(s, "p0", { type: "skipTurn" }, allOnline(s)); // everyone here is still peeking
  s.players[0].ready = true;
  bad(s, "p1", { type: "skipTurn" }, new Set(["p0"]));
  ok(s, "p0", { type: "skipTurn" }, new Set(["p0"]));
  assert.equal(s.status, "play"); assert.ok(s.players.every((p) => p.ready));
});

test("host offline on their own turn: the first online player skips it, nobody else can", () => {
  const on = new Set(["p1", "p2"]);
  const s = table(3, { turn: 0, phase: "decide", drawn: "8H", drawnFrom: "deck" });
  assert.equal(view(s, "p2", on).hostIdx, 1);
  bad(s, "p2", { type: "skipTurn" }, on);
  bad(s, "p0", { type: "skipTurn" }, on); // the stored host is away and holds nothing
  ok(s, "p1", { type: "skipTurn" }, on);
  assert.equal(s.turn, 1); assert.equal(s.discard.at(-1), "8H");
  assert.equal(s.hostId, "p0", "hostId is never rewritten by a drop");
  bad(s, "p1", { type: "skipTurn" }, on); // the acting host never skips themselves
});

test("host offline while another away player is to act: the acting host skips", () => {
  const on = new Set(["p2"]);
  const s = table(3, { turn: 1 });
  assert.equal(view(s, "p2", on).hostIdx, 2);
  bad(s, "p0", { type: "skipTurn" }, on);
  ok(s, "p2", { type: "skipTurn" }, on);
  assert.equal(s.turn, 2);
  bad(s, "p2", { type: "skipTurn" }, on);
});

test("host offline with a queued power held by an away player: the acting host skips it", () => {
  const on = new Set(["p2"]);
  const s = table(3, { turn: 2, queue: [{ who: 1, power: "Q" }] });
  bad(s, "p0", { type: "skipTurn" }, on);
  ok(s, "p2", { type: "skipTurn" }, on);
  assert.deepEqual(s.queue, []); assert.equal(s.turn, 2);
  const own = table(3, { turn: 1, phase: "power", power: "J" }); // the away turn player's own power
  ok(own, "p2", { type: "skipTurn" }, on);
  assert.equal(own.turn, 2); assert.equal(own.phase, "draw");
});

test("peek with the host away and not ready: the acting host starts without them", () => {
  const s = seat(3); setRandom(mulberry32(5)); deal(s);
  const on = new Set(["p1", "p2"]);
  assert.equal(view(s, "p1", on).hostIdx, 1);
  bad(s, "p2", { type: "skipTurn" }, on); // not the acting host
  ok(s, "p2", { type: "ready" }, on);
  ok(s, "p1", { type: "ready" }, on);
  ok(s, "p1", { type: "skipTurn" }, on);
  assert.equal(s.status, "play"); assert.ok(s.players.every((p) => p.ready));
  const t = seat(3); deal(t); t.players[2].ready = true;
  ok(t, "p1", { type: "skipTurn" }, on);
  assert.equal(t.status, "peek", "p1 is here and not ready, so the round still waits for them");
  assert.deepEqual(t.players.map((p) => p.ready), [true, false, true]);
});

test("round end with the winner and host away: the acting host deals; a returning winner takes over at once", () => {
  const s = seat(3); s.status = "roundEnd"; s.chooserId = "p2"; s.round = 1;
  const on = new Set(["p1"]);
  assert.equal(view(s, "p1", on).hostIdx, 1);
  assert.deepEqual(waitingOn(s, on), [1]);
  bad(s, "p0", { type: "start" }, on);
  ok(s, "p1", { type: "setPeek", n: 1 }, on);
  const withWinner = new Set(["p1", "p2"]);
  bad(s, "p1", { type: "start" }, withWinner);
  assert.deepEqual(waitingOn(s, withWinner), [2]);
  setRandom(mulberry32(1));
  ok(s, "p1", { type: "start" }, on);
  assert.equal(s.status, "peek");
  const l = seat(2); // lobby, host away
  assert.deepEqual(waitingOn(l, new Set(["p1"])), [1]);
  ok(l, "p1", { type: "start" }, new Set(["p1"]));
});

test("host back online: powers return to them at once", () => {
  const away = new Set(["p1", "p2"]), all = new Set(["p0", "p1", "p2"]);
  const t = table(3, { turn: 2 });
  assert.equal(view(t, "p0", away).hostIdx, 1);
  assert.equal(view(t, "p0", all).hostIdx, 0);
  assert.equal(view(t, "p0", new Set()).hostIdx, 0, "nobody online: the stored host");
  const two = new Set(["p0", "p1"]); // p2 away, p0 is back
  bad(t, "p1", { type: "skipTurn" }, two);
  ok(t, "p0", { type: "skipTurn" }, two);
  assert.equal(t.turn, 0);
});

test("view hides other hands, the deck and the held card; reveals everything at round end", () => {
  const s = table(2, { phase: "decide", drawn: "8H", drawnFrom: "deck" });
  const v1 = view(s, "p1", allOnline(s));
  assert.equal(v1.drawn, "X"); assert.deepEqual(v1.players[0].hand, ["X", "X", "X", "X"]); assert.ok(!("deck" in v1));
  assert.equal(view(s, "p0", allOnline(s)).drawn, "8H");
  s.status = "roundEnd";
  assert.deepEqual(view(s, "p1", allOnline(s)).players[0].hand, s.players[0].hand);
});

/* ---------------- untrusted input and empty tables ---------------- */

test("a Jack with a non-integer slot key is rejected, not thrown on", () => {
  const s = table(2, { turn: 0, queue: [{ who: 0, power: "J" }] });
  assert.doesNotThrow(() => act(s, "p0", { type: "jack", a: [0, "length"], b: [1, 0] }));
});

test("string player indexes cannot bypass the Cactus lock", () => {
  const s = table(3, { turn: 1, cactusBy: 0, turnsLeft: 2, queue: [{ who: 1, power: "A" }] });
  assert.equal(typeof act(s, "p1", { type: "ace", pi: "0" }), "string", "Ace on the Cactus caller (as a string index) must be rejected");
  const j = table(3, { turn: 1, cactusBy: 0, turnsLeft: 2, queue: [{ who: 1, power: "J" }] });
  assert.equal(typeof act(j, "p1", { type: "jack", a: ["0", 0], b: [2, 0] }), "string");
});

test("Ace and Queen with a non-index pi are rejected, not thrown on", () => {
  const s = table(3, { turn: 1, queue: [{ who: 1, power: "A" }] });
  assert.doesNotThrow(() => act(s, "p1", { type: "ace", pi: "length" }));
  const q = table(3, { turn: 1, queue: [{ who: 1, power: "Q" }] });
  assert.doesNotThrow(() => act(q, "p1", { type: "queen", pi: "length", si: 0 }));
});

test("a table everyone left can be joined and started again", () => {
  const s = seat(1);
  ok(s, "p0", { type: "leave" });
  assert.equal(join(s, "q1", "Q1"), undefined);
  assert.equal(join(s, "q2", "Q2"), undefined);
  assert.equal(s.hostId, "q1");
  setRandom(mulberry32(2));
  const r = act(s, "q1", { type: "start" }, new Set(["q1", "q2"]));
  assert.ok(typeof r !== "string", `a joiner should be able to deal: ${r}`);
});

test("join keeps its messages and rejoin renames", () => {
  const s = seat(2);
  assert.equal(join(s, "p0", "  "), "Enter a name first.");
  assert.equal(join(s, "p0", "Zed"), undefined);
  assert.equal(s.players[0].name, "Zed");
  s.status = "play";
  assert.equal(join(s, "new", "N"), "A round is under way. You can join when it ends.");
  assert.equal(join(s, "p1", "Y"), undefined);
  assert.equal(s.players.length, 2);
});

test("waitingOn: lobby needs 2 players and waits on the host", () => {
  const solo = seat(1);
  assert.deepEqual(waitingOn(solo, allOnline(solo)), []);
  const two = seat(2);
  assert.deepEqual(waitingOn(two, allOnline(two)), [0]);
});

test("waitingOn: peek waits on everyone not ready, in seat order", () => {
  const s = seat(4); setRandom(mulberry32(3)); deal(s);
  s.players[1].ready = true; s.players[2].ready = true;
  assert.deepEqual(waitingOn(s, allOnline(s)), [0, 3]);
});

test("waitingOn: play waits on the turn player, or on whoever holds the first power", () => {
  const s = table(3, { turn: 1 });
  assert.deepEqual(waitingOn(s, allOnline(s)), [1]);
  const own = table(3, { turn: 1, phase: "power", power: "Q" });
  assert.deepEqual(waitingOn(own, allOnline(own)), [1]);
  const matched = table(3, { turn: 1, queue: [{ who: 2, power: "J" }] });
  assert.deepEqual(waitingOn(matched, allOnline(matched)), [2]);
  const both = table(3, { turn: 1, phase: "power", power: "Q", queue: [{ who: 2, power: "J" }] });
  assert.deepEqual(waitingOn(both, allOnline(both)), [1]);
});

test("waitingOn: roundEnd waits on the winner if online, else the host", () => {
  const s = seat(3); s.status = "roundEnd"; s.chooserId = "p2";
  assert.deepEqual(waitingOn(s, allOnline(s)), [2]);
  assert.deepEqual(waitingOn(s, new Set(["p0", "p1"])), [0]);
});

test("nudgeTargets: excludes the sender, errors when nobody else is waited on or the sender isn't seated", () => {
  const peek = seat(3); setRandom(mulberry32(3)); deal(peek);
  peek.players[1].ready = true;
  assert.deepEqual(nudgeTargets(peek, "p1", allOnline(peek)), [0, 2]);
  assert.deepEqual(nudgeTargets(peek, "p0", allOnline(peek)), [2]);
  const play = table(3, { turn: 1 });
  assert.deepEqual(nudgeTargets(play, "p0", allOnline(play)), [1]);
  assert.equal(nudgeTargets(play, "p1", allOnline(play)), "Nobody to nudge right now.");
  assert.equal(nudgeTargets(play, "ghost", allOnline(play)), "You're not seated at this table.");
  const solo = seat(1);
  assert.equal(nudgeTargets(solo, "p0", allOnline(solo)), "Nobody to nudge right now.");
});

test("view().waiting matches waitingOn", () => {
  const s = table(3, { turn: 2 });
  assert.deepEqual(view(s, "p0", allOnline(s)).waiting, [2]);
  const l = seat(2);
  assert.deepEqual(view(l, "p1", allOnline(l)).waiting, [0]);
});

/* ---------------- received cards fill the lowest hole ---------------- */

const HOLE = ["2S", null, "4S", "5S"];
const wrong = (hands, deck) => table(2, { hands, deck, discard: ["9S"] });
const anchors = (s) => s.fx.moves.map((m) => m.to);

test("wrong match with a hole: the penalty lands in the hole, nothing else moves, fx names the hole", () => {
  const s = wrong([HOLE, ["3S", "3H", "3D", "3C"]], ["JS", "6D"]);
  ok(s, "p0", { type: "match", si: 2 }); // 4S on a 9S
  assert.deepEqual(s.players[0].hand, ["2S", "6D", "4S", "5S"]);
  assert.deepEqual(anchors(s), ["p:0:1"]);
});

test("wrong match with two holes: lowest first, then the next; with none, appended", () => {
  const s = wrong([[null, "3S", null, "5S"], ["3S", "3H", "3D", "3C"]], ["JS", "7D", "6D"]);
  ok(s, "p0", { type: "match", si: 1 });
  assert.deepEqual(s.players[0].hand, ["6D", "3S", null, "5S"]);
  assert.deepEqual(anchors(s), ["p:0:0"]);
  ok(s, "p0", { type: "match", si: 3 });
  assert.deepEqual(s.players[0].hand, ["6D", "3S", "7D", "5S"]);
  assert.deepEqual(anchors(s), ["p:0:2"]);
  const t = wrong([["2S", "3S", "4S", "5S"], ["3S", "3H", "3D", "3C"]], ["JS", "6D"]);
  ok(t, "p0", { type: "match", si: 0 });
  assert.deepEqual(t.players[0].hand, ["2S", "3S", "4S", "5S", "6D"]);
  assert.deepEqual(anchors(t), ["p:0:4"]);
});

test("Ace target with a hole gets the card in the hole; without one it is appended", () => {
  let s = table(2, { hands: [["2S", "3S", "4S", "5S"], HOLE], deck: ["JS", "6D"], turn: 1, queue: [{ who: 0, power: "A" }] });
  ok(s, "p0", { type: "ace", pi: 1 });
  assert.deepEqual(s.players[1].hand, ["2S", "6D", "4S", "5S"]);
  assert.deepEqual(anchors(s), ["p:1:1"]);
  s = table(2, { hands: [["2S", "3S", "4S", "5S"], ["2S", "3S", "4S", "5S"]], deck: ["JS", "6D"], turn: 1, queue: [{ who: 0, power: "A" }] });
  ok(s, "p0", { type: "ace", pi: 1 });
  assert.equal(s.players[1].hand[4], "6D");
  assert.deepEqual(anchors(s), ["p:1:4"]);
});

test("Cactus penalty with a hole lands in the hole and counts", () => {
  const s = table(2, { hands: [["5S", null, "5D", "5C"], ["2S", "2H", "2D", "2C"]], deck: ["JS", "4D", "3D"] });
  ok(s, "p0", { type: "cactus" });
  ok(s, "p1", { type: "draw" });
  ok(s, "p1", { type: "swap", si: 0 });
  assert.equal(s.status, "roundEnd");
  assert.deepEqual(s.players[0].hand, ["5S", "4D", "5D", "5C"]);
  assert.deepEqual(anchors(s), ["p:0:1"]);
  assert.equal(s.last.scores[0], 19);
});

test("matching away a 5th or 6th card trims trailing holes, never below 4 and never past a card", () => {
  const six = ["2S", "3S", "4S", "5S", "9H", "9C"];
  let s = table(2, { hands: [six, ["3S", "3H", "3D", "3C"]], discard: ["9S"] });
  ok(s, "p0", { type: "match", si: 5 });
  assert.equal(s.players[0].hand.length, 5);
  ok(s, "p0", { type: "match", si: 4 });
  assert.deepEqual(s.players[0].hand, ["2S", "3S", "4S", "5S"]);
  // the 5th goes first while the 6th stays: the hole is not trailing
  s = table(2, { hands: [six, ["3S", "3H", "3D", "3C"]], discard: ["9S"] });
  ok(s, "p0", { type: "match", si: 4 });
  assert.deepEqual(s.players[0].hand, ["2S", "3S", "4S", "5S", null, "9C"]);
  ok(s, "p0", { type: "match", si: 5 });
  assert.equal(s.players[0].hand.length, 4);
  // holes inside the first 4 slots stay, and 4 slots stay even when all are empty
  s = table(2, { hands: [["9H", null, null, "9C", "9D"], ["3S", "3H", "3D", "3C"]], discard: ["9S"] });
  ok(s, "p0", { type: "match", si: 4 });
  ok(s, "p0", { type: "match", si: 3 });
  ok(s, "p0", { type: "match", si: 0 });
  assert.deepEqual(s.players[0].hand, [null, null, null, null]);
});

/* ---------------- fuzz ---------------- */

const JUNK = [-1, 0, 1, 2, 3, 4, 5, 1.5, "1", "0", null, undefined, NaN, 99, true, false, {}, [], "length", Infinity, -0];
const KEYISH = JUNK;
const TYPES = ["draw", "take", "cactus", "swap", "discard", "skip", "jack", "queen", "ace", "match", "skipTurn", "peek", "ready", "setPeek", "start", "leave", "", 5, null, {}, "__proto__", "constructor"];
const pick = (r, a) => a[Math.floor(r() * a.length)];

function sensible(g, r, pCactus = 0.03, matchers = g.s.players) {
  const s = g.s;
  if (s.status === "peek") {
    const p = s.players.find((x) => !x.ready);
    if (!p) return null;
    const si = [0, 1, 2, 3].find((k) => !p.peeked.includes(k));
    return p.peeked.length < s.peekCount && si !== undefined ? [p.id, { type: "peek", si }] : [p.id, { type: "ready" }];
  }
  if (s.status !== "play") return null;
  const ap = powerLine(s)[0];
  const cells = s.players.flatMap((p, i) => p.hand.map((c, k) => (c ? [i, k] : null)).filter(Boolean));
  if (ap) {
    const id = s.players[ap.who].id;
    if (r() < 0.2) return [id, { type: "skip" }];
    if (ap.power === "J") {
      const open = cells.filter(([i]) => i !== s.cactusBy);
      if (open.length < 2) return [id, { type: "skip" }];
      const a = pick(r, open); let b; do b = pick(r, open); while (b === a);
      return [id, { type: "jack", a, b }];
    }
    if (ap.power === "Q") { if (!cells.length) return [id, { type: "skip" }]; const [i, k] = pick(r, cells); return [id, { type: "queen", pi: i, si: k }]; }
    const targets = s.players.map((_, i) => i).filter((i) => i !== ap.who && i !== s.cactusBy);
    return targets.length ? [id, { type: "ace", pi: pick(r, targets) }] : [id, { type: "skip" }];
  }
  const id = s.players[s.turn].id;
  if (s.phase === "draw") {
    if (r() < pCactus && s.cactusBy === null) return [id, { type: "cactus" }];
    return [id, { type: r() < 0.25 && s.discard.length ? "take" : "draw" }];
  }
  const h = s.players[s.turn].hand;
  const full = h.map((c, k) => (c ? k : -1)).filter((k) => k >= 0), empty = h.map((c, k) => (c ? -1 : k)).filter((k) => k >= 0);
  const others = s.players.filter((p, i) => i !== s.turn && matchers.includes(p)), matcher = others.length ? pick(r, others) : null, mk = matcher ? matcher.hand.findIndex(Boolean) : -1;
  if (r() < 0.15 && mk >= 0 && s.discard.length) { // someone else tries a match while the turn player holds a card
    return [matcher.id, { type: "match", si: mk }];
  }
  return [id, { type: "swap", si: full.length ? pick(r, full) : pick(r, empty) }];
}

function randomMove(g, r) {
  const s = g.s, ids = s.players.map((p) => p.id), n = s.players.length;
  const idx = () => (r() < 0.6 ? Math.floor(r() * (n + 1)) : pick(r, KEYISH));
  const slot = () => (r() < 0.6 ? Math.floor(r() * 6) : pick(r, KEYISH));
  let pid = r() < 0.75 && ids.length ? pick(r, ids) : pick(r, ["ghost", "", ids[0] + "x"]);
  if (r() < 0.5) {
    const sm = sensible(g, r, 0.05);
    if (sm) {
      if (r() < 0.8) pid = sm[0];
      const m = { ...sm[1] };
      if (r() < 0.4) {
        const keys = Object.keys(m).filter((k) => k !== "type");
        if (keys.length) { const k = pick(r, keys); if (r() < 0.3) delete m[k]; else m[k] = k === "a" || k === "b" ? [idx(), slot()] : k === "pi" ? idx() : slot(); }
      }
      return [pid, m];
    }
  }
  const m = { type: r() < 0.08 ? "join" : pick(r, TYPES) };
  if (m.type === "join") m.name = pick(r, ["Ann", "", "  ", "x".repeat(40), null, 5]);
  if (r() < 0.8) m.si = slot();
  if (r() < 0.6) m.pi = idx();
  if (r() < 0.5) { m.a = [idx(), slot()]; m.b = r() < 0.2 ? m.a : [idx(), slot()]; }
  if (r() < 0.15) m.a = pick(r, [null, 5, [], [0]]);
  if (r() < 0.2) m.n = pick(r, [-3, 0, 1, 2, 3, 4, 9, 2.5, "3", null]);
  return [pid, m];
}

const stats = { games: 0, steps: 0, accepted: 0, rejected: 0, rounds: 0 };
const KNOWN_STATUS = new Set(["lobby", "peek", "play", "roundEnd"]);
// act() normalizes a missing `queue` to [] even on a rejected move; newGame omits it until the first deal.
const norm = (s) => JSON.stringify({ ...s, queue: s.queue || [] });

function structural(g) {
  const s = g.s, n = s.players.length;
  assert.ok(KNOWN_STATUS.has(s.status), `status ${s.status}`);
  assert.ok(["draw", "decide", "power"].includes(s.phase), `phase ${s.phase}`);
  assert.equal(s.drawn !== null, s.phase === "decide", `drawn=${s.drawn} phase=${s.phase}`);
  assert.equal(s.power !== null, s.phase === "power", `power=${s.power} phase=${s.phase}`);
  if (s.status === "play") assert.ok(Number.isInteger(s.turn) && s.turn >= 0 && s.turn < n, `turn ${s.turn}`);
  if (s.status !== "play") { assert.deepEqual(s.queue || [], [], "queue only exists in play"); assert.equal(s.drawn, null); }
  for (const q of s.queue || []) { assert.ok(Number.isInteger(q.who) && q.who >= 0 && q.who < n, `queue names ${q.who}`); assert.ok(["J", "Q", "A"].includes(q.power)); }
  if (s.status === "play") assert.ok(s.cactusBy === null || (s.cactusBy >= 0 && s.cactusBy < n));
  if (n) { assert.ok(s.players.some((p) => p.id === s.hostId), "host seated"); assert.ok(s.players.some((p) => p.id === s.chooserId), "chooser seated"); }
  s.players.forEach((p) => { if (s.status === "peek") assert.ok(p.peeked.length <= s.peekCount); p.hand.forEach((c) => assert.ok(c === null || typeof c === "string")); });
  s.players.forEach((p) => assert.ok(p.hand.length <= 4 || p.hand.at(-1) !== null, `trailing empty slot in a ${p.hand.length}-slot hand`));
  assert.equal(new Set(s.players.map((p) => p.id)).size, n, "unique ids");
  const w = waitingOn(s, g.online);
  w.forEach((i) => assert.ok(Number.isInteger(i) && i >= 0 && i < n, `waiting index ${i}`));
  assert.deepEqual(w, [...w].sort((a, b) => a - b), "waiting in seat order");
  assert.equal(new Set(w).size, w.length);
  if (s.status === "play") assert.equal(w.length, 1, "play waits on exactly one player");
  assert.deepEqual(view(s, "ghost", g.online).waiting, w);
  const snap = norm(s);
  for (const p of [...s.players.map((x) => x.id), "ghost"]) {
    const t = nudgeTargets(s, p, g.online);
    if (typeof t !== "string") t.forEach((i) => assert.ok(w.includes(i) && s.players[i].id !== p));
    assert.equal(norm(s), snap, "nudge decision mutated state");
  }
}

function viewChecks(g) {
  const s = g.s, viewers = [...s.players.map((p) => p.id), "ghost"];
  for (const pid of viewers) {
    const v = view(s, pid, g.online), me = s.players.findIndex((p) => p.id === pid);
    assert.ok(!("deck" in v), "deck order leaked");
    assert.equal(v.deckCount, s.deck.length);
    assert.equal(v.you, me);
    v.players.forEach((vp, i) => {
      assert.equal(vp.hand.length, s.players[i].hand.length);
      vp.hand.forEach((c, k) => {
        const real = s.players[i].hand[k];
        if (real === null) return assert.equal(c, null);
        if (s.status === "roundEnd") return assert.equal(c, real, "round end reveals");
        const mayPeek = i === me && s.status === "peek" && !s.players[i].ready && s.players[i].peeked.includes(k);
        if (mayPeek) assert.equal(c, real); else assert.equal(c, "X", `viewer ${pid} sees ${c} for p${i}[${k}]`);
      });
    });
    if (s.drawn === null) assert.equal(v.drawn, null);
    else assert.equal(v.drawn, s.players[s.turn]?.id === pid || s.drawnFrom === "discard" ? s.drawn : "X", `held card as seen by ${pid}`);
    assert.equal(v.discardTop, s.discard.at(-1) ?? null);
  }
}

// Table talk and fx go to everyone, so they may only name a card that is public at that moment.
const SUITSYM = { S: "♠", H: "♥", D: "♦", C: "♣" };
const prettyOf = (c) => (c[0] === "*" ? "Joker" : c.slice(0, -1) + SUITSYM[c.at(-1)]);
function noLeaks(g, pid, m, res, logBefore, fxN0, discBefore, matchCard) {
  const s = g.s;
  let overlap = 0;
  for (let k = Math.min(logBefore.length, s.log.length); k > 0; k--) if (logBefore.slice(-k).every((l, i) => l === s.log[i])) { overlap = k; break; }
  const named = [];
  for (const line of s.log.slice(overlap)) for (const x of line.matchAll(/(?:10|[2-9AJQK])[♠♥♦♣]|Joker/g)) named.push(x[0]);
  const fxCard = s.fx && s.fx.n !== fxN0 && s.fx.card != null ? s.fx.card : null;
  if (fxCard !== null) named.push(prettyOf(fxCard));
  if (s.fx && s.fx.n !== fxN0) assert.ok(!("reveal" in s.fx), "fx must not carry a reveal");
  if (named.length) {
    const pub = new Set(s.discard.map(prettyOf));
    if (s.status === "roundEnd") { for (const p of s.players) for (const c of p.hand) if (c) pub.add(prettyOf(c)); }
    if (m.type === "match" && typeof matchCard === "string") pub.add(prettyOf(matchCard)); // the attempted card is shown to everyone
    if (m.type === "take") discBefore.length && pub.add(prettyOf(discBefore.at(-1)));
    for (const n of named) assert.ok(pub.has(n), `LEAK: ${n} named in ${JSON.stringify(s.log.slice(overlap))} fx=${JSON.stringify(s.fx)} after ${JSON.stringify(m)} by ${pid}`);
  }
  if (m.type === "queen" && res && res.reveal) {
    assert.ok(!JSON.stringify(s).includes('"reveal"'), "reveal leaked into state");
    for (const p of s.players) assert.ok(!JSON.stringify(view(s, p.id, g.online)).includes('"reveal"'), "reveal leaked into view");
  } else assert.ok(!res || !res.reveal, "only a Queen peek returns a reveal");
}

function applyMove(g, pid, m) {
  const s = g.s;
  const before = norm(s), beforeS = JSON.parse(before), status0 = s.status;
  const callerSnap = s.cactusBy !== null && s.status === "play" ? JSON.stringify(s.players[s.cactusBy].hand) : null;
  const logBefore = s.log, fxN0 = s.fx?.n || 0, discBefore = [...s.discard];
  const matchCard = m?.type === "match" ? s.players.find((p) => p.id === pid)?.hand?.[m.si] : null;
  const leaverHand = m?.type === "leave" ? s.players.find((p) => p.id === pid)?.hand : null;
  let res;
  try { res = m?.type === "join" ? join(s, pid, m.name) : act(s, pid, m, g.online); } catch (e) { throw new Error(`act threw on ${JSON.stringify(m)} by ${pid}: ${e.message}`); }
  stats.steps++;
  if (typeof res === "string") {
    stats.rejected++;
    assert.equal(norm(s), before, `rejected move mutated state: ${JSON.stringify(m)} by ${pid} (${res})`);
    return res;
  }
  stats.accepted++;
  noLeaks(g, pid, m, res, logBefore, fxN0, discBefore, matchCard);
  if (status0 !== "peek" && s.status === "peek") { // a deal
    stats.rounds++;
    g.base = expectedMultiset(s.players.length);
    assert.equal(s.deck.length + s.discard.length + 4 * s.players.length, 54 * deckCount(s.players.length));
    assert.ok(s.players.every((p) => p.hand.length === 4));
    assert.equal(s.discard.length, 0, "a deal leaves the discard pile empty");
  }
  if (m.type === "leave" && g.base && leaverHand) leaverHand.forEach((c) => c && g.base.set(c, g.base.get(c) - 1));
  if (g.base) assert.ok(sameMultiset(multisetOf(s), g.base), `cards not conserved after ${JSON.stringify(m)}: ${diffMultiset(multisetOf(s), g.base)}`);
  structural(g);
  if (m.type !== "leave" && m.type !== "join" && s.players.length === beforeS.players.length && !(status0 !== "peek" && s.status === "peek")) {
    const ai = s.players.findIndex((p) => p.id === pid);
    // Cells the move itself rewrites: a swap or match by the actor, or the two cells of a Jack.
    const own = new Set(m.type === "swap" || m.type === "match" ? [`${ai}:${m.si}`] : m.type === "jack" ? [`${m.a?.[0]}:${m.a?.[1]}`, `${m.b?.[0]}:${m.b?.[1]}`] : []);
    s.players.forEach((p, i) => {
      const B = beforeS.players[i].hand;
      B.forEach((c, k) => { if (c !== null && !own.has(`${i}:${k}`)) assert.equal(p.hand[k], c, `card at p${i}[${k}] moved by ${JSON.stringify(m)}`); });
      const first = B.includes(null) ? B.indexOf(null) : B.length;
      p.hand.forEach((c, k) => { if (c !== null && (k >= B.length || B[k] === null) && !own.has(`${i}:${k}`)) assert.equal(k, first, `card added at p${i}[${k}], lowest empty slot was ${first}`); });
    });
  }
  if (callerSnap !== null && s.cactusBy === beforeS.cactusBy && s.players.length === beforeS.players.length) {
    const c = s.cactusBy, now = JSON.stringify(s.players[c].hand), ownMatch = m.type === "match" && s.players[c].id === pid;
    if (s.status === "play") assert.ok(ownMatch || now === callerSnap, `caller's hand changed by ${JSON.stringify(m)} from ${pid}`);
    else {
      const hand = s.players[c].hand, pen = s.last.penalty, snap = JSON.parse(callerSnap);
      const diff = hand.map((x, k) => k).filter((k) => hand[k] !== (snap[k] ?? null));
      assert.ok(ownMatch || (pen ? diff.length === 1 && hand[diff[0]] === pen : diff.length === 0), "caller's hand changed before round end");
    }
  }
  if (status0 === "play" && s.status === "roundEnd") roundEndChecks(g, beforeS);
  viewChecks(g);
  return res;
}

function roundEndChecks(g, before) {
  const s = g.s, L = s.last, c = L.cactusBy;
  const scores = s.players.map((p) => p.hand.reduce((t, x) => t + (x ? valueOf(x) : 0), 0));
  assert.deepEqual(L.scores, scores);
  const best = Math.min(...scores);
  assert.deepEqual(L.winners, scores.map((x, i) => (x === best ? i : -1)).filter((i) => i >= 0));
  assert.deepEqual(s.players.map((p) => p.total), before.players.map((p, i) => p.total + scores[i]));
  assert.equal(s.chooserId, s.players[L.winners[0]].id);
  if (c !== null) {
    const pre = before.players[c].hand;
    const preScore = pre.reduce((t, x) => t + (x ? valueOf(x) : 0), 0);
    const beaten = s.players.some((p, i) => i !== c && scores[i] < preScore);
    if (beaten) assert.ok(L.penalty || (s.deck.length === 0 && s.discard.length <= 1), "beaten caller gets a penalty card");
    else assert.equal(L.penalty, null, "lowest or tied-lowest caller gets no penalty");
  } else assert.equal(L.penalty, null);
}

// Tries a broad set of moves on clones; used only to prove the table is never stuck.
function anyAccepted(g, onlyOnline = false) {
  const s = g.s, cand = [], who = s.players.filter((p) => !onlyOnline || g.online.has(p.id));
  const sm = sensible(g, mulberry32(1), 0);
  const before = norm(s);
  const progressed = (pid, m) => { const t = structuredClone(s), r = act(t, pid, m, g.online); return typeof r !== "string" && norm(t) !== before; };
  if (sm && who.some((p) => p.id === sm[0]) && progressed(...sm)) return true;
  who.forEach((p) => {
    for (const m of [{ type: "draw" }, { type: "take" }, { type: "cactus" }, { type: "skip" }, { type: "skipTurn" }, { type: "start" }, { type: "ready" }]) cand.push([p.id, m]);
    for (let k = 0; k < p.hand.length; k++) { cand.push([p.id, { type: "swap", si: k }], [p.id, { type: "match", si: k }], [p.id, { type: "peek", si: k }]); s.players.forEach((_, j) => cand.push([p.id, { type: "queen", pi: j, si: k }])); }
    s.players.forEach((_, j) => cand.push([p.id, { type: "ace", pi: j }]));
  });
  if (cand.some(([pid, m]) => progressed(pid, m))) return true;
  const cells = s.players.flatMap((p, i) => p.hand.map((c, k) => (c ? [i, k] : null)).filter(Boolean));
  for (const a of cells) for (const b of cells) for (const p of who) if (progressed(p.id, { type: "jack", a, b })) return true;
  return false;
}

// What the table can do with only the people present: an online player's sensible move, the acting host
// skipping an away player, or the dealer (winner if online, else acting host) starting the next round.
// The host is restated here from the rule (stored host if online, else first online seat), not read from the engine.
function onlinePolicy(g, r) {
  const s = g.s, on = (id) => g.online.has(id);
  const host = on(s.hostId) ? s.hostId : s.players.find((p) => on(p.id)).id;
  if (s.status === "lobby" || s.status === "roundEnd") return [on(s.chooserId) ? s.chooserId : host, { type: "start" }];
  if (s.status === "peek") {
    const p = s.players.find((x) => !x.ready && on(x.id));
    if (!p) return [host, { type: "skipTurn" }];
    const si = [0, 1, 2, 3].find((k) => !p.peeked.includes(k));
    return p.peeked.length < s.peekCount && si !== undefined ? [p.id, { type: "peek", si }] : [p.id, { type: "ready" }];
  }
  const sm = sensible(g, r, 0.04, s.players.filter((p) => on(p.id)));
  return on(sm[0]) ? sm : [host, { type: "skipTurn" }];
}

// A random online set with at least one seated player in it.
function reroll(g, rng) {
  const ids = g.s.players.map((p) => p.id);
  if (!ids.length) return;
  g.online = g.allOnline ? allOnline(g.s) : new Set(ids.filter(() => rng() < 0.5));
  if (!ids.some((id) => g.online.has(id))) g.online.add(pick(rng, ids));
}

// Everyone leaves (the host last or first, at random), then strangers sit down and must be able to deal.
function emptyAndRefill(g, rng) {
  const s = g.s;
  while (s.players.length) applyMove(g, pick(rng, s.players).id, { type: "leave" });
  const k = 1 + Math.floor(rng() * 3);
  for (let i = 0; i < k + 1; i++) {
    assert.equal(applyMove(g, "late" + i, { type: "join", name: "L" + i }), undefined);
    assert.equal(s.hostId, "late0", "first joiner of an empty table hosts");
    assert.equal(s.chooserId, "late0");
  }
  g.online = allOnline(s);
  assert.equal(applyMove(g, "late1", { type: "start" }), "The last round's winner deals.");
  assert.equal(applyMove(g, "late0", { type: "start" }), undefined);
  assert.equal(s.status, "peek");
}

function runGame(seed) {
  const rng = mulberry32(seed);
  setRandom(rng);
  const n = 2 + Math.floor(rng() * 9);
  const s = seat(n);
  const g = { s, base: null, allOnline: rng() < 0.3 };
  reroll(g, rng);
  const live = () => assert.ok(anyAccepted(g, true), `stuck: no online player has an accepted move (${s.status}, online ${[...g.online]}, host ${s.hostId})`);
  const rounds = 1 + (rng() < 0.4 ? 1 : 0);
  for (let round = 0; round < rounds; round++) {
    if (round > 0) {
      applyMove(g, pick(rng, s.players).id, { type: "setPeek", n: Math.floor(rng() * 6) });
      if (rng() < 0.3 && s.players.length > 2) applyMove(g, s.players[s.players.length - 1].id, { type: "leave" });
      if (s.players.length < 2) break;
    }
    applyMove(g, "ghost", { type: "start" });
    reroll(g, rng);
    live(); // lobby / roundEnd with 2+ players: someone present can deal
    const [dealer, dm] = onlinePolicy(g, rng);
    assert.equal(applyMove(g, dealer, dm), undefined);
    assert.equal(s.status, "peek", "a deal happened");
    const fuzzSteps = 40 + Math.floor(rng() * 260);
    for (let i = 0; i < fuzzSteps && s.status !== "roundEnd"; i++) {
      if (i % 4 === 0) { if (rng() < 0.3) reroll(g, rng); live(); }
      const [pid, m] = randomMove(g, rng);
      applyMove(g, pid, m);
      if (!s.players.some((p) => g.online.has(p.id))) reroll(g, rng);
    }
    // Only the people present, plus acting-host skips, must reach the next round, and every such move is accepted.
    for (let i = 0; s.status !== "roundEnd"; i++) {
      assert.ok(i < 4000, `no round end after ${i} policy steps`);
      if (i % 5 === 0) reroll(g, rng);
      const sm = onlinePolicy(g, rng);
      const res = applyMove(g, sm[0], sm[1]);
      assert.ok(typeof res !== "string", `policy move ${JSON.stringify(sm[1])} by ${sm[0]} rejected: ${res} (online ${[...g.online]}, host ${s.hostId})`);
      if (i % 3 === 0) live();
    }
    live(); // roundEnd
  }
  if (s.status === "roundEnd" && rng() < 0.5) emptyAndRefill(g, rng);
  stats.games++;
}

test(`fuzz: ${GAMES} seeded games keep every invariant`, () => {
  const t0 = Date.now();
  for (let i = 0; i < GAMES; i++) {
    const seed = BASE_SEED + i;
    try { runGame(seed); }
    catch (e) { e.message = `FUZZ FAILURE seed=${seed} (replay: FUZZ_SEED=${seed} FUZZ_GAMES=1): ${e.message}`; throw e; }
  }
  console.log(`fuzz: ${stats.games} games, ${stats.steps} moves (${stats.accepted} accepted, ${stats.rejected} rejected), ${stats.rounds} rounds, ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  setRandom(null);
});

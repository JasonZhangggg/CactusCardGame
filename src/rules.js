const SUITS = { S: "♠", H: "♥", D: "♦", C: "♣" };
const RANKS = ["A", "2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K"];
const rank = (c) => c.slice(0, -1), suit = (c) => c.slice(-1), isRed = (c) => "HD".includes(suit(c));
const JOKERS = ["*R", "*B"];
const val = (c) => { const r = rank(c); if (r === "*") return -1; if (r === "A") return 1; if (r === "K") return isRed(c) ? 0 : 10; if (r === "J" || r === "Q") return 10; return +r; };
const pretty = (c) => (rank(c) === "*" ? "Joker" : rank(c) + SUITS[suit(c)]);
let random = Math.random;
// Tests inject a seeded generator so shuffles are reproducible.
export const setRandom = (fn) => { random = fn || Math.random; };
function shuffle(a) { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }
const oneDeck = () => [...RANKS.flatMap((r) => Object.keys(SUITS).map((s) => r + s)), ...JOKERS];
// One 54-card deck per ~8 players, so there are always cards left to draw.
const fullDeck = (players) => shuffle(Array.from({ length: Math.max(1, Math.ceil((players * 4 + 20) / 54)) }, oneDeck).flat());
const handScore = (h) => h.reduce((t, c) => t + (c ? val(c) : 0), 0);
const cleanName = (n) => String(n || "").replace(/[\u0000-\u001f]/g, "").trim().slice(0, 16);

const fx = (s, moves = [], kind = "move", extra = {}) => { s.fx = { n: (s.fx?.n || 0) + 1, kind, moves, ...extra }; };
const log = (s, msg) => { s.log = [...s.log, msg].slice(-50); };
const nm = (s, i) => s.players[i]?.name || "Player";

// Gives `card` to player `pi`: the lowest empty slot, else the end. Existing cards never move. Returns the slot.
function giveCard(s, pi, card) {
  const hand = s.players[pi].hand;
  let at = hand.indexOf(null);
  if (at < 0) at = hand.length;
  hand[at] = card;
  return at;
}
// Only empty slots after the last card go, and never below the 4 dealt slots, so no card changes index.
function trimHand(hand) {
  while (hand.length > 4 && hand[hand.length - 1] === null) hand.pop();
}

function ensureDeck(s) {
  if (s.deck.length) return true;
  if (s.discard.length > 1) { const top = s.discard.pop(); s.deck = shuffle(s.discard); s.discard = [top]; log(s, "Deck ran out: the discard pile was shuffled in."); return true; }
  return false;
}
function deal(s) {
  s.deck = fullDeck(s.players.length);
  s.players.forEach((p) => { p.hand = [s.deck.pop(), s.deck.pop(), s.deck.pop(), s.deck.pop()]; p.ready = false; p.peeked = []; });
  s.discard = [s.deck.pop()];
  Object.assign(s, { status: "peek", round: s.round + 1, phase: "draw", drawn: null, drawnFrom: null, power: null, queue: [], cactusBy: null, turnsLeft: null });
  fx(s, [], "deal");
  log(s, `Round ${s.round}: dealt. Peek at ${s.peekCount} card${s.peekCount === 1 ? "" : "s"}.`);
}
function endRound(s) {
  const c = s.cactusBy;
  let penalty = null;
  // A Cactus caller beaten by someone's lower total draws one extra card, which counts.
  if (c !== null && s.players[c]) {
    const callerScore = handScore(s.players[c].hand);
    const beaten = s.players.some((p, i) => i !== c && handScore(p.hand) < callerScore);
    if (beaten && ensureDeck(s)) {
      penalty = s.deck.pop();
      const at = giveCard(s, c, penalty);
      fx(s, [{ from: "deck", to: `p:${c}:${at}` }], "cactusPenalty", { who: c, card: penalty });
      log(s, `${nm(s, c)} called Cactus but didn't have the lowest total, so they draw a ${pretty(penalty)}.`);
    }
  }
  const scores = s.players.map((p) => handScore(p.hand));
  const best = Math.min(...scores);
  const winners = s.players.map((p, i) => i).filter((i) => scores[i] === best);
  s.players.forEach((p, i) => (p.total += scores[i]));
  s.last = { scores, winners, cactusBy: c, penalty };
  s.chooserId = s.players[winners[0]].id;
  s.status = "roundEnd";
  s.queue = [];
  log(s, `Round over. ${winners.map((i) => nm(s, i)).join(" & ")} won with ${best}.`);
}
const POWERS = new Set(["J", "Q", "A"]);
const POWER_NAME = { J: "Jack", Q: "Queen", A: "Ace" };
// Jacks, Queens and Aces waiting to be used, oldest first. The turn player's swapped-out
// power (phase "power") always started before anything matched onto it, so it leads.
// Matched powers queue behind it; the turn can't move on until the queue is empty.
function powerLine(s) {
  if (s.status !== "play") return [];
  const own = s.phase === "power" ? [{ who: s.turn, power: s.power, own: true }] : [];
  return [...own, ...(s.queue || [])];
}
const activePower = (s) => powerLine(s)[0] || null;
function finishPower(s) {
  if (activePower(s)?.own) endTurn(s);
  else s.queue.shift();
}
function startPlayIfReady(s) {
  if (!s.players.every((x) => x.ready)) return;
  s.status = "play"; s.phase = "draw";
  const ci = Math.max(0, s.players.findIndex((x) => x.id === s.chooserId));
  s.turn = (ci + 1) % s.players.length;
  log(s, `Everyone's ready. ${nm(s, s.turn)} goes first.`);
}
function endTurn(s) {
  s.drawn = null; s.drawnFrom = null; s.power = null; s.phase = "draw";
  if (s.cactusBy !== null) { s.turnsLeft--; if (s.turnsLeft <= 0) return endRound(s); }
  s.turn = (s.turn + 1) % s.players.length;
}

// Message fields are untrusted: turn them into indexes that are integers in range for this state,
// or reject. Cases below read only the parsed values, never m.si / m.pi / m.a / m.b / m.n.
const idx = (x, len) => (Number.isInteger(x) && x >= 0 && x < len ? x + 0 : null);
function parse(s, i, m) {
  const slot = (pi, x) => (pi === null ? null : idx(x, s.players[pi].hand.length));
  switch (m.type) {
    case "peek": case "swap": case "match": {
      const si = slot(i, m.si);
      return si === null ? { bad: { peek: "You can't peek at that card.", swap: "You can't swap that.", match: "Nothing to match right now." }[m.type] } : { si };
    }
    case "queen": {
      const pi = idx(m.pi, s.players.length), si = slot(pi, m.si);
      return si === null ? { bad: "No Queen to use." } : { pi, si };
    }
    case "ace": {
      const pi = idx(m.pi, s.players.length);
      return pi === null ? { bad: "Pick another player." } : { pi };
    }
    case "jack": {
      const cell = (c) => { const pi = Array.isArray(c) ? idx(c[0], s.players.length) : null, si = slot(pi, c?.[1]); return si === null ? null : { pi, si }; };
      const a = cell(m.a), b = cell(m.b);
      return a && b ? { a, b } : { bad: "You can't swap those cards." };
    }
    case "setPeek":
      return typeof m.n === "number" && Number.isFinite(m.n) ? { n: Math.max(0, Math.min(4, Math.trunc(m.n))) } : { bad: "Choose 0 to 4 cards." };
  }
  return {};
}

// The one place that decides who holds host powers. hostId is never rewritten when someone drops
// (connections flap); the powers fall to the first online seated player and return when the host does.
export function actingHost(s, online) {
  const seatedOnline = (id) => online.has(id) && s.players.some((p) => p.id === id);
  if (seatedOnline(s.hostId)) return s.hostId;
  return s.players.find((p) => online.has(p.id))?.id ?? s.hostId;
}

// Applies one move. Returns an error string, or {reveal} for a private peek, or nothing.
function act(s, pid, m, online = new Set()) {
  const i = s.players.findIndex((p) => p.id === pid);
  const p = s.players[i];
  if (!p) return "You're not seated at this table.";
  // The last round's winner picks the peek count and deals. The host stands in only if the winner is gone.
  const chooserHere = s.players.some((x) => x.id === s.chooserId) && online.has(s.chooserId);
  const isHost = actingHost(s, online) === pid, canDeal = s.chooserId === pid || (isHost && !chooserHere);
  const myTurn = s.status === "play" && s.turn === i;
  const ap = activePower(s), myPower = ap && ap.who === i ? ap.power : null;
  s.queue = s.queue || [];
  const q = parse(s, i, m);
  if (q.bad) return q.bad;
  const TURN_MOVES = ["draw", "take", "cactus", "swap"];
  if (s.queue.length && TURN_MOVES.includes(m.type)) return `Wait for ${nm(s, s.queue[0].who)} to use their ${POWER_NAME[s.queue[0].power]}.`;
  const hand = p.hand;
  const { si } = q;

  switch (m.type) {
    case "leave":
      if (!(s.status === "lobby" || s.status === "roundEnd")) return "You can only leave between rounds.";
      if (s.last) s.last.scores.splice(i, 1), (s.last.winners = s.last.winners.filter((w) => w !== i).map((w) => (w > i ? w - 1 : w)));
      s.players.splice(i, 1); log(s, `${p.name} left.`);
      if (s.players.length && s.hostId === pid) s.hostId = s.players[0].id;
      if (s.players.length && s.chooserId === pid) s.chooserId = s.hostId;
      return;
    case "setPeek":
      if (!canDeal || !(s.status === "lobby" || s.status === "roundEnd")) return "Only the round's winner can choose that.";
      s.peekCount = q.n; return;
    case "start":
      if (!(s.status === "lobby" || s.status === "roundEnd")) return "A round is already running.";
      if (!canDeal) return "The last round's winner deals.";
      if (s.players.length < 2) return "You need at least 2 players.";
      deal(s); return;
    case "peek":
      if (s.status !== "peek" || p.ready) return "Peeking is over.";
      if (!hand[si] || p.peeked.includes(si) || p.peeked.length >= s.peekCount) return "You can't peek at that card.";
      p.peeked.push(si); return;
    case "ready":
      if (s.status !== "peek" || p.ready) return;
      p.ready = true;
      startPlayIfReady(s);
      return;
    case "draw":
      if (!myTurn || s.phase !== "draw") return "It's not your turn to draw.";
      if (!ensureDeck(s)) { log(s, "No cards left to draw. Round ends."); endRound(s); return; }
      s.drawn = s.deck.pop(); s.drawnFrom = "deck"; s.phase = "decide"; fx(s, [{ from: "deck", to: "held" }]); log(s, `${p.name} drew from the deck.`); return;
    case "take":
      if (!myTurn || s.phase !== "draw" || !s.discard.length) return "It's not your turn to draw.";
      s.drawn = s.discard.pop(); s.drawnFrom = "discard"; s.phase = "decide"; fx(s, [{ from: "discard", to: "held" }]); log(s, `${p.name} took the ${pretty(s.drawn)} from the discard.`); return;
    case "cactus":
      if (!myTurn || s.phase !== "draw" || s.cactusBy !== null) return "You can only call Cactus at the start of your turn.";
      s.cactusBy = i; s.turnsLeft = s.players.length; fx(s, [], "cactus", { who: i }); log(s, `${p.name} called Cactus! Everyone else gets one last turn.`);
      endTurn(s); return;
    case "swap": {
      if (!myTurn || s.phase !== "decide") return "You can't swap that.";
      if (!hand[si]) {
        // Only a player who matched away every card may place a card in an empty slot; otherwise they'd be stuck.
        if (hand.some(Boolean)) return "Swap with one of your cards.";
        hand[si] = s.drawn; s.drawn = null;
        fx(s, [{ from: "held", to: `p:${i}:${si}` }]);
        log(s, `${p.name} had no cards left, so the drawn card goes into their hand.`);
        endTurn(s); return;
      }
      const old = hand[si]; hand[si] = s.drawn; s.discard.push(old);
      fx(s, [{ from: "held", to: `p:${i}:${si}` }, { from: `p:${i}:${si}`, to: "discard" }]);
      s.drawn = null;
      // Whatever lands on the discard pile is "played": a Jack, Queen or Ace uses its power.
      const r = rank(old);
      if (POWERS.has(r)) { s.phase = "power"; s.power = r; log(s, `${p.name} swapped card ${si + 1} and played the ${pretty(old)}.`); return; }
      log(s, `${p.name} swapped card ${si + 1} and discarded the ${pretty(old)}.`);
      endTurn(s); return;
    }
    case "discard":
      return "You can't throw away the card you just drew. Swap it into your hand.";
    case "skip":
      if (!myPower) return;
      log(s, `${p.name} skipped the power.`); finishPower(s); return;
    case "jack": {
      if (myPower !== "J") return "No Jack to use.";
      const { a, b } = q;
      const A = s.players[a.pi].hand, B = s.players[b.pi].hand;
      if (!A[a.si] || !B[b.si] || a.pi === s.cactusBy || b.pi === s.cactusBy || (a.pi === b.pi && a.si === b.si)) return "You can't swap those cards.";
      [A[a.si], B[b.si]] = [B[b.si], A[a.si]];
      fx(s, [{ from: `p:${a.pi}:${a.si}`, to: `p:${b.pi}:${b.si}` }, { from: `p:${b.pi}:${b.si}`, to: `p:${a.pi}:${a.si}` }]);
      log(s, `${p.name} swapped ${nm(s, a.pi)}'s card ${a.si + 1} with ${nm(s, b.pi)}'s card ${b.si + 1}.`);
      finishPower(s); return;
    }
    case "ace": {
      const { pi } = q, t = s.players[pi];
      if (myPower !== "A") return "No Ace to use.";
      if (pi === i) return "Pick another player.";
      if (pi === s.cactusBy) return "The Cactus caller's hand is locked.";
      if (!ensureDeck(s)) { log(s, "No cards left to give."); finishPower(s); return; }
      const at = giveCard(s, pi, s.deck.pop());
      fx(s, [{ from: "deck", to: `p:${pi}:${at}` }], "ace", { who: pi, by: i });
      log(s, `${p.name} played an Ace: ${t.name} draws a card.`);
      finishPower(s); return;
    }
    case "queen": {
      const { pi } = q, t = s.players[pi];
      if (myPower !== "Q" || !t.hand[si]) return "No Queen to use.";
      const card = t.hand[si];
      log(s, `${p.name} peeked at ${pi === i ? "their own" : t.name + "'s"} card ${si + 1}.`);
      fx(s, [], "peek", { pi, si, by: i });
      finishPower(s);
      return { reveal: { pi, si, card } };
    }
    case "match": {
      if (s.status !== "play" || !s.discard.length || !hand[si]) return "Nothing to match right now.";
      if (myTurn && s.phase === "decide") return "Swap the card you are holding first.";
      const c = hand[si], top = s.discard[s.discard.length - 1];
      if (rank(c) === rank(top)) { hand[si] = null; trimHand(hand); s.discard.push(c); fx(s, [], "match", { who: i, ok: true, si, card: c }); log(s, `${p.name} matched a ${pretty(c)} onto the pile!`);
        if (POWERS.has(rank(c))) {
          const ahead = powerLine(s).length;
          s.queue.push({ who: i, power: rank(c) });
          log(s, ahead ? `${p.name} will use the ${pretty(c)} after the ${ahead === 1 ? "current power" : ahead + " powers ahead"}.` : `${p.name} gets to use the ${pretty(c)}.`);
        } }
      else if (!ensureDeck(s)) log(s, `${p.name} missed a match with a ${pretty(c)}.`);
      else { const at = giveCard(s, i, s.deck.pop()); fx(s, [{ from: "deck", to: `p:${i}:${at}` }], "match", { who: i, ok: false, si, card: c }); log(s, `${p.name} tried a ${pretty(c)} on a ${pretty(top)}: wrong, so they take a penalty card.`); }
      return;
    }
    case "skipTurn":
      if (isHost && s.status === "peek") {
        const away = s.players.filter((x) => !x.ready && !online.has(x.id));
        if (!away.length) return "Everyone here is still peeking.";
        away.forEach((x) => (x.ready = true));
        log(s, `The host started without ${away.map((x) => x.name).join(", ")}.`);
        startPlayIfReady(s); return;
      }
      if (isHost && s.queue.length && !activePower(s).own && !online.has(s.players[s.queue[0].who]?.id)) { log(s, `The host skipped ${nm(s, s.queue[0].who)}'s power.`); s.queue.shift(); return; }
      if (!isHost || s.status !== "play" || myTurn) return "Only the host can skip someone's turn.";
      if (s.drawn) { s.discard.push(s.drawn); fx(s, [{ from: "held", to: "discard" }]); }
      log(s, `The host skipped ${nm(s, s.turn)}'s turn.`); endTurn(s); return;
  }
  return "Unknown move.";
}

const hostIdx = (s, online) => { const h = actingHost(s, online); return s.players.findIndex((p) => p.id === h); };

// Who the table is waiting on, as seat indexes in seat order. Pure: depends only on state and who is online.
export function waitingOn(s, online) {
  const n = s.players.length;
  if (s.status === "play") return [activePower(s)?.who ?? s.turn];
  if (s.status === "peek") return s.players.map((p, i) => (p.ready ? -1 : i)).filter((i) => i >= 0);
  if (s.status === "lobby" || s.status === "roundEnd") {
    if (n < 2) return [];
    const chooser = s.players.findIndex((p) => p.id === s.chooserId && online.has(p.id));
    return [chooser >= 0 ? chooser : hostIdx(s, online)];
  }
  return [];
}

// Who a nudge from `pid` would poke: the people waited on, minus the sender. Returns an index array or an error string.
export function nudgeTargets(s, pid, online) {
  const me = s.players.findIndex((p) => p.id === pid);
  if (me < 0) return "You're not seated at this table.";
  const to = waitingOn(s, online).filter((i) => i !== me);
  return to.length ? to : "Nobody to nudge right now.";
}

function view(s, pid, online) {
  const me = s.players.findIndex((p) => p.id === pid);
  const reveal = s.status === "roundEnd";
  const holderSees = s.drawn && (s.players[s.turn]?.id === pid || s.drawnFrom === "discard");
  return {
    code: s.code, you: me, status: s.status, round: s.round, peekCount: s.peekCount,
    hostIdx: hostIdx(s, online), chooserIdx: s.players.findIndex((p) => p.id === s.chooserId),
    turn: s.turn, phase: s.phase, power: s.power, powers: powerLine(s).map(({ who, power, own }) => ({ who, power, own: !!own })), cactusBy: s.cactusBy, drawnFrom: s.drawnFrom,
    drawn: s.drawn ? (holderSees ? s.drawn : "X") : null,
    deckCount: s.deck.length, discardTop: s.discard[s.discard.length - 1] || null,
    players: s.players.map((p, i) => ({
      name: p.name, total: p.total, ready: p.ready, online: online.has(p.id),
      hand: p.hand.map((c, si) => (c === null ? null : reveal || (i === me && s.status === "peek" && !p.ready && p.peeked.includes(si)) ? c : "X")),
    })),
    last: s.last, log: s.log, fx: s.fx || null,
    waiting: waitingOn(s, online),
  };
}

export function newGame({ code, hostId, name }) {
  return { code, hostId, chooserId: hostId, status: "lobby", round: 0, peekCount: 2,
    players: [{ id: hostId, name, hand: [], ready: false, peeked: [], total: 0 }], deck: [], discard: [], turn: 0, phase: "draw",
    drawn: null, drawnFrom: null, power: null, cactusBy: null, turnsLeft: null, last: null, log: [`${name} opened the table.`] };
}

// Seats a player (or renames one already seated). Returns an error string, or nothing.
// Keeps the invariant that, while anyone is seated, hostId and chooserId name a seated player.
export function join(s, pid, rawName) {
  const name = cleanName(rawName);
  if (!name) return "Enter a name first.";
  const p = s.players.find((x) => x.id === pid);
  if (p) p.name = name;
  else if (!(s.status === "lobby" || s.status === "roundEnd")) return "A round is under way. You can join when it ends.";
  else { s.players.push({ id: pid, name, hand: [], ready: false, peeked: [], total: 0 }); log(s, `${name} sat down.`); }
  const seated = (id) => s.players.some((x) => x.id === id);
  if (!seated(s.hostId)) s.hostId = s.players[0].id;
  if (!seated(s.chooserId)) s.chooserId = s.hostId;
}

export { SUITS, RANKS, rank, suit, val, pretty, fullDeck, handScore, cleanName, log, ensureDeck, deal, endRound, endTurn, powerLine, act, view };

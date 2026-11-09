import { DurableObject } from "cloudflare:workers";
import INDEX_HTML from "../public/index.html";
import CLIENT_JS from "../public/client.js.txt";

// One Durable Object per table code. It holds the whole game and sends each
// player a personal view, so nobody's browser ever receives other hidden cards.

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const m = url.pathname.match(/^\/ws\/([A-Z0-9]{4,8})$/);
    if (m) {
      if (req.headers.get("Upgrade") !== "websocket") return new Response("Expected a WebSocket", { status: 426 });
      return env.GAMES.get(env.GAMES.idFromName(m[1])).fetch(req);
    }
    if (url.pathname === "/client.js") return new Response(CLIENT_JS, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache" } });
    if (url.pathname === "/" || url.pathname === "/index.html") return new Response(INDEX_HTML, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" } });
    return new Response("Not found", { status: 404 });
  },
};

const SUITS = { S: "♠", H: "♥", D: "♦", C: "♣" };
const RANKS = ["A", "2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K"];
const rank = (c) => c.slice(0, -1), suit = (c) => c.slice(-1), isRed = (c) => "HD".includes(suit(c));
const JOKERS = ["*R", "*B"];
const val = (c) => { const r = rank(c); if (r === "*") return -1; if (r === "A") return 1; if (r === "K") return isRed(c) ? 0 : 10; if (r === "J" || r === "Q") return 10; return +r; };
const pretty = (c) => (rank(c) === "*" ? "Joker" : rank(c) + SUITS[suit(c)]);
function shuffle(a) { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }
const oneDeck = () => [...RANKS.flatMap((r) => Object.keys(SUITS).map((s) => r + s)), ...JOKERS];
// One 54-card deck per ~8 players, so there are always cards left to draw.
const fullDeck = (players) => shuffle(Array.from({ length: Math.max(1, Math.ceil((players * 4 + 20) / 54)) }, oneDeck).flat());
const handScore = (h) => h.reduce((t, c) => t + (c ? val(c) : 0), 0);
const cleanName = (n) => String(n || "").replace(/[\u0000-\u001f]/g, "").trim().slice(0, 16);

const fx = (s, moves = [], kind = "move", extra = {}) => { s.fx = { n: (s.fx?.n || 0) + 1, kind, moves, ...extra }; };
const log = (s, msg) => { s.log = [...s.log, msg].slice(-50); };
const nm = (s, i) => s.players[i]?.name || "Player";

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
      const hand = s.players[c].hand;
      penalty = s.deck.pop();
      hand.push(penalty);
      fx(s, [{ from: "deck", to: `p:${c}:${hand.length - 1}` }], "cactusPenalty", { who: c, card: penalty });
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

// Applies one move. Returns an error string, or {reveal} for a private peek, or nothing.
function act(s, pid, m, online = new Set()) {
  const i = s.players.findIndex((p) => p.id === pid);
  const p = s.players[i];
  if (!p) return "You're not seated at this table.";
  // The last round's winner picks the peek count and deals. The host stands in only if the winner is gone.
  const chooserHere = s.players.some((x) => x.id === s.chooserId) && online.has(s.chooserId);
  const isHost = s.hostId === pid, canDeal = s.chooserId === pid || (isHost && !chooserHere);
  const myTurn = s.status === "play" && s.turn === i;
  const ap = activePower(s), myPower = ap && ap.who === i ? ap.power : null;
  s.queue = s.queue || [];
  const TURN_MOVES = ["draw", "take", "cactus", "swap"];
  if (s.queue.length && TURN_MOVES.includes(m.type)) return `Wait for ${nm(s, s.queue[0].who)} to use their ${POWER_NAME[s.queue[0].power]}.`;
  const hand = p.hand;
  const si = Number.isInteger(m.si) ? m.si : -1;

  switch (m.type) {
    case "leave":
      if (!(s.status === "lobby" || s.status === "roundEnd")) return "You can only leave between rounds.";
      if (s.last) s.last.scores.splice(i, 1), (s.last.winners = s.last.winners.filter((w) => w !== i).map((w) => (w > i ? w - 1 : w)));
      s.players.splice(i, 1); log(s, `${p.name} left.`);
      if (s.players.length && isHost) s.hostId = s.players[0].id;
      if (s.players.length && s.chooserId === pid) s.chooserId = s.hostId;
      return;
    case "setPeek":
      if (!canDeal || !(s.status === "lobby" || s.status === "roundEnd")) return "Only the round's winner can choose that.";
      s.peekCount = Math.max(0, Math.min(4, m.n | 0)); return;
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
      if (!myTurn || s.phase !== "decide" || si < 0 || si >= hand.length) return "You can't swap that.";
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
      const [a, b] = [m.a, m.b];
      const A = s.players[a?.[0]]?.hand, B = s.players[b?.[0]]?.hand;
      if (!A || !B || !A[a[1]] || !B[b[1]] || a[0] === s.cactusBy || b[0] === s.cactusBy || (a[0] === b[0] && a[1] === b[1])) return "You can't swap those cards.";
      [A[a[1]], B[b[1]]] = [B[b[1]], A[a[1]]];
      fx(s, [{ from: `p:${a[0]}:${a[1]}`, to: `p:${b[0]}:${b[1]}` }, { from: `p:${b[0]}:${b[1]}`, to: `p:${a[0]}:${a[1]}` }]);
      log(s, `${p.name} swapped ${nm(s, a[0])}'s card ${a[1] + 1} with ${nm(s, b[0])}'s card ${b[1] + 1}.`);
      finishPower(s); return;
    }
    case "ace": {
      const t = s.players[m.pi];
      if (myPower !== "A") return "No Ace to use.";
      if (!t || m.pi === i) return "Pick another player.";
      if (m.pi === s.cactusBy) return "The Cactus caller's hand is locked.";
      if (!ensureDeck(s)) { log(s, "No cards left to give."); finishPower(s); return; }
      t.hand.push(s.deck.pop());
      fx(s, [{ from: "deck", to: `p:${m.pi}:${t.hand.length - 1}` }], "ace", { who: m.pi, by: i });
      log(s, `${p.name} played an Ace: ${t.name} draws a card.`);
      finishPower(s); return;
    }
    case "queen": {
      const t = s.players[m.pi];
      if (myPower !== "Q" || !t || !t.hand[si]) return "No Queen to use.";
      const card = t.hand[si];
      log(s, `${p.name} peeked at ${m.pi === i ? "their own" : t.name + "'s"} card ${si + 1}.`);
      fx(s, [], "peek", { pi: m.pi, si, by: i });
      finishPower(s);
      return { reveal: { pi: m.pi, si, card } };
    }
    case "match": {
      if (s.status !== "play" || !s.discard.length || !hand[si]) return "Nothing to match right now.";
      if (myTurn && s.phase === "decide") return "Swap the card you are holding first.";
      const c = hand[si], top = s.discard[s.discard.length - 1];
      if (rank(c) === rank(top)) { hand[si] = null; s.discard.push(c); fx(s, [], "match", { who: i, ok: true, si, card: c }); log(s, `${p.name} matched a ${pretty(c)} onto the pile!`);
        if (POWERS.has(rank(c))) {
          const ahead = powerLine(s).length;
          s.queue.push({ who: i, power: rank(c) });
          log(s, ahead ? `${p.name} will use the ${pretty(c)} after the ${ahead === 1 ? "current power" : ahead + " powers ahead"}.` : `${p.name} gets to use the ${pretty(c)}.`);
        } }
      else if (!ensureDeck(s)) log(s, `${p.name} missed a match with a ${pretty(c)}.`);
      else { hand.push(s.deck.pop()); fx(s, [{ from: "deck", to: `p:${i}:${hand.length - 1}` }], "match", { who: i, ok: false, si, card: c }); log(s, `${p.name} tried a ${pretty(c)} on a ${pretty(top)}: wrong, so they take a penalty card.`); }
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

function view(s, pid, online) {
  const me = s.players.findIndex((p) => p.id === pid);
  const reveal = s.status === "roundEnd";
  const holderSees = s.drawn && (s.players[s.turn]?.id === pid || s.drawnFrom === "discard");
  return {
    code: s.code, you: me, status: s.status, round: s.round, peekCount: s.peekCount,
    hostIdx: s.players.findIndex((p) => p.id === s.hostId), chooserIdx: s.players.findIndex((p) => p.id === s.chooserId),
    turn: s.turn, phase: s.phase, power: s.power, powers: powerLine(s).map(({ who, power, own }) => ({ who, power, own: !!own })), cactusBy: s.cactusBy, drawnFrom: s.drawnFrom,
    drawn: s.drawn ? (holderSees ? s.drawn : "X") : null,
    deckCount: s.deck.length, discardTop: s.discard[s.discard.length - 1] || null,
    players: s.players.map((p, i) => ({
      name: p.name, total: p.total, ready: p.ready, online: online.has(p.id),
      hand: p.hand.map((c, si) => (c === null ? null : reveal || (i === me && s.status === "peek" && !p.ready && p.peeked.includes(si)) ? c : "X")),
    })),
    last: s.last, log: s.log, fx: s.fx || null,
  };
}

export class Game extends DurableObject {
  async load() {
    if (this.s === undefined) this.s = (await this.ctx.storage.get("s")) ?? null;
    return this.s;
  }

  async fetch(req) {
    const code = new URL(req.url).pathname.split("/").pop();
    await this.ctx.storage.put("code", code);
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  send(ws, obj) { try { ws.send(JSON.stringify(obj)); } catch {} }

  broadcast(closing) {
    const socks = this.ctx.getWebSockets().filter((w) => w !== closing);
    const online = new Set(socks.map((w) => w.deserializeAttachment()?.pid).filter(Boolean));
    for (const w of socks) this.send(w, { type: "state", state: view(this.s, w.deserializeAttachment()?.pid, online) });
  }

  async webSocketMessage(ws, raw) {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== "object") return;
    const s = await this.load();

    if (m.type === "hello") {
      const pid = typeof m.pid === "string" && /^[a-z0-9]{12,40}$/.test(m.pid) ? m.pid : null;
      if (!pid) return this.send(ws, { type: "error", msg: "Bad player id. Reload the page." });
      ws.serializeAttachment({ pid });
      if (!s) {
        if (!m.create) return this.send(ws, { type: "missing" });
        const name = cleanName(m.name) || "Host";
        this.s = { code: await this.ctx.storage.get("code"), hostId: pid, chooserId: pid, status: "lobby", round: 0, peekCount: 2,
          players: [{ id: pid, name, hand: [], ready: false, peeked: [], total: 0 }], deck: [], discard: [], turn: 0, phase: "draw",
          drawn: null, drawnFrom: null, power: null, cactusBy: null, turnsLeft: null, last: null, log: [`${name} opened the table.`] };
        await this.ctx.storage.put("s", this.s);
      }
      return this.broadcast();
    }

    if (!s) return this.send(ws, { type: "missing" });
    const pid = ws.deserializeAttachment()?.pid;
    if (!pid) return;

    // Test-only: `wrangler dev --var TEST_HOOKS:1` lets the e2e suite stack the deck and hands. Never set in production.
    if (m.type === "rig") {
      if (this.env.TEST_HOOKS !== "1") return;
      if (Array.isArray(m.next)) s.deck = [...s.deck.filter((c) => !m.next.includes(c)), ...[...m.next].reverse()];
      if (m.hands) for (const [idx, cards] of Object.entries(m.hands)) if (s.players[idx]) s.players[idx].hand = cards;
      if (Array.isArray(m.discard)) s.discard = m.discard;
      await this.ctx.storage.put("s", s);
      return this.broadcast();
    }
    if (m.type === "join") {
      const name = cleanName(m.name);
      if (!name) return this.send(ws, { type: "error", msg: "Enter a name first." });
      const p = s.players.find((x) => x.id === pid);
      if (p) p.name = name;
      else if (!(s.status === "lobby" || s.status === "roundEnd")) return this.send(ws, { type: "error", msg: "A round is under way. You can join when it ends." });
      else { s.players.push({ id: pid, name, hand: [], ready: false, peeked: [], total: 0 }); log(s, `${name} sat down.`); }
    } else {
      const online = new Set(this.ctx.getWebSockets().map((w) => w.deserializeAttachment()?.pid).filter(Boolean));
      const r = act(s, pid, m, online);
      if (s.status === "play" && !s.deck.length) ensureDeck(s);
      if (typeof r === "string") return this.send(ws, { type: "error", msg: r });
      if (r?.reveal) this.send(ws, { type: "reveal", ...r.reveal });
    }
    await this.ctx.storage.put("s", s);
    this.broadcast();
  }

  async webSocketClose(ws) { await this.load(); if (this.s) this.broadcast(ws); }
  async webSocketError(ws) { await this.load(); if (this.s) this.broadcast(ws); }
}

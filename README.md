# Cactus

A multiplayer Cactus card game for any number of players. Start a table, send the invite link, and play in the browser. No accounts.

Live at https://cactus-cards.jasonxyz.workers.dev

## How it works

- `src/rules.js` holds the pure game rules. `src/index.js` is a Cloudflare Worker. Each table is a Durable Object that holds the game and runs every rule. Each player gets a personal view over a WebSocket, so nobody's browser receives cards they shouldn't see.
- `public/index.html` and `public/client.js.txt` are the page. The Worker bundles them as text and serves them at `/` and `/client.js`.

## Develop

```bash
npm install
npx wrangler dev
```

## Test

The rules engine (`src/rules.js`) has a fast Node suite: targeted cases plus a seeded fuzz of 2,000 games that checks card conservation, rejected-move purity, view privacy and liveness after every move. No server needed:

```bash
npm run test:rules
```

A failing fuzz prints its seed; replay it with `FUZZ_SEED=<seed> FUZZ_GAMES=1 npm run test:rules`. `FUZZ_ALL=1` also sends crafted-type moves (the skipped known-bug tests).

The end-to-end suite plays real games in Chromium with Playwright. It needs the test hook, which lets tests stack the deck:

```bash
npx wrangler dev --port 8790 --var TEST_HOOKS:1
```

```bash
node test/e2e.cjs
```

Run a subset with `--only=jack,queen`. Never set `TEST_HOOKS` in production.

The browser client is one classic script, so a second `function` with the same name silently replaces the first. This check fails on any duplicate top-level declaration (it parses the client as a module, where that is a syntax error):

```bash
npm run lint:client
```

The sound engine (`public/sound.js.txt`, soundboard at `/sounds`) renders every sound offline in Chromium and checks level, length, clicks and clipping, plus unlock, mute persistence and voice cleanup. It runs against any dev server: `npx wrangler dev --port 8800` then `npm run test:sound` (or `node test/sound.test.cjs <url>`).

## Deploy

```bash
npx wrangler deploy
```

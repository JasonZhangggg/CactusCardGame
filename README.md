# Cactus

A multiplayer Cactus card game for any number of players. Start a table, send the invite link, and play in the browser. No accounts.

Live at https://cactus-cards.jasonxyz.workers.dev

## How it works

- `src/index.js` is a Cloudflare Worker. Each table is a Durable Object that holds the game and runs every rule. Each player gets a personal view over a WebSocket, so nobody's browser receives cards they shouldn't see.
- `public/index.html` and `public/client.js.txt` are the page. The Worker bundles them as text and serves them at `/` and `/client.js`.

## Develop

```bash
npm install
npx wrangler dev
```

## Test

The end-to-end suite plays real games in Chromium with Playwright. It needs the test hook, which lets tests stack the deck:

```bash
npx wrangler dev --port 8790 --var TEST_HOOKS:1
```

```bash
node test/e2e.cjs
```

Run a subset with `--only=jack,queen`. Never set `TEST_HOOKS` in production.

## Deploy

```bash
npx wrangler deploy
```

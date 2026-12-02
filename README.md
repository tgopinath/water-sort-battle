# Water Sort Battle

Two players get the same water-sort puzzle. Each solves their own copy. The server checks every move, and the first player to sort every bottle wins.

Live: https://water-sort-battle.vercel.app · admin: `/admin`

```bash
npm install
npm start            # http://localhost:8787 — embedded Postgres (PGlite) in data/pglite, no setup
npm test             # puzzle engine + real multi-client tests against the API
```

To run locally against the real Neon database instead: `vercel env pull .env.local`, then `node --env-file=.env.local server/index.js`.

## How it runs on Vercel
Vercel functions are stateless and can't hold WebSockets, so the real-time layer works like this:

- **One function** (`api/index.js` → `server/api.js`) serves every `/api/*` route.
- **Live state** (rooms, queue, matches, tournaments, presence, timers) is one JSON row in Neon Postgres. Each real-time request locks it with `pg_advisory_xact_lock`, so actions are processed one at a time in arrival order. The first valid finisher wins, deterministically.
- **Clients poll** `POST /api/rt` with their queued actions and receive new events in the same round trip: about every 350 ms during live play, every 2.5 s when idle. Moves still appear instantly on your own board; the server confirms them or corrects your board.
- **Bots, countdowns, the reconnect grace period, room expiry, series and tournament timers** all advance on each request (`tick()`); nothing runs in the background.
- **Presence:** a player who stops polling for 9 s counts as disconnected, and the 30 s reconnect grace period starts.

| Area | Where |
|---|---|
| Puzzle engine (rules, seeded generator, solver, replay check) | `shared/engine.js`, shared by server, browser and bots |
| Real-time hub | `server/hub.js` |
| REST + polling API | `server/api.js` |
| Postgres layer + migrations (Neon or PGlite) | `server/db.js` |
| Players, stats, Elo | `server/players.js` |
| Client app (PWA, mobile-first) | `public/js/app.js`, `public/js/net.js` |
| Bottles and pouring (canvas) | `public/js/board.js` |
| Sound (synthesized Web Audio) | `public/js/sound.js`; recorded files go in `public/sounds/` |
| Admin dashboard | `public/admin.html` |

### Environment
`DATABASE_URL` (added by the Neon integration), `ADMIN_TOKEN` (admin dashboard), `GOOGLE_CLIENT_ID` (optional, turns on Google sign-in), `SOUND_FILES` (optional comma list of recorded sounds present in `public/sounds/`).

## Known gaps
- **Scale:** one global lock serialises all real-time actions. That's fine for hundreds of concurrent players, not for thousands. Sharding by match, or moving to a WebSocket host, would be the next step.
- **Background tabs:** browsers slow polling in background tabs, so a player who leaves the tab for long may be marked disconnected.
- **Native apps:** the game is an installable PWA (Android, iOS, desktop). There is no React Native build, and the code is plain JS, not TypeScript.
- **Apple sign-in:** not set up.
- **Sound files and Lottie:** no third-party audio or Lottie files were downloaded; sounds are synthesized.
- **Mystery bottles:** hidden layers are only hidden on screen, because the client receives the full board.
- **Tilt angle:** set by real liquid volume, so it can exceed 55° as a bottle empties.

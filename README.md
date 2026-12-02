# Water Sort Battle

Two players get the same water-sort puzzle. Each solves their own copy. The server checks every move, and the first player to sort every bottle wins.

```bash
npm install
npm start            # http://localhost:8787   ·   admin: http://localhost:8787/admin
npm test             # puzzle engine + real two-client multiplayer tests
```

Node 22.5+ (uses the built-in `node:sqlite`). The only dependency is `ws`.

## What's in it

| Area | Where | Notes |
|---|---|---|
| Puzzle engine | `shared/engine.js` | Pouring rules, seeded generator, solver, replay check. The same file runs on the server, in the browser and in the bots |
| Authoritative server | `server/hub.js` | Rooms, matchmaking, matches, bots, Best of Three, 4-player tournaments, reconnect grace period, anti-cheat flags |
| REST API + static files | `server/index.js` | Guest and Google sign-in, profiles, friends, block/report, leaderboards, solo sessions, admin API |
| Database | `server/db.js` → `data/wsb.sqlite` | Versioned migrations, indexes, constraints |
| Rating | `server/players.js` | Elo scaled by difficulty, disconnect penalty, no rating for farming the same pair (>5 games a day) |
| Client | `public/js/app.js` | Mobile-first PWA: app bar, bottom tabs, Android back handling, works offline for Practice |
| Bottles and pouring | `public/js/board.js` | Canvas. Liquid level is volume-correct when a bottle tilts; stream, waves, bubbles, splashes, corks on finished bottles |
| Sound | `public/js/sound.js` | Synthesized Web Audio, tied to each moment of the pour. Optional recorded files go in `public/sounds/` (see README there) |
| Admin | `public/admin.html` | KPIs, live matches, queue, rooms, reports, suspicious activity, ban/unban, settings |

### How a match stays fair
- The server picks the seed and generates the puzzle; both players get exactly the same `initial` board.
- Clients send moves (`from`, `to`, `seq`), never results. The server applies each move to its own copy of the board, ignores repeated `seq` numbers, rejects illegal moves and sends back its board.
- The server detects completion. Events are handled one at a time in arrival order, so the first valid finisher wins and `finish()` can only run once.
- The opponent sees only progress (completed bottles, %, moves), never the board.
- Daily, Practice and Endless submit the full move list, and the server replays it before accepting a time.

### Modes
Classic Battle, Speed Battle, Limited Moves, Best of Three (in rooms and against bots), Quick Match (rating-based, difficulty preference, 90 s timeout, never replaced with a bot), Tournament (4 players, knockout), Daily Challenge, Endless, Practice, and labeled AI bots (Beginner to Expert). Bots only make legal moves.

### Configuration
`PORT`, `DB_FILE`, `ADMIN_TOKEN` (otherwise one is generated into `data/admin-token.txt`), `GOOGLE_CLIENT_ID` (turns on Google sign-in and linking a guest account to Google).

## Known gaps (honest list)
- **Storage and scale:** SQLite plus in-memory state on one process. Running several servers needs Postgres + Redis behind the same interfaces (`db.js`, `hub.js` maps).
- **Native apps:** the game is an installable PWA for Android, iOS and desktop browsers. There is no React Native build, and the code is plain JS modules, not TypeScript.
- **Apple sign-in:** not set up (it needs an Apple developer account).
- **Sound files and Lottie:** no third-party audio or Lottie files were downloaded. Sounds are synthesized; drop licensed files into `public/sounds/` to replace them.
- **Mystery bottles:** used on Legendary and Impossible. Hidden layers are only hidden on screen, because the client receives the full board.
- **Tilt angle:** set by real liquid volume, so it can go past the spec's 35–55° range as a bottle empties.

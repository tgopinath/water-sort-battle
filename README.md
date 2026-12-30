# Colour Pour Challenge

(Repo and address keep the first name, `water-sort-battle`.) Play 120 Journey levels alone, or race: two players get the same water-sort puzzle. Each solves their own copy. The server checks every move, and the first player to sort every bottle wins.

Live: https://water-sort-battle.vercel.app · admin: `/admin`

```bash
npm install
npm start            # http://localhost:8787 — Firestore if firebase-service-account.json exists, else in-memory
npm test             # puzzle engine, journey levels + real multi-client tests (in-memory store)
npm run levels       # rebuild shared/levels.js, the 120 Journey levels
npm run rules:deploy # merge this game's block into the shared project's live Firestore rules
```

## How it runs
Hosting and the referee run on **Vercel**; all data and live updates run on **Firebase**, using the shared `gopinath-apps` project (Firestore in asia-south1). Every collection is prefixed `wsb_`, so the game never touches your other apps.

- **One Vercel function** (`api/index.js` → `server/api.js`, region `bom1`, next to Firestore) checks every action with `firebase-admin`.
- **Actions** (`POST /api/act`) run inside a Firestore transaction. A move locks only its own match document (`wsb_matches/{id}`). Rooms, the queue and tournaments share one lobby document (`wsb_live/lobby`), so matches never block each other.
- **Live updates:** the server writes events to `wsb_inbox/{uid}/ev/*`, and each browser listens with `onSnapshot`, so opponent progress, results and invites are pushed instantly. Players sign in to Firebase Auth with a custom token for their game account. The only client-readable rule is "read your own inbox"; every other read and write goes through the API.
- **Heartbeat** (`POST /api/beat`, every 1 s in play and 4 s idle) records presence and advances anything time-based: countdowns, bot moves, the 30 s reconnect grace period, time limits, room expiry, matchmaking, and series and tournament timers.
- **Fallback:** without Firebase credentials (tests, offline dev) the same code uses an in-memory store, and clients poll `GET /api/events`.

| Area | Where |
|---|---|
| Puzzle engine (rules, seeded generator, solver, replay check) | `shared/engine.js`, shared by server, browser and bots |
| Real-time hub (rooms, matchmaking, matches, bots, series, tournaments) | `server/hub.js` |
| REST + action/heartbeat API | `server/api.js` |
| Store: Firestore or in-memory, buffered transactions | `server/store.js` |
| Players, stats, Elo | `server/players.js` |
| Firestore rules block + safe merge script | `firestore.rules`, `scripts/deploy-rules.mjs` |
| Client (PWA, mobile-first): app, network, board, sound | `public/js/` |
| Admin dashboard | `public/admin.html` |

### Environment (Vercel)
`FIREBASE_SERVICE_ACCOUNT` (base64 service-account JSON, secret), `ADMIN_TOKEN`, optional `GOOGLE_CLIENT_ID` (defaults to the shared Firebase project's web client) and `SOUND_FILES`. Locally the key lives in `firebase-service-account.json`, which is git-ignored.

## Journey
120 fixed levels in 6 worlds (`shared/levels.js`). Each has a "par" from a wide beam search; stars compare your moves with it, and using a hint caps a level at two. Levels play offline. Finishes queue on the device and go to `POST /api/journey`, which replays the moves before saving the stars. Inside games.baniantreee.com the stars and trophies also go to the player's Baniantree account.

Hints and the dead-end check use the same engine (`hintFor`, `isStuck`). Restarting an online match keeps the clock and the move count.

Art in `public/img` was made with ChatGPT.

## Known gaps
- **Scale:** lobby actions (rooms, queue) share one Firestore document, which handles roughly one write a second comfortably. Matches are already sharded. A busy launch would need the lobby split by room.
- **Background tabs:** browsers slow the heartbeat in background tabs, so a player who leaves the tab for long may be marked disconnected.
- **Native apps:** the game is an installable PWA (Android, iOS, desktop). There is no React Native build, and the code is plain JS, not TypeScript.
- **Apple sign-in:** not set up.
- **Sound files and Lottie:** no third-party audio or Lottie files were downloaded; sounds are synthesized.
- **Mystery bottles:** hidden layers are only hidden on screen, because the client receives the full board.
- **Tilt angle:** set by real liquid volume, so it can exceed 55° as a bottle empties.

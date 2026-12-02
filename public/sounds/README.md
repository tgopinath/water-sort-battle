# Optional sound files

The game ships with **synthesized** Web Audio sounds, so it never depends on a third-party site
during play. To use recorded sounds instead, drop files here with these exact names (MP3):

| File | Used for |
|---|---|
| `pour.mp3` | looping liquid stream (seamless loop recommended) |
| `splash.mp3` | liquid entering the destination bottle |
| `drops.mp3` | final drops when a pour ends |
| `tap.mp3`, `select.mp3` | glass taps (bottle returns / selected) |
| `creak.mp3` | bottle starts tilting |
| `complete.mp3` | bottle completed chime |
| `error.mp3` | invalid move |
| `tick.mp3`, `go.mp3` | countdown |
| `victory.mp3`, `defeat.mp3` | match result |

Any file present is preloaded at start and replaces the synthesized version; missing files fall back.
Keep a `LICENSES.md` next to them recording each file's source URL and licence (for Pixabay sounds:
the Pixabay Content License; for Mixkit: the Mixkit Sound Effects Free License).

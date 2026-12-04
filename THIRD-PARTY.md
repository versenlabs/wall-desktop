# Third-party code and data

The Wall is GPL-3.0-or-later (see `LICENSE`). It ships these parts made by others,
under their own licenses:

| Path | What | License |
|---|---|---|
| `lib/vision_bundle.mjs`, `lib/wasm/*` | MediaPipe Tasks Vision (Google), the face tracking behind the stare | Apache-2.0, `licenses/Apache-2.0.txt` |
| `lib/face_landmarker.task` | MediaPipe Face Landmarker model (Google) | Apache-2.0, `licenses/Apache-2.0.txt` |

Apache-2.0 code may be combined with GPL-3.0 code. These files are unmodified copies
of Google's releases (https://github.com/google-ai-edge/mediapipe).

Electron and electron-builder are build tools fetched by `npm install` and keep
their own licenses (MIT).

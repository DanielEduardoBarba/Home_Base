# Forma 3D viewer (optional, third-party)

Home → Settings → **Forma 3D viewer**. Renders `.glb` / `.obj` / `.stl` project models to PNG with
[wrong-nebula/forma](https://github.com/wrong-nebula/forma) (GPL-3.0, headless Rust engine).

- `config/forma.json` pins the repo URL and a full commit SHA. `enabled` is **false** by default; the
  Settings switch is stored in `.runtime/forma/state.json` (the shipped file is never edited at runtime).
- Nothing is cloned or built at startup, build or deploy. **Install** only runs from the Install button
  (`POST /api/forma/install` must echo the pinned SHA): fetch that one commit → verify `HEAD == pinned`
  → `cargo build --release --locked` → fallback `npm install --prefix .runtime/forma/npm forma-3d@<pinned version> --ignore-scripts`.
  Argv arrays only (no shell), a minimal environment, timeouts; as the seat user when homebased is root.
- Chat hand-off: an inline-code model path in a chat message (`` `models/part.glb` ``) shows **View in Forma**
  when Forma is installed. The server copies the file (≤ 50 MB, inside the project, symlinks resolved) to a
  scratch folder and renders it with a fixed script (`m = load("model.glb")`).
- Endpoints (auth required): `GET /api/forma/status`, `POST /api/forma/enabled`, `POST /api/forma/install`,
  `POST /api/forma/preview`, `GET /api/forma/preview/:id.png`.

Review of the pinned commit (2026-12-03): no `build.rs`, no npm lifecycle scripts, no `curl | sh`; default
workspace members depend only on serde, serde_json, thiserror, smallvec (crates.io, locked); the only child
process is the optional Blender bridge; no network calls in `forma-cli` / `forma-mcp` / `forma-core`
(`forma-server` is an opt-in crate and is not built). To change the pin, review the new commit first.

# AI Video Editor (Rust) - project conventions

- Never use em dashes anywhere: copy, UI strings, errors, docs, comments or commits.
- Decisions, measurements and the feature checklist live in `docs/DISCOVERY.md`.
- The original Electron app is in `legacy/`. It is deprecated: only fixes go
  there, and it has its own `legacy/CLAUDE.md`. A checkout of it in daily use is
  at `../ai-video-editor`: never run its tests or write to it.
- `crates/ave-core` is pure logic: no files, network, GPU or clock.
- Preview and export must draw from the same `FramePlan`. Never add a second
  implementation of timing, zoom, effects or layering.
- `crates/ave-graphics/src/script/reference.md` is given to AI models. Change it
  together with the script functions it describes.
- `crates/ave-tools/src/instructions.md` and the descriptions of the tools are what
  the AI in the chat knows about the app, `guest.md` is what agents over MCP are told,
  and `arrange.md` is for the AI that sets up workflows. Change them together with the features.
- API keys go in the keychain only: never in the library, logs or errors. Tests
  and builds with the `driver` feature keep them in memory.

## Commands

- Test: `cargo test --workspace`
- Lint: `cargo clippy --workspace --all-targets`
- Regenerate reference values: see `tools/generate-fixtures.ts`
- Regenerate reference pictures: `tools/generate-picture-fixtures.sh`
- Regenerate reference effects: `bun tools/generate-effect-fixtures.ts` (needs Chrome)
- Regenerate reference graphics: `bun tools/generate-graphic-fixtures.ts` (needs Chrome)
- Run the app: `cargo run --release -p ave-app` (`-- --library <folder>` to use
  another library, `--silent` for no sound)
- Make the app for the Mac: `packaging/package-mac.sh` (see `docs/RELEASING.md`)
- Control the app from a script: build with `--features driver`, see the
  `driver` module of gpui-kit. Always use a scratch library and `--silent`.
- Try ComfyUI without one: `cargo run -p ave-connect --features pretend --example pretend-comfy -- 8199 clip.mp4`
- Test what talks to MCP programs: `cargo test -p ave-connect --features pretend`
- Export a project: `cargo run --release -p ave-export` (lists the options)

Building needs the latest stable Rust, FFmpeg 8 and pkg-config (`brew install ffmpeg pkg-config`).
The packaged app has its own FFmpeg without GPL parts: never depend on x264 or x265.

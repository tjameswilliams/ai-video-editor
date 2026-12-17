<p align="center">
  <img src="docs/ai-video-editor-header.png" alt="AI Video Editor" width="100%">
</p>

<p align="center">
  <strong>The source-available, AI-native video editor. Describe what you want, and the AI edits your timeline, generates media and makes graphics.</strong>
</p>

<p align="center">
  <a href="https://getaivideoeditor.com"><img src="https://img.shields.io/badge/get%20the%20app-getaivideoeditor.com-8b5cf6" alt="Get the app"></a>
  <img src="https://img.shields.io/badge/Rust-native-dea584?logo=rust" alt="Rust">
  <img src="https://img.shields.io/badge/macOS-Apple%20Silicon-black?logo=apple" alt="macOS on Apple Silicon">
  <img src="https://img.shields.io/badge/MCP-compatible-blue" alt="MCP Compatible">
  <img src="https://img.shields.io/badge/license-PolyForm%20Noncommercial-blue" alt="PolyForm Noncommercial License">
</p>

---

**AI Video Editor** is a non-linear editor built around an AI assistant that does the work: it cuts,
trims, adds captions and graphics, generates pictures and video, and exports. It is a native Mac app
written in Rust. One engine draws every frame on the GPU, for both the preview and the export, so the
two always agree.

> [!NOTE]
> The original Electron app is in [`legacy/`](legacy/). It is deprecated and only gets fixes. This
> app starts with a new library and does not open its projects, so keep the legacy app for those.

## Two ways to get it

- **[Buy the Mac app](https://getaivideoeditor.com)**: signed and notarized for Apple Silicon, with
  FFmpeg included. One payment, with the license for commercial use.
- **Build it from source, free**, under the [PolyForm Noncommercial license](LICENSE.md), for
  personal and noncommercial work.

## Building

Needs macOS on Apple Silicon, the latest stable Rust, FFmpeg 8 and pkg-config:

```bash
brew install ffmpeg pkg-config
cargo run --release -p ave-app
```

`-- --library <folder>` opens another library, `--silent` plays no sound.

```bash
cargo test --workspace                  # tests
cargo clippy --workspace --all-targets  # lint
cargo run --release -p ave-export       # export a project from the command line
packaging/package-mac.sh                # the app and its disk image, see docs/RELEASING.md
```

## What is where

```
crates/
  ave-core       timeline model, timing, zoom, effects, frame planning, editing (pure logic)
  ave-store      projects, undo history, media library, chats, in SQLite
  ave-media      decoding, encoding, audio, waveforms and thumbnails with FFmpeg
  ave-graphics   built-in graphics and those the AI writes
  ave-render     GPU compositor, effects and transitions
  ave-player     live playback
  ave-export     timeline to video file, and the ave-export command
  ave-ai         models, keys, the agent loop, transcribing
  ave-tools      what the AI in the chat can do
  ave-connect    ComfyUI, MCP server and client, the web, yt-dlp
  ave-capture    recording from cameras and microphones
  ave-app        the desktop app
packaging/       the Mac app, its own FFmpeg without GPL parts, notices
tools/           scripts that make the reference values for the tests
docs/            decisions and measurements (DISCOVERY.md), releasing
website/         getaivideoeditor.com: the site, the store and the update feed
legacy/          the original Electron app (deprecated)
```

## License

[PolyForm Noncommercial 1.0.0](LICENSE.md): the source is free to build, run, study and modify for
any noncommercial purpose. Using it commercially? Buy the app.

Found a security issue? Please report it privately, see [SECURITY.md](SECURITY.md).

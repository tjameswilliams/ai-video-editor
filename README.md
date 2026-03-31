<p align="center">
  <img src="docs/ai-video-editor-header.png" alt="AI Video Editor" width="100%">
</p>

<p align="center">
  <strong>An AI-powered non-linear video editor with multi-track timeline, intelligent editing assistant, and media generation.</strong>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/runtime-Bun-f9f1e1?logo=bun" alt="Bun">
  <img src="https://img.shields.io/badge/React-19-61dafb?logo=react" alt="React 19">
  <img src="https://img.shields.io/badge/MCP-compatible-blue" alt="MCP Compatible">
  <img src="https://img.shields.io/badge/license-MIT-green" alt="MIT License">
</p>

---

AI-powered video editor with a multi-track timeline, an AI chat assistant that can edit your project through natural language, and built-in video/image/audio generation. Works with any OpenAI API-compatible backend (Ollama, OpenAI, Anthropic, vLLM, LMStudio) — no vendor lock-in. The AI assistant uses tool-calling to directly manipulate the timeline — splitting clips, adding transitions, generating media, and compositing exports.

<p align="center">
  <img src="docs/screenshot.png" alt="AI Video Editor Screenshot" width="90%">
</p>

## Features

- **Multi-track timeline** — video, audio, and graphics tracks with drag-and-drop clip arrangement
- **AI chat assistant** — LLM-powered assistant with tool-calling for hands-free timeline editing
- **Media generation** — text-to-video, image-to-video, text-to-image, and audio generation via ComfyUI and Nano Banana
- **Transitions** — crossfade, wipe, slide, zoom, push, and fade-to-black with configurable easing
- **Text/shape/image overlays** — graphics overlays with enter/exit animations and keyframes
- **Audio transcription** — speech-to-text with speaker detection and semantic search
- **Scene analysis** — automatic scene detection, key frame capture, and AI vision descriptions
- **Speed & effects** — clip speed (0.25x–4x) with ramp in/out, audio fade in/out, per-clip volume
- **Linked audio sync-lock** — extracted audio stays locked to its video clip across edits
- **Undo/redo** — full edit history with entity snapshots and file backups
- **Export** — FFmpeg-based compositing with transitions, overlays, and speed ramps
- **MCP server** — 40+ tools exposed for external AI integration (Claude Desktop, Cursor, Claude Code)
- **MCP client** — connect external MCP servers for additional capabilities (image generation, etc.)
- **Multi-step plans** — structured editing workflows the AI can propose and execute step-by-step
- **Any LLM provider** — works with Ollama, OpenAI, Anthropic, vLLM, LMStudio, or any OpenAI-compatible API
- **Electron desktop app** — standalone app with bundled FFmpeg

## Quick Start

**Prerequisites:** [Bun](https://bun.sh/), [FFmpeg](https://ffmpeg.org/), and any OpenAI-compatible LLM provider

```bash
git clone <repo-url>
cd ai-video-editor
bun install
bun run dev
```

The app will be available at [http://localhost:5173](http://localhost:5173) (client) with the API server on port 3001.

## LLM Configuration

Works with any OpenAI API-compatible backend — no vendor lock-in. Configure your provider through the Settings UI:

| Setting | Default | Examples |
|---------|---------|----------|
| API Base URL | `http://localhost:11434/v1` | Ollama, vLLM, LMStudio, OpenAI, Anthropic |
| API Key | *(required for hosted)* | `sk-...`, `ollama` for local |
| Model | `llama3.2` | `gpt-4o`, `claude-sonnet-4-20250514`, any local model |

**Tested providers:** [Ollama](https://ollama.com/), [OpenAI](https://openai.com/), [Anthropic](https://anthropic.com/), [vLLM](https://docs.vllm.ai/), [LMStudio](https://lmstudio.ai/), and any OpenAI-compatible endpoint.

## MCP Server

AI Video Editor exposes an MCP server so external AI tools can edit your video projects programmatically.

### Run standalone

```bash
bun run mcp
```

### Connect from Claude Desktop / Claude Code

```json
{
  "mcpServers": {
    "ai-video-editor": {
      "command": "bun",
      "args": ["run", "mcp"],
      "cwd": "/path/to/ai-video-editor"
    }
  }
}
```

### Available MCP Tools

**Project & query:** `list_projects`, `get_project_status`, `get_clip_info`, `get_timeline_overview`

**Clip operations:** `add_clip`, `split_clip`, `trim_clip`, `move_clip`, `delete_clip`, `duplicate_clip`, `freeze_frame`, `set_clip_speed`, `set_clip_fade`, `set_clip_lock`

**Track operations:** `add_track`, `delete_track`, `rename_track`, `reorder_tracks`, `set_track_volume`, `set_track_mute`, `set_track_visibility`

**Overlays:** `add_text_overlay`, `add_shape_overlay`, `add_image_overlay`, `update_overlay`, `delete_overlay`, `list_overlays`, `set_overlay_animation`

**Transitions:** `add_transition`, `update_transition`, `delete_transition`, `list_transitions`

**Generation:** `generate_video`, `generate_image`, `generate_audio`

**Audio & analysis:** `extract_audio`, `transcribe_track`, `search_transcription`, `search_transcript_semantic`, `rename_speaker`, `analyze_scenes`, `get_scene_descriptions`, `search_scenes`, `describe_frame_at`, `extract_last_frame`

**Timeline:** `add_marker`, `list_markers`, `delete_marker`, `compose_and_export`

## MCP Client

Connect external MCP servers through the Settings UI to give the AI assistant additional capabilities like image generation:

1. Open **Settings**
2. Scroll to **MCP Servers**
3. Click **+ Add Server** and configure command/args

Example — adding Nano Banana for image generation:

| Field | Value |
|-------|-------|
| Name | `nano-banana` |
| Command | `npx` |
| Args | `-y`, `@anthropic/nano-banana-mcp` |

## Project Structure

```
client/              React + Vite frontend
  src/
    components/      UI components (editor, chat, sidebar, settings)
    store/           Zustand state management
    api/             API client
    lib/             Chat streaming, SSE parser, overlay renderer
server/              Bun + Hono backend
  routes/            API endpoints (chat, tracks, overlays, transitions, export)
  db/                SQLite schema + Drizzle ORM
  lib/
    tools/           13 tool modules (clip ops, track ops, overlays, transitions, etc.)
    plugins/         Generation plugins (ComfyUI, Nano Banana)
    mcp/             MCP server (outgoing) & client manager (incoming)
    llm.ts           LLM integration (streaming + tool execution)
    video.ts         FFmpeg/FFprobe wrappers
    undoManager.ts   Undo/redo with entity snapshots
electron/            Electron desktop app wrapper
drizzle/             Database migrations
```

## Tech Stack

- **Runtime:** [Bun](https://bun.sh/) (dev) / Node.js (Electron)
- **Backend:** [Hono](https://hono.dev/), SQLite via [Drizzle ORM](https://orm.drizzle.team/)
- **Frontend:** React 19, [Zustand](https://zustand-demo.pmnd.rs/), [Tailwind CSS 4](https://tailwindcss.com/)
- **Video:** [FFmpeg](https://ffmpeg.org/) for processing, compositing, and export
- **AI:** Any OpenAI-compatible API (Ollama, OpenAI, Anthropic, vLLM, LMStudio), [Model Context Protocol](https://modelcontextprotocol.io/)
- **Generation:** [ComfyUI](https://github.com/comfyanonymous/ComfyUI), Nano Banana
- **Desktop:** [Electron](https://www.electronjs.org/)

## License

[MIT](LICENSE)

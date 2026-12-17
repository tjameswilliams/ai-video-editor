<p align="center">
  <img src="docs/ai-video-editor-header.png" alt="AI Video Editor" width="100%">
</p>

> [!IMPORTANT]
> **This is the original Electron app, and it is deprecated.** AI Video Editor is now a native
> Mac app written in Rust, at the [root of this repository](../README.md). This folder stays for
> now so existing projects keep opening, and only gets fixes.

<p align="center">
  <strong>The source-available, AI-native video editor. Describe what you want - the AI edits your timeline, generates media, and animates infographics in React.</strong>
</p>

<p align="center">
  <a href="https://getaivideoeditor.com"><img src="https://img.shields.io/badge/get%20the%20app-getaivideoeditor.com-8b5cf6" alt="Get the app"></a>
  <img src="https://img.shields.io/badge/runtime-Bun-f9f1e1?logo=bun" alt="Bun">
  <img src="https://img.shields.io/badge/React-19-61dafb?logo=react" alt="React 19">
  <img src="https://img.shields.io/badge/Remotion-4-00d1b2" alt="Remotion 4">
  <img src="https://img.shields.io/badge/MCP-compatible-blue" alt="MCP Compatible">
  <img src="https://img.shields.io/badge/license-PolyForm%20Noncommercial-blue" alt="PolyForm Noncommercial License">
</p>

---

**AI Video Editor** is a professional-grade non-linear editor built around an AI assistant that can actually *do the work*. Talk to it like a collaborator - "cut the intro, add captions in TikTok style, drop a lower-third when Alex starts talking, end with a bar chart of the Q3 numbers" - and watch your timeline assemble itself.

Under the hood: a multi-track timeline, Remotion-powered motion graphics with 20+ built-in components, an LLM that can author *new* animated React components on demand, first-class support for any OpenAI-compatible provider (Ollama, OpenAI, Anthropic, vLLM, LMStudio), and a fully working MCP server so tools like Claude Desktop and Cursor can edit your projects too.

No vendor lock-in. No subscription. Your files, your keys, your machine.

## Two ways to get it

- **[Buy the Mac app](https://getaivideoeditor.com)** - a signed, notarized Apple Silicon build with FFmpeg and the render engine bundled. One-time purchase, includes the commercial-use license and all 1.x updates.
- **Build it from source, free** - this repo is the complete editor under the [PolyForm Noncommercial license](../LICENSE.md): build, run, study, and modify it freely for personal and noncommercial work. See the [Quick Start](#quick-start) below.

<p align="center">
  <img src="docs/screenshot.png" alt="AI Video Editor Screenshot" width="90%">
</p>

## Why AI Video Editor

- **Natural-language editing that actually works.** 50+ tool-calling operations mean the AI doesn't just *suggest* edits - it performs them. Split, trim, reorder, transition, annotate, render, export.
- **Motion graphics powered by Remotion.** Every overlay is a React component. Crisp vectors, smooth springs, frame-perfect timing - and when no built-in template fits, the AI writes a brand-new component for you.
- **Bring your own LLM.** Free and local with Ollama, or plug in the frontier. Authoring, chat, and vision tasks can all use different providers.
- **Works offline.** Electron desktop app with bundled FFmpeg. Your footage never leaves your machine unless you choose a hosted generator.
- **Agentic by design.** Built-in MCP server so external agents can drive the editor; built-in MCP client so the editor can drive external tools.

## Features

### AI-native editing
- **Chat-driven timeline** - ask for edits in plain language; the assistant invokes tools to make them happen
- **Multi-step plans** - the AI proposes structured editing workflows you can review, approve, and execute step-by-step
- **Scene intelligence** - automatic scene detection, keyframe capture, and vision-LLM frame descriptions you can semantically search ("find the shot with the red car")
- **Audio intelligence** - speech-to-text with speaker diarization, semantic transcript search, and AI-generated captions synced to the timeline
- **Auto-annotate** - point at an object in frame; the vision model locates it and drops an animated callout on top

### Remotion-powered infographics
- **20+ built-in components** rendered by React + Remotion, not burned-in canvas:
  - Text, title cards (fullscreen / minimal), lower thirds (classic / modern)
  - Shapes (rect, circle), image overlays
  - Callouts (circle, arrow, pointer), highlight annotations
  - Data viz (animated bar charts, counters, progress bars)
  - Lists (checklist, timeline), kinetic captions, audiograms, syntax-highlighted code reveals
- **Data-driven infographics** - `add_captions_from_transcription` builds TikTok/karaoke/subtitle captions from the transcript; `add_audiogram` samples the waveform and animates it
- **Smart render router** - fast canvas path for simple overlays, full Remotion pipeline for animated/keyframed/custom components
- **Scope-aware bundle cache** - per-project Remotion bundles mean smoke-renders and exports stay fast even with 100+ custom components in the library

### AI-authored custom components
When the 20 built-ins don't fit, the assistant can **write a brand-new Remotion component in TSX** for you:
- LLM authors the component from your brief
- Static validator enforces the safe import surface (no filesystem, no network, no `eval`)
- Component is compiled, registered, and smoke-rendered at 320×180
- Optional vision-LLM review loop critiques the output frame and requests revisions
- Successful components are saved to your library and reusable across projects

### Timeline & compositing
- **Multi-track** - video, audio, and graphics tracks with drag-and-drop, splits, trims, duplications, freeze-frames, speed ramps (0.25×–4×)
- **Transitions** - crossfade, wipe, slide, zoom, push, fade-to-black with configurable easing
- **Keyframed overlays** - position, scale, rotation, opacity over time; or let the AI drive them
- **Linked audio sync-lock** - extracted audio stays glued to its source video clip through every edit
- **Per-clip audio** - fade in/out, volume, mute, audio separation
- **Full undo/redo** - entity snapshots + file backups so nothing is ever truly lost

### Media generation
- **Pluggable generator registry** - drop in a new image/video/audio/TTS backend by implementing the plugin interface
- **Ships with ComfyUI** - text-to-video, image-to-video, text-to-image, text-to-speech, audio generation using your local ComfyUI workflows
- **Ships with Nano Banana** - hosted image generation
- **MCP-connected generators** - any MCP server exposing generation tools works too

### Integrations & extensibility
- **MCP server** - 50+ tools exposed for external AI clients (Claude Desktop, Cursor, Claude Code, or anything MCP-compatible)
- **MCP client** - connect external MCP servers through Settings to give the in-app assistant new capabilities
- **Any LLM provider** - Ollama, OpenAI, Anthropic, vLLM, LMStudio, or any OpenAI-compatible endpoint; separate provider configs for chat, authoring, and vision
- **Web fetch tools** - the AI can read reference URLs (articles, PDFs) to inform titles, captions, and scripts
- **Electron desktop app** - standalone build with bundled FFmpeg and Chrome renderer (`package:mac` today; Linux via CI, Windows planned)

## Quick Start

**Prerequisites (dev mode):** [Bun](https://bun.sh/), [FFmpeg](https://ffmpeg.org/) on PATH, and an LLM provider (local or hosted). The packaged desktop app bundles FFmpeg and the Chrome renderer - end users install nothing.

```bash
git clone https://github.com/tjameswilliams/ai-video-editor.git
cd ai-video-editor/legacy
bun install
bun run dev
```

Open [http://localhost:5176](http://localhost:5176). The API runs on port 3084.

On first launch a setup wizard walks you through connecting an LLM provider (OpenRouter, Anthropic, OpenAI, DeepSeek, GLM, LM Studio, llama.cpp, vLLM) and picking a starting template.

Want your own standalone desktop build? `npm run package:mac` produces a DMG with everything bundled. See [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) for the contributor guide and [docs/RELEASING.md](docs/RELEASING.md) for the full packaging, signing, and release pipeline.

## LLM Configuration

Configure your provider in **Settings** - no config files to hand-edit.

| Setting | Default | Examples |
|---------|---------|----------|
| API Base URL | `http://localhost:11434/v1` | Ollama, vLLM, LMStudio, OpenAI, Anthropic |
| API Key | *(required for hosted)* | `sk-...`, `ollama` for local |
| Model | `llama3.2` | `gpt-5`, `claude-sonnet-4-5`, any local model |
| Provider Protocol | `auto` | `anthropic` for the native Messages API, `openai` for everything else; `auto` detects from the URL |
| Max Output Tokens | `16384` | Raise for long-form generation; reasoning models need headroom |

The first-run wizard fills all of this in for you with per-provider presets, a live model list, and a connection test. `GET /api/preflight` reports the health of every dependency (LLM, speech-to-text, ComfyUI, FFmpeg, Chrome renderer, yt-dlp) with human-readable diagnostics.

**Per-task overrides** - chat, component authoring, and vision analysis can each point at a different provider. Run a fast local model for day-to-day edits and reach for a frontier model only when you need it to hand-write a motion graphic.

**Tested providers:** [OpenRouter](https://openrouter.ai/), [Anthropic](https://anthropic.com/), [OpenAI](https://openai.com/), [DeepSeek](https://platform.deepseek.com/), [GLM / Z.ai](https://z.ai/), [Ollama](https://ollama.com/), [vLLM](https://docs.vllm.ai/), [LMStudio](https://lmstudio.ai/), [llama.cpp](https://github.com/ggml-org/llama.cpp), and any OpenAI-compatible endpoint.

## Infographic Library

Open the **Graphics** drawer in the editor to browse the library, or let the AI pick the right component for your brief. Each component has a typed Zod schema, a live property-panel editor, and sensible defaults.

Categories shipped out of the box:

| Category | Components |
|----------|------------|
| Text & titles | `text.basic`, `titleCard.fullscreen`, `titleCard.minimal`, `lowerThird.classic`, `lowerThird.modern` |
| Shapes & images | `shape.rect`, `shape.circle`, `image.basic` |
| Annotations | `callout.circle`, `callout.arrow`, `callout.pointer`, `annotation.highlight` |
| Data viz | `dataViz.barChart`, `dataViz.counter`, `dataViz.progressBar` |
| Lists | `list.checklist`, `list.timeline` |
| Captions & audio | `captions.kinetic`, `audiogram.bars` |
| Developer | `code.reveal` (syntax-highlighted code reveal) |

## AI-Authored Custom Components

Ask for something no built-in covers - "animate the words Ship It with a rubber-stamp effect that hits on beat" - and the assistant will author a fresh Remotion component. The pipeline:

1. **Generate** - LLM emits a single-file TSX component obeying a sandboxed import surface.
2. **Validate** - static checks reject disallowed imports, `eval`, network calls, filesystem access.
3. **Compile** - TypeScript → JavaScript, written to `infographics/custom/<hash>/`.
4. **Smoke render** - 320×180 test render with a scoped Remotion bundle catches runtime errors before the overlay ever lands on your timeline.
5. **Optional vision review** - a vision LLM looks at the output frame and requests revisions if it doesn't match the brief.
6. **Retry with feedback** - failures re-prompt the model with the prior source + specific errors so it can *patch* instead of starting over.

Components that succeed are saved to your library and can be re-used across projects.

## MCP Server

Let Claude Desktop, Cursor, Claude Code, or any MCP-compatible client drive your editor.

```bash
bun run mcp
```

Wire it up:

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

**Exposed tool groups:**

- **Project & query** - `list_projects`, `get_project_status`, `get_clip_info`, `get_timeline_overview`
- **Clips** - `add_clip`, `split_clip`, `trim_clip`, `move_clip`, `delete_clip`, `duplicate_clip`, `freeze_frame`, `set_clip_speed`, `set_clip_fade`, `set_clip_lock`
- **Tracks** - `add_track`, `delete_track`, `rename_track`, `reorder_tracks`, `set_track_volume`, `set_track_mute`, `set_track_visibility`
- **Infographics (Remotion)** - `list_infographic_components`, `add_infographic`, `update_infographic`, `add_captions_from_transcription`, `add_audiogram`, `annotate_item`, `suggest_annotation_position`, `create_custom_infographic`
- **Legacy overlays** - `add_text_overlay`, `add_shape_overlay`, `add_image_overlay`, `update_overlay`, `delete_overlay`, `list_overlays`, `set_overlay_animation`
- **Transitions** - `add_transition`, `update_transition`, `delete_transition`, `list_transitions`
- **Generation** - `generate_video`, `generate_image`, `generate_audio` (pluggable backends)
- **Audio & analysis** - `extract_audio`, `separate_audio`, `transcribe_track`, `search_transcription`, `search_transcript_semantic`, `rename_speaker`, `analyze_scenes`, `get_scene_descriptions`, `search_scenes`, `describe_frame_at`, `extract_last_frame`
- **Assets & web** - `list_assets`, `import_asset`, `fetch_url`, `fetch_pdf`
- **Timeline & export** - `add_marker`, `list_markers`, `delete_marker`, `compose_and_export`
- **Planning** - `create_plan`, `execute_plan_step`, `update_plan`

## MCP Client

Give the in-app assistant new capabilities by connecting external MCP servers:

1. Open **Settings**
2. Scroll to **MCP Servers**
3. Click **+ Add Server** and configure command/args

The server's tools show up in the assistant's tool catalog on the next turn.

## Project Structure

```
client/                React 19 + Vite frontend
  src/
    components/        Editor, chat, sidebar, settings UI
    store/             Zustand state
    api/ lib/          API client, SSE parser, overlay renderer

server/                Bun + Hono backend
  routes/              Chat, tracks, overlays, transitions, export, etc.
  db/                  SQLite + Drizzle ORM
  lib/
    tools/             18 tool modules - the AI's hands on the timeline
    codegen/           LLM component authoring: prompt, validate, compile, smoke-render, vision review
    plugins/           Pluggable generators (ComfyUI, Nano Banana)
    mcp/               MCP server (outgoing) & client manager (incoming)
    remotionBundle.ts  Scope-aware Remotion bundle cache
    remotionRender.ts  Per-overlay WebM rendering for compositing
    overlayRouter.ts   Canvas vs Remotion dispatch per overlay
    video.ts           FFmpeg / FFprobe wrappers
    undoManager.ts     Undo/redo with entity snapshots

infographics/          Remotion component library (the studio)
  components/          20+ built-in components (text, shape, dataViz, ...)
  custom/              AI-authored components, one directory per hash
  schemas/             Zod prop schemas for every component
  manifest.ts          Single source of truth for the library
  Composition.tsx      Remotion entry point

electron/              Desktop app wrapper (bundles FFmpeg + Chrome renderer)
drizzle/               Database migrations
scripts/               Build, packaging, and release scripts
docs/                  Development and releasing guides
```

## Tech Stack

- **Runtime:** [Bun](https://bun.sh/) (dev) / Node.js (Electron)
- **Backend:** [Hono](https://hono.dev/), SQLite via [Drizzle ORM](https://orm.drizzle.team/)
- **Frontend:** React 19, [Zustand](https://zustand-demo.pmnd.rs/), [Tailwind CSS 4](https://tailwindcss.com/)
- **Motion graphics:** [Remotion 4](https://remotion.dev/) - every animated overlay is a React component
- **Video:** [FFmpeg](https://ffmpeg.org/) for compositing and export
- **AI:** Any OpenAI-compatible API (Ollama, OpenAI, Anthropic, vLLM, LMStudio), [Model Context Protocol](https://modelcontextprotocol.io/)
- **Generation:** [ComfyUI](https://github.com/comfyanonymous/ComfyUI), Nano Banana, pluggable
- **Desktop:** [Electron](https://www.electronjs.org/)

## Contributing

Issues and PRs welcome - start with [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md). Three especially high-leverage areas:

- **New infographic components** - add a React component under `infographics/components/`, a Zod schema, and a manifest entry. The library auto-discovers the rest.
- **New generator plugins** - implement the plugin interface in `server/lib/plugins/` to add another image/video/audio/TTS backend.
- **New MCP tools** - add a handler under `server/lib/tools/` and register it in `tools/index.ts`.

By submitting a contribution you agree it is licensed under the project's [PolyForm Noncommercial license](../LICENSE.md) and may be distributed in the paid builds of the app.

Found a security issue? Please report it privately - see [SECURITY.md](../SECURITY.md).

## License

[PolyForm Noncommercial 1.0.0](../LICENSE.md) - the source is free to build, run, study, and modify for any noncommercial purpose. Using it commercially? Buy the app - one payment, yours forever.

Required Notice: Copyright Tim Williams.

Bundled third-party components (FFmpeg, Chrome Headless Shell, Remotion, and npm dependencies) carry their own licenses - see [NOTICE.md](NOTICE.md).

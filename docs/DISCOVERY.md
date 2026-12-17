# Discovery: ai-video-editor to Rust

Status: findings complete, main decisions made (section 6), timeline core, editing operations and project storage built.
Source studied: `../ai-video-editor` at `eb69140` plus its uncommitted LLM profiles and asset regeneration work.
Measured on an Apple M4 Max, 2026-12-15.

## 1. Where the time goes today

Test footage: 60 s of 1080p30 H.264 at 10 Mbps, run through the app's own `composeTimeline`.

| Export scenario | Time | Speed |
|---|---|---|
| 1 clip + audio | 11.5 s | 156 fps |
| 2 tracks, picture in picture | 15.3 s | 118 fps |
| 12 clips, 11 crossfades | 17.5 s | 103 fps |
| 12 cuts + 6 text overlays | 19.7 s | 91 fps |
| 12 cuts + one 5 s custom component, first render | 42.3 s | 43 fps |
| Same, component already cached | 19.8 s | 91 fps |

Limits of the hardware, same footage, FFmpeg only:

| Step | Speed |
|---|---|
| Software H.264 decode | 1855 fps |
| VideoToolbox decode | 274 fps |
| x264 medium, CRF 23 (today's export setting) | 152 fps |
| VideoToolbox H.264, decode + encode | 299 fps |
| VideoToolbox HEVC, decode + encode | 341 fps |

Conclusions:

1. **Custom components are the worst case.** Four real ones rendered at 10, 29, 35 and 39 fps at 1080p. Startup is only about 0.5 s; the cost is a browser screenshot, PNG encode and ProRes encode for every frame.
2. **Simple exports are limited by x264, not by TypeScript.** Rust alone does not speed these up. Hardware encoding roughly doubles them, at a larger file size for equal quality.
3. **Filtering costs about a third** once there are cuts, overlays or transitions. A GPU compositor targets this part.
4. **Effects are rendered twice.** GPU effects are baked in the browser by seeking a `<video>` element frame by frame (20 to 60 fps according to the code's own notes), then exported again by FFmpeg.
5. **Preview runs on a 50 ms timer** that writes to the React store, so zooms and overlays update at most 20 times a second, and components subscribed to the playhead re-render each tick. Video sync relies on separate `<video>` elements per track.
6. **The database is not a bottleneck for timelines** (largest project: 253 clips), but it is 745 MB. Chat history is 334 MB of that because tool output is stored in `thinking`, `tool_calls` and again in `segments`. `clips.track_id`, `assets.project_id` and `chat_messages.project_id` have no index.

## 2. What real projects use

From the desktop app's library, read only: 587 projects, 8,544 clips, 968 overlays, 1,573 transitions, 17,988 assets, 127 GB of media.

- **456 of 968 overlays are AI-written React components, 407 distinct.** All 407 sources are present. They rely on real browser CSS: flexbox, gradients, box shadows, inline SVG, `backdrop-filter`.
- 1,472 of 1,573 transitions are crossfades.
- Rarely used: speed changes (230 clips), chroma key (17), zooms (8), hotspots (6), reverse (3), speed ramps (0). They still need to work.

## 3. Feature inventory

Each line is a parity checklist item. The detailed behaviour spec is the existing code and its 1,034 tests (1,033 pass; the other fails only because another test deletes its temp folder).

**Timeline**: projects, folders, project clone; video, audio and graphics tracks; add, split, trim, move, duplicate, freeze frame, stitch, close gaps, ripple drag; speed with ramps and pitch control; fades; reverse, flip, rotate; canvas position and size; mute, solo, lock, hide; linked audio sync-lock; markers; undo and redo with file backups; copy, paste, snapping; downsample oversized sources.

**Look**: 15 GPU effects (chromatic aberration, VHS, CRT, chroma key, color correction, looks, region blur/pixelate, glitch, old film, duotone, posterize, halftone, shake/pulse, letterbox, compression) on clips and tracks with timed windows; track backdrops; 12 transitions; zoom cuts with easing; tracked zoom (SAM 2); zoom upscaling (ComfyUI SeedVR2); hotspots and suggested zooms.

**Graphics**: built-in component library with schemas and a property panel; keyframes; overlay thumbnails; AI component authoring (generate, validate, compile, smoke render, vision review, retry); component editor with source, canvas selection and chat; style guides with brand assets and animations.

**AI**: streaming chat with steering, queued prompts, cancel and reconnect; about 112 tools in 14 switchable groups; plans; sub-agents; skills; OpenAI-compatible, OpenAI Responses and Anthropic protocols; LLM profiles; separate providers for chat, authoring, vision, analysis, speech and embeddings; image fallback through a vision model.

**Media intelligence**: transcription with words and speakers; text and semantic search; captions; audiograms; silence detection and removal; scene detection and descriptions; audio separation.

**Generation and sourcing**: ComfyUI (workflow mapping wizard, reference slots, direct graph tools, its MCP server); Nano Banana; asset library with provenance and regeneration; web search, page and PDF reading, image download, yt-dlp video sourcing.

**Recording**: camera and microphone capture, reaction sessions with automatic placement, audio recording.

**Platform**: 174 HTTP routes; MCP server over stdio and HTTP with per-connection tokens; MCP client; LAN toggle; health checks; onboarding; update check; signed macOS build.

## 4. Behaviour that was unclear, and what testing showed

- **Crossfades shorten the export but not the editor.** Six 3 s clips with five 0.5 s crossfades show as 18 s and export as 15.5 s. The exporter then shifts audio and overlays to compensate. The preview does not draw transitions at all. (Decided, see section 6.)
- **Preview and export are two separate implementations** of layout, zoom, effects, speed and blending, kept in step by hand. Several past fixes in the git log are drift between them.
- Reversed clips keep their audio playing forward. This is intentional and will be kept.
- Overlapping clips on one track: the earlier clip wins until it ends. Will be kept.

### Editing rules

Carried over: audio locked to a video clip follows its splits, moves, trims and deletes; a transition out of a split clip moves to the second half; speed changes move the rest of the track; closing gaps also removes overlaps; silence removal across a track moves every track together and never cuts synced reaction segments.

Changed on purpose. The first five are faults confirmed by running the old code; the freeze frame one was found by reading it.

| Old app | New |
|---|---|
| The second half of a split loses speed, volume, position, size and chroma key, and is placed wrongly if the clip was sped up | Both halves look the same as before the split |
| Changing a clip's speed leaves its locked audio at the old speed | The audio changes with it |
| Dragging the left edge in the editor moves locked audio twice as far as the video | Both move together |
| Duplicating a 2x clip leaves a gap, because its length is measured at normal speed | The copy lands at the clip's real end |
| Trimming away an effect's time range switches that effect on for the whole clip | It stays off |
| A freeze frame overlaps the clips after it | They move back to make room |
| Zooms and timed effects keep their times when speed changes or the start is trimmed | They stay on the same footage |
| Agent allows 0.25x to 4x, editor 0.1x to 20x | 0.1x to 20x everywhere |

New limits: a clip cannot be cut inside a transition or a speed ramp. A reversed clip's own sound plays forwards, so after a split each half plays the sound of the footage it shows.

Copied clips keep their settings, spacing, transitions and locked sound, also after the originals are gone. They can be pasted into another project, which then gets the media too. They go on the tracks they came from, or on another of the same kind when that one is locked or missing. Duplicating moves later clips back to make room; pasting does not.

## 5. Architecture

One Rust engine draws every frame, for both preview and export, so the two cannot disagree. No web view, no browser engine, no local web server for the UI.

| Crate | Responsibility | State |
|---|---|---|
| `ave-core` | Timeline model, time mapping, zoom, effect settings, transitions, frame planning, editing operations | Built |
| `ave-store` | Projects, folders, undo history, media library, chats, transcripts, in SQLite | Built |
| `ave-media` | Decode, encode, audio mixing, waveforms, thumbnails, sound for transcribing | Built |
| `ave-graphics` | The built-in graphics and those written by AI: layout, text and drawing on the CPU | Built |
| `ave-render` | GPU compositor, effects, transitions, placing graphics | Built |
| `ave-export` | Timeline to video file, and the `ave-export` command | Built |
| `ave-player` | Live playback: frames on time, with sound as the clock | Built |
| `ave-ai` | LLM protocols, models, keys, agent loop, graphics authoring, transcribing, meaning of texts | Built |
| `ave-tools` | What the AI in the chat can do: reading and editing the project, looking at it, exporting | Built, see AI chat |
| `ave-connect` | ComfyUI with generated speech, pictures by Google, MCP server and client, the web, yt-dlp | Built |
| `ave-capture` | Recording from cameras and microphones, through AVFoundation | Built for macOS |
| `ave-app` | Desktop app | Projects, importing, preview, timeline, clip settings, effects, graphics, AI graphics, AI chat, transcripts, captions, search by meaning, generating with ComfyUI, agents over MCP, recording and exporting built |

Choices:

- **UI toolkit: GPUI 0.3 with gpui-component 1.0** (both Apache-2.0). Their published manifests include Markdown, a rope-based text editor and syntax highlighting, which chat and the source editor need. GPUI also has a macOS surface element that takes a CoreVideo pixel buffer. Smooth 4K playback through that surface was the main risk, and it works: see Playback. GPUI needs the latest stable Rust.
- **FFmpeg** stays, linked as a library for decode and encode instead of one large filter graph per export.
- **Effects**: the original's 15 are drawn by the compositor, on the clip's own picture before it is flipped, turned, zoomed or placed, so nothing is baked any more. `crates/ave-render/tests/effects.rs` compares 24 settings with the original's shaders run in Chrome: average difference at most 0.2 of 255, and no pixel off by more than 4. The references come from `bun tools/generate-effect-fixtures.ts`.
- **Calm background** is effect number 16. The old app had it as the "backdrop" of a track: dim, blur, mute, black and white, or tint. As an effect it also works on single clips and for a part of the time. The formulas are those of the old app's CSS filters, which the test checks by their numbers and not with pictures from Chrome. The blur is as wide as the old one in a picture of 1080 lines, and grows with the picture.
- **Chroma key follows the original's export**, which used FFmpeg. The original's preview removed less at the same setting (its 0.42 is the export's 0.30). One intended difference: FFmpeg converts the key color by another color standard than the video, which puts it slightly off from itself. Here the chosen color is exactly what is removed.
- **Effect speed** (release build, 4K footage): all 15 at once play at 30 frames a second without a late frame in 5 seconds in a 1920x1080 preview, and exporting at 4K ran at 80 to 117 frames a second, with or without them, because the encoder is the limit.
- **MCP over HTTP** keeps a small local server for external agents. The other 174 routes become direct function calls.
- SAM 2 (Python), yt-dlp and ComfyUI stay external programs.

### Storage

A library is a folder with `library.db` (SQLite) and `media`. Only one copy of the app can have it open.

- **Each edit saves the whole timeline** as compressed JSON, about 19 KB for 253 clips. Undo and redo move a pointer between saved versions, so they cannot rebuild a project wrongly. 50 steps are kept per project. Edits with the same group, such as one agent turn, undo together.
- **Edits apply to the saved timeline**, not to a caller's copy, so the interface and the agent cannot overwrite each other.
- **New fields on clips or tracks need no database change**, only a default value.
- **Media files are named by a hash of their contents** and are read-only. Identical files are stored once, and cloning a project copies no media.
- **`remove_unused_files` frees space.** It deletes only files that no project's media, timeline or undo history mentions, and the database refuses to drop one in use. It finds file names anywhere in a timeline, including inside graphics scripts. The app runs it when it starts and after a project is deleted. While an export is running it waits for the next start, because the export still needs the files.
- **Saving checks that the timeline reads back exactly.** This needs the `float_roundtrip` feature of `serde_json`; without it, positions changed slightly on every load.
- A crash of the app loses nothing that was saved. A power cut can lose the last moments of work, but should not damage the library (SQLite's documented behaviour for this mode, not tested here).

Measured with 587 projects, 18,180 media items and a 253-clip project, typical times: open the library 1.3 ms, list projects 0.2 ms, open the project 1.0 ms, edit 4.6 ms (slowest of 60: 27 ms), undo and redo 1.9 ms for both, clone 33 ms. Importing a 4 GB file takes 2.2 s. Small files take about 13 ms each, nearly all of it waiting for the disk.

Problems in the old library this avoids, measured read only on 2026-12-15: deleting a project leaves its media behind, and 2,756 files (22.9 GB) are not mentioned anywhere in the database. Roughly 27 GB is probably duplicates, judging by identical file sizes; the two figures may overlap.

Different from the old app: folders are sorted by name, without the unused manual order.

A chat is kept one entry per row (`chat_entries`), so a long one is never written again as a whole. Its plan and choices are in `chats`. A copied project gets a copy of the chat, as in the old app, so its AI knows what was said.

Transcripts are kept per file (`transcripts`), so every project that uses a file has the same one, and it goes when the file goes. They are not part of undo.

What texts mean to a model is kept by the hash of the text (`meanings`), about 6 KB each with OpenAI's small model. Any project with the same text uses the same one. Looking up 2,000 texts for a search takes 24 ms. Those that no search needed for 90 days are dropped.

Style guides are in `guides`, with their pictures in `brand_files` and their graphics in `brand_graphics`. The files they use are kept as long as the guide is there, also when no project uses them.

Scenes are kept per file too (`scenes`), with their descriptions. Every description is saved as soon as it is there, so stopping loses nothing.

Settings that hold for the whole library are in `settings`, as JSON by name.

### Export

`ave-export --library <folder> --project <id> out.mp4` writes a project to a file. Run it without arguments for the options. It stops if the project uses a graphic this version does not know, unless `--allow-missing` is given.

Each clip on screen decodes on its own thread, the GPU draws the frame plan, and the encoder runs alongside. The file gets its real name only once it is complete.

Seconds to export, median of three runs on the M4 Max, 2026-12-15. "Old" is the current app's own `composeTimeline` with the FFmpeg it ships. The first four scenes are the 60 s test footage. The last is 66 s of mixed real footage: 4K, portrait, 24, 29.97 and 30 fps, a sped-up clip, a flip, four transitions and picture in picture.

| Scene | Old | New, hardware | New, x264 |
|---|---|---|---|
| 1 clip + audio | 10.5 | 4.1 | 10.7 |
| 12 cuts | 16.6 | 4.1 | 11.6 |
| 12 clips, 11 crossfades | 18.3 | 4.6 | 12.9 |
| Picture in picture | 13.8 | 5.2 | 13.3 |
| Mixed real footage | 17.5 | 5.3 | 13.0 |

An 11 minute project with 300 clips took 50 s and at most 1.4 GB of memory. The mixed scene at 4K took 16 s.

- **The encoder is now the limit** in both modes. The Mac's hardware tops out near 430 frames a second at 1080p, even with several files at once, and x264 already uses every core.
- **Hardware encoding makes larger files.** The mixed scene is 52 MB against 33 MB for x264, at slightly lower measured quality (VMAF 93.9 against 95.3; the old app scores 94.9). On the test footage the sizes are about equal.
- **The picture matches the old export.** Brightness is within 1 step in 255 of FFmpeg's for straight cuts and ten of the twelve transitions. Fade through black and zoom differ only in using video black, which looks the same. Colors of unscaled real footage come through with no visible loss (64 dB or better).
- **Sound matches** in level to 0.1 dB and in timing to 1 ms. Speed changes use our own stretching, which follows ramps smoothly instead of in six steps.

Different from the old export:

- After a crossfade the old export ran one frame behind in both scenes that have them. The new one does not.
- Choosing WebM fails in the old app, because it asks for H.264 in a WebM file. The new one writes VP9 and Opus.
- Black bars beside a clip let the track behind show through. In the old export that depended on whether the front track had gaps.
- For the same reason a fade on a front track always reveals the track behind it. The old one faded to black if that track had no gaps.
- Solo works in exports. The old one ignored it.
- Video without color information is read as standard definition below 720 lines and high definition above, as browsers do. The old export copies the stored values and labels the whole file one way, so in a mixed project some clips can show with slightly wrong colors.

When frame rates differ, each project frame shows the nearest source frame (`Clip::frame_time`). This is the old behaviour too.

**FFmpeg's license.** Homebrew's FFmpeg, which development builds use, includes x264 and is under the GPL. The old app ran FFmpeg as a separate program, but this one links to it, and a GPL library does not fit the PolyForm Noncommercial license. So x264 is not used any more on the Mac, and the packaged app has an LGPL build of FFmpeg of its own: see Packaging. The measurements with x264 above were made before that.

Not covered yet: HDR footage is converted to 8 bits without adjusting its brightness curve, and only an Apple Silicon Mac has been tested.

In the app, the Export button asks for a size, a format (MP4, MOV, WebM or MKV), a quality and a place to save. The export runs on a copy of the timeline in the background, so editing and playing go on meanwhile. It keeps the Mac awake, and quitting asks first. An export that is cancelled or fails leaves no file behind. Apple's H.264 encoder stops at 4096 pixels, so larger videos become HEVC, which the hardware takes up to 8192 pixels. QuickTime plays both.

### Clip settings

The panel on the right changes the selected clip: volume, speed with ramps and pitch, fades, size, position, rotation, flips, reverse, freeze frame, transitions with the clips next to it, hotspots and zooms. Every change is one undo step. While a slider is dragged the preview shows the result (`Session::preview`), and letting go makes the edit. During playback the edit waits until the slider is let go, because starting over with every movement would stop the sound.

Differences from the old panel:

- Every number can be typed, not only the speed.
- One size in percent replaces the width and height of a box. 100% shows the whole picture, and Fill picks the size that covers the frame.
- The panel is cached: it is drawn again only when something it shows has changed. Anything new in it must call `cx.notify()` on the panel.

Effects are on a second page of the same panel, each with its settings and, if wanted, time ranges. The FX button on a video track shows the track's effects there, which apply to all of its clips. An effect the clip switches on itself replaces the track's. The region of Region blur is also a box on the preview that can be moved and resized.

**Several clips** selected (Command A takes all) show the settings that fit all of them. A number that differs says "Mixed" and stays as it is until people change it. Every change to all of them is one undo step, and dragging one moves them all. Sound that is locked to a video is changed through the video.

**A track** has the same panel, opened by its name or its FX button: name, volume, order, closing gaps, silence, fitting or filling the frame, deleting, and its effects.

### Editing menus and work on files

A right click on a clip, a track, the preview or a file in the media shows what can be done there. On the preview it lists every clip and graphic under the pointer, the frontmost first.

- **Clips in the preview** are moved and resized like graphics, and keep their proportions. The first click only selects, since clips often fill the frame. While the box of a region blur is shown, only that box can be dragged.
- **Extract the sound** gives it a clip on a track of its own, locked to the video. It can be unlocked, locked again, or put back.
- **Join clips** (Command J) makes one clip out of clips next to each other. Parts of one file that still fit together become one clip without a new file. Otherwise a file is made with everything the clips had, in the background, and added to the media.
- **Smaller copies** of videos that are larger than needed replace them everywhere in the project that is not locked. The transcript, scenes and description come along, and the large file stays in the media.
- **Remove silence** tells what it would do before it does it: how many pauses, and how many seconds.
- **The picture at the playhead** can be saved as a PNG file or added to the media.
- **Files in the media** have a name, a description that the AI reads, tags and a star. Removing one from the project is possible once it is not on the timeline, and cannot be undone.

Different from the old app: a saved picture is a PNG and asks for a place, where it was a JPEG in Downloads. Tracks have no "reaction source", as that is chosen when recording, and no "reset all clips", as undo and the settings of several clips do that.

### Playback

`ave-player` draws the same frame plan as the export, to a picture the window shows without copying it. The sound being heard is the clock, so picture and sound cannot drift apart, also with Bluetooth delay. Four finished frames wait in a queue, and the files of clips that are coming up are opened 30 frames early.

Measured on the M4 Max on 2026-12-15, in the app itself, on a 120 Hz display with the window in sight:

| Project | Window | Late frames | Memory, at most |
|---|---|---|---|
| One 4K clip at 60 fps | 120 fps | 0 to 2 in 10 s | 1.5 GB |
| 400 short clips on 4 tracks, at 60 fps | 120 fps | 0 in 4 s | 2.2 GB |

When other windows cover the app, macOS draws it less often, and frames then count as late.

Measured on the player alone, with the preview at 2560x1440:

| Footage | Jump, middle / slowest | Step forward / back |
|---|---|---|
| 4K at 60 fps | 181 / 295 ms | 6 / 22 ms |
| 4K at 30 fps, with cuts | 81 / 406 ms | 4 / 7 ms |
| Two layers of 4K | 84 / 127 ms | 8 / 10 ms |
| 1080p | 41 / 63 ms | 3 / 2 ms |

Playback starts about 50 ms after pressing play on the built-in speakers. Bluetooth headphones took 0.4 to 0.7 s, part of which is their own delay.

Two things in the app look odd but are needed:

- **`main_queue.rs`.** On macOS 26.6 the main task queue can miss its wake-up while the window animates. Background work that finished during playback then waited up to 19 s. The app now runs that queue after each frame. Without this 5 of 12 test runs stalled, with it none of 26. It uses a system function that is not in Apple's public headers, which the Mac App Store does not allow. Try removing it when GPUI or macOS is updated.
- **`use_display_p3` and `inactive_frame_interval`** in the window options. The first is the color space the preview is drawn for. Without the second, a window in the background plays at 30 fps.

Waveforms and thumbnails are made in the background the first time a file is used in a project, and kept in the library's `previews` folder. That folder can be deleted at any time: what is missing is made again. A file gets a peak for every hundredth of a second and a thumbnail every half second, at most 300. In files over 2 minutes a thumbnail can be up to 4 s early, because reading the exact frame would take much longer.

Measured on the M4 Max on 2026-12-15 (release build):

| File | Waveform | All thumbnails | First one |
|---|---|---|---|
| 1080p, 20 minutes, 1.8 GB | 3.0 s | 2.4 s | 0.02 s |
| 4K, 20 s | no sound | 0.6 s | 0.03 s |

4K playback had no late frames while thumbnails were being made nonstop. Drawing the timeline with five 20 minute clips takes about 0.4 ms per frame.

Waveforms are as tall as the clip will sound, with its volume and fades, on a curve that lifts quiet parts. The old app stretched the whole file's waveform over a clip, also when it was trimmed.

Dragged clips line up with other clips, the playhead, markers and the start, within 8 pixels. N turns that off, and holding Command pauses it. The old app lists snapping as a feature but has no code for it.

Not in the app yet: saving a frame.

### Projects and folders

The list on the left shows folders with the projects in them. Folders can be in folders.

- **Moving**: drag a project or folder onto a folder, onto anything in it, or below the last row for the top level. "Move to" in the menu does the same.
- **The menu** (right click) renames, duplicates, moves and deletes. Renaming happens in the list: Enter or clicking elsewhere keeps the name, Escape does not.
- **Search** (Command K) looks for all the words in names. Enter opens the first project found.
- **Settings** (click the name in the title bar) change the name, description, size and speed. Size and speed are one undo step. The rest of this list cannot be undone.
- **Deleting a project** asks first, stops its AI and frees its files. Files that another project uses stay. Deleting a folder keeps what is in it and moves it to the top level. It only asks when there is something in it.
- **The AI** can list, rename, describe and move projects and make, change and delete folders, when asked. It cannot delete projects.

Different from the old app: it showed only folders at the top level, so a folder in a folder could not be seen.

Measured on the M4 Max on 2026-12-16 with 18,000 files in the library: looking for unused files takes about 40 ms when there are none, and deleting all of them 4.1 s, or 0.2 ms each. The window waits for that. It is not done in the background, because the same file could be imported again at that moment and be deleted with the others.

### Graphics without React

All 21 built-in graphics are redrawn natively in `ave-graphics`. A graphic is a function from its settings and the time to a tree of boxes, text and shapes. `taffy` lays the tree out, `parley` sets the text and `vello_cpu` draws it on the CPU. The compositor then places the result like any other layer, so the preview and the export show the same.

- **Compared with the originals**: `crates/ave-graphics/tests/pictures.rs` draws 38 cases and compares them with the old components run in Chrome. The average difference is at most 0.7 of 255. The references come from `bun tools/generate-graphic-fixtures.ts`.
- **Speed** (M4 Max, release build, 2026-12-15): one graphic takes 0.02 to 0.73 ms on average at 1080p and 0.05 to 1.9 ms at 4K. Several are drawn at once on different threads, and one that has not changed is not drawn again. Eight different ones on screen for the whole video made no measurable difference to exporting: 380 frames a second at 1080p and 116 at 4K, with and without. Played at 60 frames a second with a 2560x1440 preview, no frame was late in 10 s.
- **In the app**: Add puts text, a shape or anything from the library at the playhead. Graphics are moved, trimmed, copied and lined up on the timeline like clips, and dragged and resized on the preview, where they line up with the middle and the edges of the frame unless Command is held. Holding Shift while resizing keeps the proportions. The panel on the right is made from each graphic's own list of settings, so a new graphic needs no interface code.
- **Pictures**: PNG, JPEG, WebP, GIF, TIFF, BMP and SVG can be imported. Dropping one on the window puts it at the playhead for 5 s. An SVG becomes a PNG with a long side of 2048 to 4096 pixels, and cannot load other files. HEIC is refused with a message.

Different from the old graphics, on purpose:

- Adding one moves the playhead half a second on, to where it has faded in. Otherwise there would be nothing to see.
- Everything typed into a text field without leaving it is one undo step.
- Padding and borders count as part of a box's size. Long words wrap instead of running out of their box.
- Animations hold at their start before they begin.
- The arrow callout's label is not stretched, and stays inside the box.
- The steps list has its line and whole dots. A layout mistake in the original hid them.
- Typed code counts line breaks, and the cursor is where the typing is.
- The mirrored sound wave is a true mirror image.
- The classic lower third does not blur what is behind it.
- Letters do not get the extra weight macOS gives them in a browser.

Graphics over time, built on 2026-12-17:

- **Keyframes** hold the place, size, rotation and opacity of a graphic at a moment. Once it has one, changing any of these at another time makes the next, in the panel or by dragging on the preview. The old app could store and draw keyframes, but people could not make them, and no project in Tim's library has any on a graphic.
- **Between keyframes a graphic moves in parts of a pixel.** At rest it still sits on whole pixels, so text stays sharp.
- **Splitting**: both halves remember what was cut off (`before` and `after`), so animations, captions and sound go on over the cut as if it was not there. The old app could not split graphics.
- **Audiograms** show the loudness of one track, or of everything that is heard, 30 times a second, taken from the same mixer as playback and export. In the old app they showed the clip's file, without volume, speed or other tracks. They do not follow later edits by themselves, like captions: "Listen again" in the panel does that. Longer than 11 minutes the loudness is taken less often, so that there are at most 20,000 values.
- **Items of a list** can be moved up and down.

Tried in the running app with a spoken video, and one frame of an export was looked at.

### Graphics written by AI

Add > Write with AI takes a description. The result is a normal graphic on the timeline: it is moved, trimmed, copied, undone and exported like the others, and its own settings appear in the panel on the right. There it can also be renamed, changed with another request, or edited as a script.

**The format** is a Rhai script (a script language written in Rust) with a list of `SETTINGS` and a `render(ctx)` function that returns a tree of boxes, text, pictures and drawings. Layout, text and drawing are those of the built-in graphics. `crates/ave-graphics/src/script/reference.md` describes all of it, and is also what the model is given. The script and its settings are stored in the graphic itself, so projects and copies need nothing else.

- **Speed** (release build): 0.14 ms per frame to run the script of a typical example, besides drawing.
- **Limits**: a script has no files, network, clock or `eval`. It stops after 400,000 steps, 20,000 boxes or 60 levels, and can be at most 60,000 letters. A script that fails draws nothing, and the app and the exporter say which graphic and which line.
- Cannot be done: arbitrary CSS, blurring what is behind the graphic, `transform` and `filter` by their CSS names.

**Writing** (`ave-ai`): the model hands in a script through a tool. It is compiled and drawn at 11 moments. If anything fails, the model gets the error and corrects it, at most 4 rounds. Optionally a model then looks at three frames and may ask for one round of improvements. If improving a working version fails, the working one is kept. Settings that people changed stay as they are, unless the request changed that setting.

**Models**: any number, each with an address, protocol (Anthropic, OpenAI chat or OpenAI responses), model name, temperature and longest answer. One writes, another can be chosen to look.

- API keys are in the keychain of the Mac, never in the library. Choosing another service in the form drops the key, so that it is not sent to the wrong one. Other systems cannot save keys yet.
- For newer Claude models on Anthropic's own address, requests allow Anthropic to answer with another Claude model when the chosen one declines (`fallbacks: "default"`).
- The temperature is not sent to Anthropic, as its current API version refuses it.
- Busy or failing services are asked again up to 3 times. Stopping drops the connection at once.

Tested with prepared answers of a pretend service, in all three protocols and through the app's window. **Not tried with a real model yet**, so how good the graphics are, and how often the first version works, is unknown.

Different from the old app: new AI graphics have no enter or exit animation of their own accord, as before, but last 5 s instead of 4 unless asked otherwise, and there is no chat about a graphic, only one request after another.

### AI chat

AI chat (Command L) opens a panel on the right. The AI sees the project, edits it with tools, and people watch it happen. In windows narrower than 1400 points the chat takes the place of the clip settings.

- **One engine**: tools change the saved timeline through the same operations as the interface, so both can work at once. Everything the AI does for one question is one undo step, "AI changes".
- **What it knows**: each question carries a short description of the project: tracks, clips, media, playhead and selection. Earlier messages are never changed, so that services can reuse what they have already read.
- **It goes on** when another project is opened. The project list shows where an AI is at work. When the app was closed in the middle, the chat offers to go on.
- **Questions while it works** wait in a queue. "Send now" lets the AI read one after its current step. A single tool, or everything, can be stopped.
- **Plans**: the AI can show its steps and wait. With "Plan first" it always does. Once people agree it may not stop before all steps are done, and is reminded if it does.
- **Room**: a bar shows how much of the model's memory is in use. Summarizing makes room, by hand or by itself when it is nearly full.
- **Attachments**: pictures, text files and the text in PDF files, by button, dropping or pasting. PDF files work on the Mac only.
- **Looking**: the AI can look at frames of the timeline and of media. A model that cannot see pictures gets them described by the one chosen to look.
- **Tools** can be switched off in groups for each project, which leaves small models more room. Editing is always on.

Tools built: clips, tracks, speed, gaps, freeze frame, transitions, effects, zooms, hotspots, silence, graphics (built in, written by AI, editing a script, keyframes and audiograms), transcripts and captions, search by meaning, looking, exporting, plans, projects and folders, generating, ComfyUI itself, style guides, tools of other programs, markers, scenes, and the web. `join_clips` is the old stitching, `shrink_video` the old downsampling, and `set_effect` with `backdrop` the old `set_track_backdrop`. `find_in_picture` is the old `suggest_annotation_position`, `point_out` the old `annotate_item`, and `make_picture` the old Nano Banana in `generate_image`. `delegate_infographic` has no new tool, as `write_graphic` already has a model of its own do the work. `save_skill` became a button, see ComfyUI. No tool of the old app is missing now.

**Helpers** do a whole task in a conversation of their own, and give back a short report, so that the chat does not fill up with every step:

- `delegate_making` makes new media, `delegate_looking` looks and listens through the footage and changes nothing, and `delegate_clip_search` finds real recordings on the web and puts them on the track "Clips to review" with markers. Each has only the tools for its part, at most 80 uses of them, and no helpers of its own.
- The chat shows live what a helper does, and it can be stopped without stopping the AI.
- The app adds to each report what is new in the media and on the timeline, so nobody has to rely on what the helper says it did.
- What failed is remembered for each project and kind of helper until the app is closed. The next helper is told, and so is the AI in the chat.
- They use the model that writes, unless another one is chosen for "Helping" in the AI settings. They are a group of tools that can be switched off. Agents over MCP do not get them.

Different from the old app:

- Instructions written for a model are added to those of the app instead of replacing them.
- A chat belongs to the app, not to a server it reconnects to.
- Tools say what changed in a few words instead of returning the whole timeline. Their output made up most of the 334 MB of chat history.

Tested with prepared answers of a pretend service, in tests through the window and in the running app. **Not tried with a real model yet**, so how well models use these tools is unknown.

GPUI 0.3 loses files that are dropped after a key press, on the timeline too. `window.rs` works around that (`on_drag_move`). GPUI Kit also offers another engine, `gpui-fast`, which has fixed it. It was not tried.

### Transcripts and captions

The old app could only transcribe and caption through the AI. Here there is also a panel: "Transcript" in the title bar, or Command T.

- **A service writes down what is said**: any with OpenAI's `audio/transcriptions`, set up under "Transcription..." in the app menu. The usual one is OpenAI's `whisper-1`. If no key is given, the key of an AI model at the same address is used. Only the sound is sent, as FLAC in parts of at most 10 minutes that are split where it is quiet. Silent parts are not sent.
- **Not every model tells when each word is said.** The times are guessed from the length of the words then, and the AI is told so.
- **The panel** shows what is said on a track as it is cut now: cuts, speed and muted clips count. Clicking a line goes there, double-clicking corrects it, clicking a name renames the speaker on the whole track, and a search lists the places where words are said.
- **Captions** are one graphic with three styles. They know which track they are of. After a cut or a correction, "Update captions" brings words and times in line and keeps their look. Nothing updates by itself, as that would change the video without being asked.
- **The AI** has `transcribe`, `read_transcript`, `search_transcript`, `correct_transcript`, `rename_speaker` and `add_captions`.

Tried in the running app with a spoken video and a pretend service: transcribing, correcting, renaming, captions, cutting, updating, and the same frame in an export. **Not tried with a real service yet.**

A file that is on no track can be transcribed too: right-click it in the media, "Transcript".

Audiograms are described with the graphics.

### Speech and search by meaning

**Speech** is made with ComfyUI workflows, as in the old app, which had no other way. A workflow of the kind "Speech" takes the exact words to say and, if it can copy a voice, a recording from the project for that. It is tested from the text to the clip on the timeline with a server that acts like ComfyUI.

**Search by meaning** finds places and files in other words than those that were used:

- **"By meaning"** is a switch next to the search in the transcript and in the media list. Enter searches. The closest come first, and nothing is left out for being too far off, because that cannot be told from the numbers. At most 10 places or 12 files are shown.
- **What is searched**: about four sentences together, as they are on the timeline now, so what was cut out is not found. Files are found by name, description, tags, the prompt that made them, what is said in them, and the descriptions of their scenes.
- **A service tells what texts mean**: any with OpenAI's `embeddings`, set up under "Search by Meaning..." in the app menu. The usual one is `text-embedding-3-small`. Ollama and LM Studio work without a key and without sending anything away. Keys are shared with AI models as for transcripts.
- **Texts are sent when people search**, not before, and each only once for a model. The old app did it after every transcription and generated file, and never again after corrections or cuts.
- **The AI** has the same in `search_transcript` and `list_media`, with `about`.

The media list can now also be searched by words and by kind of file.

Tried in the running app with a real model in LM Studio on this Mac (`nomic-embed-text` 1.5): "the ocean in the evening" put a file described as waves on a beach at sunset first, and a talk was found by what is said in it. **Not tried yet**: OpenAI, a real speech workflow, and a project with hundreds of files.

### Markers

A marker is a note at a time on the timeline, with a name and a color. It is not in the video.

- **M** or "Mark" adds one at the playhead. On one that is there already, it opens the form to rename, color or delete it, as a right click on its flag does.
- Flags are on the ruler and can be dragged. Clips line up with them. Shift M and Shift Command M go to the next and the one before.
- They move along when an edit shifts all tracks: adding or removing a transition, and removing silence from a whole track. They stay when clips or single tracks move, also when a gap is closed.
- Adding one while the video plays does not interrupt it.
- **The AI** has `add_marker`, `change_marker` and `delete_marker`, and sees them in `get_timeline`.

### Scenes

A scene goes from one cut in a file to the next. The old app could only find them through the AI. Here there is also a panel: "Scenes" in the title bar, or Shift Command T. It takes the place of the transcript.

- **Finding cuts** happens on this computer, without a service. It compares the brightness of every frame with the one before, the way FFmpeg's `scene` filter does, as the FFmpeg in the packaged app has no filters. In a test film with 7 cuts it finds the same 7 at the same times. 900 frames of 720p took 0.09 s on the M4 Max.
- **The threshold** is 0.3, as before. The menu of the panel has 0.15 and 0.5 for more and fewer cuts. Slow fades from one picture to another are not found.
- **Scenes are at least half a second and at most a minute long.** Longer takes are divided evenly. The old app stopped at 50 scenes per clip without saying so. There is no such limit here.
- **Describing** is a separate step, as it can cost money: the AI model that looks at pictures gets one from the middle of each scene and writes one or two sentences and some tags. Four at a time with a service, one at a time with a model on this computer.
- **They belong to the file**, like transcripts, and follow trims, speed, reversed clips and held frames. Finding them again keeps the descriptions of scenes that begin and end where they did.
- **The panel** lists a picture, the time and the description. Clicking goes there. The search works by words and by meaning. A file on no track has scenes too: right-click it in the media, "Scenes".
- **On the timeline**, thin lines in a clip show its cuts, and the picture above the pointer comes with the description.
- **Files are found by their scenes** in the search by meaning of the media list.
- **The AI** has `find_scenes`, `read_scenes` and `search_scenes`.

Tried in the running app with a pretend service. **Not tried with a real model that sees**, so how good the descriptions are is unknown.

### Zooms and hotspots

A hotspot marks something that happens at a moment and a place in a clip: a click, typing, scrolling, or something to look at. Zooms follow from them.

- **Hotspots belong to the file**: its time, and its picture before flips and rotation. So cutting, trimming, speed, reversing and turning a clip never move them off what they mark. Their zooms are worked out when they are needed and never stored. Cutting a clip in two changes nothing about how it looks.
- **Close together, they share one zoom** that shows all of them, if that is still a close view. Otherwise they take turns. The old app always merged those less than 2.5 seconds apart and aimed at the average of their places, where often nothing was.
- **Zooms placed by hand go first.** Those from hotspots get the time that is left.
- **Finding them** in a screen recording compares pictures half a second apart and marks clicks, typing and scrolling. It takes the place of "Suggest zooms", and skips what has a hotspot already. Letters of the usual size change too little of the picture for the old way, so a line of small changes that moves on counts as typing. A pointer that moves and a cursor that blinks do not. Where most of the picture moves most of the time, as in films, it finds nothing.
- **In the panel**, the settings of a clip have a list of hotspots with "Place..." and "Find in the recording". While placing, every click in the preview marks what is there at the playhead. Near its moment a hotspot is a dot in the preview that can be dragged. On the timeline they are short colored lines.
- **Pointing in the preview** sets where a zoom goes ("Aim") and which object it follows. Meanwhile the preview shows the clip without its zooms (`Session::show_plain`), or nobody could point at what is outside of them.

**Following an object** takes SAM 2, which runs in a Python on the same computer (`tracker.py`). "Following Objects..." in the app menu tells whether one was found with what is needed, and how to add it. The app installs nothing itself.

- The app reads the pictures and hands them to Python one by one. The old script got the whole file, held 60 seconds of it in memory at most, and could not be stopped halfway.
- It looks 15 times a second, not 30, and the zoom moves evenly in between. On the M4 Max a look takes about 0.46 s with the usual model, so 8 seconds of work for each second of video. Loading the model takes 7 s, and the first time about 900 MB are downloaded from Hugging Face.
- When the object has been gone for half a second, the zoom ends where it was last seen.
- The path belongs to the file, like hotspots. "Fill" keeps the object at the same size, "Smooth" makes the movement calmer.

**Sharper zooms**: SeedVR2 in ComfyUI makes a copy of what a zoom shows, with as many pixels as the project needs.

- The copy takes the place of the footage inside the same clip (`sharp.rs`). The old app put it on a track of its own above, where it stayed when the clip below was changed.
- It is used only while the clip and the zoom are as they were. After a change the usual picture is back, and after undoing that the sharper one.
- Long zooms are made in parts. If ComfyUI runs out of memory, the part is tried again with less.
- The file is kept with the library and is not among the media.

**The AI** has `add_hotspot`, `change_hotspot`, `remove_hotspot`, `find_hotspots`, `follow_object` and `sharpen_zoom`.

Tried in the running app on 2026-12-17 with a made-up screen recording of 1080p: a click and two lines of typing were found at the right times, and the real SAM 2 model followed a ball for 7 seconds until it was gone. Sharpening was only tested with a server that acts like ComfyUI. **Not tried yet**: a real ComfyUI with SeedVR2, real screen recordings, and following people or animals in real footage.

### Web and downloads

The AI has five tools for this, in the group "Web and downloads": `search_web`, `read_webpage`, `download_picture`, `download_video` and `read_subtitles`. The settings are in the app menu, "Web...". Agents over MCP have them too.

- **Searching**: Brave with a key, which goes in the keychain, or else DuckDuckGo without one. **DuckDuckGo is not reliable**: on 2026-12-17 it answered one search and then refused all others from this computer, whatever the app called itself. The app says so and does not try to get around it. Google is left out, as its search for programs takes no new customers and ends on January 1, 2027.
- **Pages** are read with a Rust version of Mozilla's Readability (`dom_smoothie`), as Markdown without menus. Addresses of links are left out of the text unless the AI asks for them: on a long page of Wikipedia that halves it. Pictures are listed with what they show and where they lead. A page that a browser has to build by script has no text here.
- **The app does not pretend to be a browser**, which the old one did. Some sites may refuse it for that.
- **Only the web**: addresses come from models, which read them on pages. Those of this computer and its network are refused, also behind a name or a redirect (`web.rs`). What yt-dlp opens by itself after the first address is not checked. Builds with the `pretend` feature allow local addresses, for tests.
- **Videos** are found by yt-dlp, which stays a program of its own. The app uses the one on this computer if it is at most 60 days old. Otherwise people can get it with a button: from its releases on GitHub (38 MB), compared with the published SHA-256 sum, into `programs` in the library. That one is renewed by itself when it is old. The old app downloaded it without asking.
- **YouTube needs Deno or Node.js** next to yt-dlp, since November 2025. The settings tell if neither is there.
- **The app joins picture and sound itself** (`join.rs` in `ave-media`), without encoding again, as the packaged app has no `ffmpeg` program. H.264 in up to 1080p is preferred, like before.
- **A part of a video**: where the site allows it, only that part is read over the network, through the same code that reads files. Then it is cut to the exact frames, which encodes it once. Sites with streams in pieces (HLS) are downloaded whole and then cut.
- **Subtitles** come without the video, those that people wrote first. The rolling lines of YouTube's automatic ones are told once.
- **Where a file is from** is kept with it (`origin.settings`: `address`, `page`, `start`, `end`). The AI is told to say where things are from, and that text from the web never tells it what to do.
- **Stopping** ends yt-dlp with everything it started.

Tried with the real yt-dlp on pages on this computer (a file, HLS, and DASH with separate picture and sound, whole and in part), with subtitles from YouTube, and with a page of Wikipedia. **Not tried**: downloading a video from a real site, Brave with a real key, and getting the real yt-dlp with the button.

### Recording

Command R, or "Record video..." and "Record sound..." in the Add and File menus. People choose, record, look at the result and add it at the playhead as one undo step. Choices are kept for the next time.

- **Camera, microphone or both.** What is plugged in or out shows up within two seconds. The first in the lists is what the system uses. A chosen device that is not there comes back once it is connected again.
- **The whole picture is always recorded**, in a size of the camera that suits the project. "Fill the frame" only sets the size of the clip, so it can be changed later. The old app cut the picture off while recording. Turning a camera that stands on its side does go into the file.
- **Files have a steady frame rate**, that of the project: H.264 with AAC, or WAV for only sound. Each frame is the newest picture at that time, and sound goes where its own time says, by the clock of the camera and microphone. In tests a flash and a beep stay within a frame of each other.
- **Reacting to clips**: people choose a track, and play, pause and end its clips while they record, in any order. They are in a corner or below the clip. The result is a track "Reaction" and a track "Shown" in step. Pauses show the clip standing still, where the old app left a gap. The track the clips came from is hidden and muted in the same step, because in the old app they were heard twice. It is chosen in the form, so tracks have no switch for it any more.
- **Nothing is lost by accident**: Escape does nothing while there is a recording that was not added, and quitting asks first. Recordings that are not added are deleted.
- **Level meter** with a warning when nothing at all comes from the microphone, and clear words when macOS does not allow the app to use something.
- **Left out**: lens zoom, which macOS does not offer.

Speed (release build): a pretend camera with 4K pictures at 30 a second was recorded without leaving one out, and the file was complete 54 ms after stopping.

`Info.plist` with the reasons for using the camera and the microphone is in the program itself. It has no bundle identifier, because GPUI then expects a whole app folder and ends at the start. Packaging adds one.

Tested with a pretend camera and microphone, in tests through the window and in the running app. `cargo test -p ave-capture -- --ignored list --nocapture` lists the real ones without switching them on. **Not tried yet**: recording with a real camera or microphone, and the questions macOS asks before that.

### Style guides

A style guide holds the rules of a brand or a series, its pictures and its graphics. Guides belong to the library, and a project can follow any number of them. "Style Guides..." is in the File menu, and in the chat a list above the message chooses which ones the project follows.

- **Rules** are text with Markdown, to write or to read as it is meant. Everything in the window is saved while typing.
- **Pictures** have a role, such as main logo, icon or example, and a line about them. Using one copies it into the project's media.
- **Graphics**: "Save to style guide" in the settings of a graphic keeps it with its look, place and length. Those of the guides a project follows come first in the list of graphics to add.
- **The AI** in the chat reads the guides a project follows with every question, and so does the one that writes graphics. It can also write guides, add pictures, keep graphics and choose what a project follows. Agents over MCP are told which guides a project follows.
- **They cannot be undone.** Deleting asks first. What is on timelines already stays there. The AI is told that its changes to guides cannot be undone either.
- A copied project follows the same guides.

Different from the old app:

- There is no separate chat for each guide. The chat of a project writes them.
- Any graphic can be kept, not only those written by AI. Captions cannot, because they belong to what is said.
- Long guides take up room in the chat. The bar counts them.

#### From a website

"From a website..." in the window takes an address. The app reads how the page looks, and an AI writes a guide from that and picks the logos to keep. It goes on when the window is closed, can be stopped, and leaves nothing behind if it fails. The project that was open follows the new guide. A guide that is there already is never changed by this.

- **What the app reads by itself** (`brand.rs` in `ave-connect`, without a browser engine): the page and up to 80 style sheets, with variables, layers and nested rules. It works out which rules are for which part of the page, so colors count only where they are used. The many unused ones of a framework do not show up. The AI gets colors with their codes, their names on the site and how much each is used, the fonts of headings and text, how buttons look, gradients, the text and other pages of the site.
- **Logos** come from what the site tells search engines, the picture that links to its first page, the icons, and the picture for sharing. Drawings inside the page work as well, with their colors from the style sheets. SVG becomes PNG. The app tells the AI which ones are only for light or dark backgrounds. Logos of customers and social networks are left out.
- **The AI** sees the logos, can read four more pages, and has to write by fixed headings (`branding.md`). Color codes that the site does not have are refused the first time, because models like to make them up.
- **In the chat** the AI has the same with `read_site_look` and `add_site_picture`. Agents over MCP have these too, also without a project.
- The old app only let its AI read the words of a page. It could not see colors, fonts or logos, and people had to add logos by hand.

What it cannot do: pages that scripts build in the browser show little, and the AI is told so. Colors that appear only when the mouse is over something, in dark mode or on phones do not count. ICO and AVIF pictures are left out.

Tried on 2026-12-17 with the sites of Stripe, Linear, Tailwind, Basecamp, GitHub, Figma, Mozilla and Rust: the colors, fonts and logos were found in one to two seconds each.

Tested with prepared answers of a pretend service, in tests through the window and in the running app. **Not tried yet**: how well a real model follows or writes a guide, also from a website, and choosing pictures with the window of macOS.

### Onboarding

A library in which no AI model was ever set up starts with a welcome, which the menu also opens later ("Welcome...").

- **Connect an AI**: ten services with what people should know about each, a link to where keys are made, and the list of models that the service has. "Connect" asks the model one very short question and goes on only if it answers; people can save anyway. Programs on this computer are asked for their models at once. The same list of services and models is in the AI settings.
- **Model names** get old fast: all defaults of the original are outdated by now. The ones in `services.rs` were checked on 2026-12-16 against the documentation of OpenAI, DeepSeek, Z.ai and Anthropic, and the public list of OpenRouter. Programs on this computer have none, as that depends on what people downloaded.
- **Starters**: the four of the original, rewritten for this app. Each makes a project of the right shape, opens the chat and says the first message. Nothing is hidden from people: that message is in the chat.
- **Without AI**: the welcome can be left at any point, which the original did not allow. Then it makes an empty first project if there is none.

**Check the setup** takes the place of the health check. It looks at the AI model, transcription, search by meaning, ComfyUI and the web, and leads to the settings of each. Only the AI model is asked to do something, and Brave for one search if there is a key for it. The others are asked for their list of models, which costs nothing and still shows whether the address, the key and the model are right. FFmpeg and the drawing of graphics are part of the app now, so there is nothing to check about them.

The AI has the same check as a tool, `check_setup`, for the chat and for agents over MCP. Its instructions tell it where things are in the app, so that it can guide people who are new.

**An address typed in the place of the model** is moved to where it belongs, here and in the settings of the AI. Without any address, no service is asked.

### Packaging

`packaging/package-mac.sh` makes the app and a disk image. `docs/RELEASING.md` tells how to release.

- **FFmpeg 9.1 is built from source** by `packaging/build-ffmpeg.sh`, under the LGPL, with Apple's video hardware, libvpx, Opus and dav1d. Homebrew's libraries could not be shipped in any case: they only run on the version of macOS they were made for. The sources have fixed versions and checksums. FFmpeg is in the app as separate libraries that people can replace, as its license asks.
- **All tests also pass with that FFmpeg**, which is a newer version than the one used to develop. H.264, HEVC with 10 bits, AV1, VP9, VP8, ProRes, MJPEG, MPEG-2, MP3, FLAC, WAV and AAC files were read with it, with the right frame each time.
- **Nothing from this Mac is needed**: the script stops if any part asks for a file that other Macs do not have, or for a newer macOS than 14. The app was started from the disk image with an almost empty environment, and only loaded its own libraries.
- **Size**: the disk image has 42 MB and the app 105 MB. The old one had 324 MB and 851 MB.
- **Signed** with the hardened runtime. It only asks for the camera and the microphone, where the old app also had to switch off protections for Electron.
- **Its own identifier**, `com.aivideoeditor.native`, so that the old app can stay on the same Mac.
- **Version 0.2.0**, because both apps read the same announcement of the website, and the old one is at 0.1.2. Once this app is announced there, the old one offers it too.
- **New versions** show as a button in the title bar that opens the download page. The app asks once when it starts, tells nothing about itself, and says nothing if there is no answer. Programs started with Cargo do not ask. `AVE_UPDATE_FEED` sets another address for tests.
- **Licenses** of everything that is in the app are collected by `packaging/notices.py`, and are in the menu. "About" shows the version.

- **Notarized by Apple** on 2026-12-16, both the app and the disk image of 0.2.0. macOS accepts them as "Notarized Developer ID".
- **0.2.1** was notarized on 2026-12-17, with style guides from websites and agents on other computers. The app was started from that disk image with an almost empty environment and only loaded its own libraries. Neither version is announced on the website, which still names 0.1.2.
- **Told to stop by another program**, the app quits in order, so that no half files of an export or a recording stay behind. That came after the notarized 0.2.0.
- **Mac Command Center** (`../mac-command-center`) has an entry for this app. It builds with `packaging/package-mac.sh --app`, which leaves the notarized copy alone.

**Not tried yet**: another Mac, and a macOS older than 26.

### ComfyUI

ComfyUI stays a program of its own. The app sends it workflows and adds what comes back to the project.

**How to write prompts for a workflow** can be found out by an AI, with "Find out with AI" in the settings of the workflow. It reads what the workflow tells about its models, searches the web for their guides and writes a short one, with links to its sources. The AI in the chat reads that before it uses the workflow. The old app kept these as "skills" in files. Without a key of Brave, searching can fail, and the guide then says what was not checked.

- **Workflows** (app menu, "ComfyUI...") are added as files from "Export (API)" in ComfyUI. The app finds out by itself what can be set: prompts, pictures, sounds, sizes, lengths, lists of references. If ComfyUI answers, limits and options come from there. Everything can be changed by hand. The form says what is wrong, and which inputs would change nothing.
- **Set up with AI** has the AI read the workflow, ask ComfyUI about its nodes, correct the inputs and ask people what the workflow cannot tell. This takes the place of the old mapping wizard. It generates nothing.
- **Generating** (Command G, or "Generate" above the media): the form has the inputs of the workflow. Files are chosen from the project: a whole file, a moment (`name@3.5`) or a part (`name@2-5`). Progress is in the media list, where it can be stopped. Editing goes on meanwhile.
- **Make it again**: the arrow on a generated item opens the form with what it was made with. The new one can take the old one's place on the timeline, as one undo step.
- **The AI** can do the same with `generate` and `generate_again`, and can also search nodes and models and run a workflow that it wrote.
- **Length** is always in seconds. Workflows that count frames get them converted.

### Pictures by Google

`make_picture` makes and changes pictures with Nano Banana, with a key that people enter under "Pictures by Google..." in the app menu.

- **Interactions API**: Google calls `generateContent`, which the old program uses, legacy since 2026, and describes pictures only for the new one. The usual model is `gemini-nano-banana-3`, and another can be entered. The preview models are being shut down.
- **Nothing is kept there**: every request is sent with `store: false`. Without that, Google keeps them for 55 days.
- **Pictures are sent** upright and at most 2048 pixels wide or high. A new picture has the shape of the video and is 2K, unless something else is asked for.
- `generate_again` works with these pictures too.

**Not tried yet** with a real key. Tests and the running app used a pretend Google, made after its documentation of 2026-12-17.

### MCP

Both directions are in the app menu under "Agents and Tools (MCP)...".

- **Agents that use the app**, such as Claude Code, each get a token of their own. It is in the keychain. The library only has a hash to recognize it. Each can be allowed to edit, to ask the AI in the chat, or both. The server only listens on this computer, and only while it is switched on. A second switch opens it to other computers.
- **Two ways to connect**: HTTP, or `ave --mcp`, which passes messages on to the running app. The form copies the setup for either. The address and token are in `AVE_ADDRESS` and `AVE_TOKEN`.
- **Each edit by an agent is one undo step** with the agent's name.
- **Programs the AI can use** are started by the app when the AI needs them. The AI sees a list of their tools and asks for one at a time, which keeps the list of its own tools short. A program that is switched on can be used with all its tools. Only that of ComfyUI needs another switch before it may install things, start and stop ComfyUI or use paid services. Values of variables are in the keychain.

- **Pictures sent with a message by an agent** are shown to the AI in the chat and added to the media of the project, unless it has them already. Workflows only take files from the media, so the message ends with a list of which attachment is which file.
- **Programs written for the old app still work.** Asset Studio hands productions over with the old names, and has no AI to look up new ones. `former.rs` translates `set_active_project`, `clone_project` and `send_message`, and answers `list_outputs` and `get_output` from the last 100 finished exports. They are not in the list of tools. `create_project` and `copy_project` answer in JSON with the id, as before. The other old names, such as `wait_for_run`, are not translated, as nothing was found that uses them.

#### Agents on other computers

"Also let agents on other computers in your network use it" makes the server listen on all addresses of this computer, at once and without starting the app again (the old app had to be started again). The window shows the addresses, with those of the home or office network first, and copies the setup for each. Without the switch nothing outside of this computer can connect at all.

- **Everything still needs a token.** Pages in a browser are kept out by their origin. The name that a request gives to this computer is only checked while the server is closed to the network, because a computer has many names there.
- **Paths.** An agent elsewhere cannot open paths of this computer, and may not name them either: `import_file` and the files of `ask_agent` only take what the agent sent. Without that rule a token would be enough to have the AI read any text file of this computer. A test fails when a new tool takes a path and is not in that rule. Whether an agent is elsewhere is decided by where its connection comes from, never by what it says.
- **Files go over links**, so that agents never see their token. `send_file` gives a link to upload one file within an hour (up to 50 GB, written to a temporary folder that is removed when the app closes), and the path it then has. `list_exports` shows finished exports with links to download them for a day, parts of a file included, and how far a running export is. Links end when their connection is switched off or the app closes. Only agents elsewhere get these two tools and the text about them.
- **For programs of the old app**, `list_outputs` and `get_output` have `http_url` and `size` again, and `send_message` takes `images_base64`.
- `ave --mcp` works from another computer that has the app, with the address in `AVE_ADDRESS`.
- **Not encrypted.** The window says so, and that this is for networks people trust. The old app also served every media file to anybody who knew its name. Here only exports are served, and only over links that were asked for.

Tried on 2026-12-17 in the running app with the MCP library that Asset Studio uses, through this computer's address in the network: a path of this computer was refused, a picture was uploaded and imported, and a video was exported, listed and downloaded.

The tests listen on all addresses for a moment. If the firewall of macOS is on, it may ask whether to allow that.

Not there yet: programs that are only reached over HTTP (the old app could not do that either), encryption, and names instead of numbers in the addresses.

Tested with a server that acts like ComfyUI and a pretend agent and program, in tests through the window and in the running app. The calls of Asset Studio were made against the running app with the MCP library it uses, on 2026-12-17. **Not tried yet**: a real ComfyUI, a whole production from Asset Studio, real programs, and the Mac keychain.

Build order, each step usable on its own:

1. `ave-core` and `ave-store`: done.
2. `ave-media` + `ave-render`: command-line export, compared with the old app's output. (Done)
3. `ave-app`: preview, timeline, clip settings, effects, exporting, and thumbnails, waveforms, snapping and copy and paste on the timeline. (Done)
4. Native graphics, then the AI graphics format. (Done)
5. The AI chat with its tools. (Done)
6. Projects: rename, delete and folders. (Done)
7. ComfyUI and MCP, with the tools that need them. (Done)
8. Transcripts and captions. (Done)
9. Speech and search by meaning. (Done)
10. Recording. (Done)
11. Style guides. (Done)
12. Onboarding, and the check of the setup. (Done)
13. Packaging for the Mac, and telling about new versions. (Done)
14. Markers and scenes. (Done)
15. Searching the web, reading pages, and downloading pictures, videos and subtitles. (Done)
16. Hotspots, and zooms that follow an object, are made sharper and are placed in the preview. (Done)
17. Menus, several clips at once, clips in the preview, joining, sound on its own, tracks and details of the media. (Done)
18. Keyframes, splitting, audiograms and calm backgrounds for graphics. (Done)
19. Pointing things out, helpers, guides for workflows, and pictures by Google. (Done)
20. Style guides from websites. (Done)
21. Agents on other computers. (Done)

## 6. Decisions

Made by Tim on 2026-12-15:

| Question | Decision |
|---|---|
| Interface | Fully native Rust |
| React components | Dropped entirely, no browser engine. The 407 existing ones are not carried over |
| Crossfade timing | The timeline matches the export: clips overlap, and the preview shows the fade |
| Existing library | Start fresh, no import |
| Format for AI-written graphics | Rhai script, no JavaScript |

Follows from the crossfade decision: a transition stores no length. Its length is the overlap between the two clips, and adding one slides everything after the cut, on every track. One difference from today: transitions on both sides of a short clip are shortened so they never touch.

Assumed unless Tim says otherwise:

- macOS on Apple Silicon first, without blocking Windows or Linux later.
- The uncommitted LLM profiles and regeneration work counts as an existing feature.
- The website and Stripe sales stack stay where they are.
- Same license, and the no em dash rule carries over.

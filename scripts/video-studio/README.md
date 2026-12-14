# Video Studio

`laststand-video-studio` is an npm workspace for turning articles that a person has selected into source-backed, reviewable video projects. The CocosTennis project has three episode manifests covering its six articles. Scene order, narration, captions, timing, and article citations live in those manifests.

The implemented local pipeline validates the project, synthesizes narration with `sherpa-onnx-node` and the cached MeloTTS Chinese/English model, renders scene PNGs with Remotion, and runs media QC with FFmpeg/ffprobe. Preview and final files, WAVs, and renderer working files stay under `.cache/video-studio/`, which is ignored by Git. Approval records bind to the current source, manifest, and media digests.

## Requirements and commands

Use Node.js 22.16 or newer, install the repository npm workspaces, and make `ffmpeg` and `ffprobe` available on `PATH` for QC. The local model must already exist at `.cache/video-studio/models/unpack/vits-melo-tts-zh_en/` (or `.cache/video-studio/models/vits-melo-tts-zh_en/`); the tool does not download model files.

```sh
npm test
./node_modules/.bin/video-studio project validate cocostennis
./node_modules/.bin/video-studio episode preview cocostennis episode-01
```

Watch and listen to the generated preview before approving it. Approval and final rendering are explicit local steps:

```sh
./node_modules/.bin/video-studio episode approve cocostennis episode-01 --reviewer "NAME"
./node_modules/.bin/video-studio episode render cocostennis episode-01 --quality final
```

A final render is still a local artifact; this CLI does not publish it. If source text, narration, captions, scene timing, or referenced media changes, the existing approval becomes stale and the episode must be previewed and reviewed again.

## Current CocosTennis asset status

Episode 01 has a local deck and five verified `slide-NN-export.png` files. Restore them at the paths in `assets.json` before rendering on another machine. The remaining two episodes have 12 planned assets. `project validate` checks the manifest and any local files present; `episode preview` requires all local media for that episode. A `local` asset has hashes and a null Drive ID; `ready` requires a real Drive ID.

## Directing a scene

Use `transition: "cut"`, `"wipe"` or `"dissolve"` on the incoming scene. Only the picture overlaps: the last frame of the previous scene holds for at most half a second. Narration and captions keep their original timings. Use a newline in caption text to choose a line break.

Without `visual.shots`, the page fills the frame. For a directed scene, set `screenText` to the chapter label and add shots in ascending order. The first `startMs` is zero; each shot ends at the next start or scene end. Use frame-aligned times (multiples of 100 ms at 30 fps). Each shot has a `title`, optional `note`, and one visual:

- `crop: [left, top, width, height]` in exported PNG pixels.
- `steps: ["Input", "Process", "Output"]` for two to four staggered labels.
- `court: true` for the illustrated CocosTennis rally.
- `gif` with `path` relative to the project source root and `sha256`. Keep the GIF beside a configured article. Optional `trimMs` skips the opening, `rotate` accepts ±90 degrees, and `focus: [x, y]` zooms into a point in percent. See episode 01 for working examples.

Set episode-level `music: "soft-pulse"` for a generated instrumental bed, or omit it for voice only. The mixed PCM track is normalized in two passes to target −16 LUFS before AAC encoding. All generated media stay in the ignored cache.

## Editing projects and assets

Each project lives under `video-projects/<project>/`. `project.json` lists selected source articles, episode IDs, output dimensions, and duration targets. Episode manifests in `episodes/` define scene order, purpose, on-screen text, narration, captions, duration, transition, visual asset key, and source references.

For factual scenes, every `sourceRefs` entry must point to a path listed for that episode in `project.json`. `heading` must match an article section heading; if the article has no Markdown section headings, its front-matter title can be used. `claimText` must appear verbatim in the referenced section, and `sourceSha256` must match the current complete source file. After changing a source article, refresh its hashes and rerun validation. Label demonstration scenes explicitly; a proposed plan or illustrative demo is not evidence that a feature shipped.

`assets.json` is a lightweight ledger. Do not mark an asset `ready` until its file, MIME type, byte size, SHA-256, and PPTX revision relationship have been checked. A PNG export records its slide index and the SHA-256 of the PPTX revision it came from. If the PPTX changes, regenerate affected PNGs and update the recorded hashes before accepting them.

PPTX authoring/export and Google Drive upload/download are not implemented yet. The manifest reserves `driveFileId` for the later explicit Drive integration. Until then, manually place working media under `.cache/video-studio/<project>/<episode>/` and keep only manifests and verified metadata in Git. The CLI also has no video-platform login, submission, or scheduling commands; a person decides whether and where to submit a reviewed final render.

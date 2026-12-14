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

Author and export the PPTX manually. Put working media under `.cache/video-studio/<project>/<episode>/`. The CLI has no video-platform login, submission, or scheduling commands.

## Backing up and restoring media with Google Drive

Only `assets push` and `assets pull` transfer media. You can see the selection without configuring Google, opening a browser or writing any files.

```sh
./node_modules/.bin/video-studio assets push cocostennis episode-01 --dry-run
```

On macOS, enable the Drive API in your Google Cloud project and [create a Desktop app OAuth client](https://developers.google.com/workspace/drive/api/quickstart/nodejs). If the consent screen is in testing, add your own account as a test user. Save the downloaded JSON outside Git at `~/.config/laststand-video-studio/client.json` with mode 600, or point `VIDEO_STUDIO_GOOGLE_CLIENT_FILE` to its location. Use the same Google application and account on each machine. The browser grants only `drive.file`. The refresh token goes to macOS Keychain.

```sh
./node_modules/.bin/video-studio drive auth
./node_modules/.bin/video-studio assets push cocostennis episode-01
```

The CLI selects registered media, current scene narration and current QC-passing preview/final files. It skips planned media, old takes and scratch renders. Article GIFs remain in the article directory. Review the selection whenever you change a manifest.

Each verified file gets an entry in `video-projects/<project>/drive/<episode>.json`. Commit this small ledger with your project changes. It is separate from `assets.json` so a backup does not invalidate an approved render. Media live under `LastStand Video Studio/<project>/<episode>/<category>` in Drive. New content gets a new key. Older versions stay on Drive and their references remain in Git history if committed. Keep the session files under `.cache/video-studio/drive-sessions/` private.

If a transfer fails, run the same command again. Uploads probe the saved session or find an existing object by key. A conflicting or ambiguous file stops the operation. The CLI serializes transfers for the same local user across worktrees. All projects share one Drive root, so avoid running transfers from different computers at the same time.

#### Continue on another Mac

Before leaving the current Mac, back up each episode's selected media, commit the resulting Drive ledger with the project changes, and push those commits to your Git remote. A Drive upload without its matching `video-projects/<project>/drive/<episode>.json` ledger in Git cannot be restored by the other Mac.

On the new Mac:

1. Check out the same branch or commit, install the repository workspaces with `npm ci`, and install the local prerequisites listed above.
2. Put a copy of the **same Desktop OAuth client JSON** at `~/.config/laststand-video-studio/client.json`. Download it again from the existing Google Cloud OAuth client or transfer it over a private channel. Keep it outside Git and Drive, and restrict access:

   ```sh
   install -d -m 700 ~/.config/laststand-video-studio
   install -m 600 /private/path/to/client.json ~/.config/laststand-video-studio/client.json
   ```
3. Run `./node_modules/.bin/video-studio drive auth` and sign in with the same Google account. Add that account as a test user in the Cloud project only once. Each Mac has its own macOS Keychain, so authorize each device separately; the refresh token is not stored in the repository or copied with the OAuth client JSON. While the app is in Testing, Google expires this authorization after seven days, so rerun `drive auth` when it expires ([Google policy](https://support.google.com/cloud/answer/15549945)).

4. Check what can be restored, then pull it:

   ```sh
   ./node_modules/.bin/video-studio assets pull cocostennis episode-01 --dry-run
   ./node_modules/.bin/video-studio assets pull cocostennis episode-01
   ```

Review the dry-run list first. If expected files are missing, back them up from the original Mac with `assets push` and commit the resulting ledger before retrying. Pull restores matching files after size and checksum verification. It skips identical files and stops on conflicting local edits; move any conflicting local copies aside before retrying. Narration metadata is rebuilt from the WAVs, and video files are restored for playback.

The TTS model cache, renderer working files, and approval/QC records are local to each Mac. Prepare the TTS model separately on the new Mac. To approve or render there, generate and review a fresh local preview, then approve that version on that Mac.

# Video Studio

`laststand-video-studio` is the repository workspace for turning selected technical articles into reviewable video projects. The current core supports project, episode, source-reference, and asset-manifest validation. It does not generate PPTX files or media, connect to Google Drive, render videos, or submit content to video platforms.

## Requirements and commands

Use Node.js 22.16 or newer and the repository's npm workspace install.

```sh
npm test --workspace laststand-video-studio
./node_modules/.bin/video-studio project validate cocostennis
```

The validator checks project configuration, all configured episode manifests, source paths and headings, exact quoted excerpts, source-file SHA-256 values, scene timing and captions, asset keys, and any media marked ready. A valid project can still contain planned media; the command reports the number of planned assets. For example, `Project cocostennis is valid: 3 episodes, 18 planned assets.` means its metadata and source references validate, while those files still need to be produced.

A broken source excerpt produces a field-level diagnostic such as:

```text
cocostennis/episode-02/scenes[3].sourceRefs[0].claimText: Source excerpt must appear verbatim in the article.
```

## Editing projects

Each project lives under `video-projects/<project>/`. `project.json` lists the selected source articles, episode IDs, output dimensions, and duration target. Episode manifests in `episodes/` define the scene order and carry purpose, on-screen text, narration, captions, duration, transition, visual asset key, and source references.

For factual scenes, keep each `sourceRefs` entry tied to a path listed for that episode in `project.json`. `heading` must match an article section heading; if an article has no Markdown section headings, its front-matter title can be used. `claimText` must be copied verbatim from the referenced heading section, and `sourceSha256` must match the current complete source file. After editing a source article, refresh its hashes and re-run validation. Do not use a proposed plan or an illustrative demo as evidence that a feature shipped; mark demonstration scenes explicitly in the episode data.

The `assets.json` file is a lightweight ledger. Do not mark an asset `ready` until its file, MIME type, byte size, SHA-256, and revision relationships have been verified. A PNG export records its slide index and the SHA-256 of the PPTX revision it came from. If the PPTX changes, regenerate affected PNGs and update the recorded hashes before accepting them.

## Media files and Git

PPTX, PNG, audio, video, previews, and final renders are large working files. Store local copies under `.cache/video-studio/<project>/<episode>/`; `.cache/` is ignored by Git. Commit the manifests and verified metadata only, never media bytes or fabricated checksums and IDs. The asset schema reserves `driveFileId` for a later explicit storage integration; this core milestone does not upload or download files.

Human review remains part of production. Validation confirms structure and provenance, not editorial quality or publication approval. Platform posting is outside this CLI.

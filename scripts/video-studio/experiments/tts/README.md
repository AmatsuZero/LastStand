# Local narration audition

This is a reproducible listening experiment, separate from the episode renderer.
The approved comparison uses the same Chinese text, segment boundaries and added
pauses for MeloTTS and Qwen3-TTS. Both WAVs are normalized to -16 LUFS with a
-1.5 dB true-peak target. No music is mixed into this voice comparison.

On an Apple Silicon Mac, from the repository root:

```sh
node scripts/video-studio/experiments/tts/audition.mjs
```

The default Hugging Face route downloads the pinned model snapshot (about 3.1 GB)
to `.cache/video-studio/models/huggingface/`. The runtime, generated audio,
metrics and listening page stay under `.cache/video-studio/`; only the runner,
script, instructions and dependency versions are tracked. A new run writes a new
directory. The command prints the listening page path; open it with macOS `open`.
The default downloader remains `huggingface_hub.snapshot_download`.

When Hugging Face downloads are slow, use a reachable aria2 JSON-RPC service.
Keep the model's host-visible directory and the path visible inside the aria2
service aligned to the same mounted folder:

```sh
export ARIA2_RPC_SECRET='...' # omit only when the RPC service has no secret
node scripts/video-studio/experiments/tts/audition.mjs \
  --downloader aria2 \
  --aria2-rpc-url http://127.0.0.1:6800/jsonrpc \
  --aria2-dir /downloads/laststand-video-studio/qwen3-tts-1.7b-8bit \
  --model-dir /path/to/aria2/downloads/laststand-video-studio/qwen3-tts-1.7b-8bit
```

`--aria2-dir` is interpreted by the aria2 service; `--model-dir` is interpreted
by this Mac and stores the model outside the repository cache. If those paths
refer to separate copies rather than one shared mount, set `--aria2-local-dir`
to the Mac-visible copy so the completed files can be verified and copied before
inference. The RPC secret is read from the
environment variable named by `--aria2-secret-env` (default:
`ARIA2_RPC_SECRET`); it is never accepted as a command-line value or printed.
The aria2 route is pinned to the model revision in the audition spec, downloads
the same config/tokenizer/weight file set as the Hugging Face route, resumes
matching transfers, and verifies every file size plus both weight SHA-256
values before inference. A timeout leaves aria2 transfers in place so rerunning
the command can resume them.

Run the downloader's focused tests with:

```sh
scripts/uv-run.sh --python 3.12 python -m unittest discover \
  -s scripts/video-studio/experiments/tts -p 'test_*.py' -v
```

To reuse an already downloaded and verified model without either downloader:

```sh
node scripts/video-studio/experiments/tts/audition.mjs \
  --downloader local --model-dir /path/to/model-snapshot
```

`cocostennis-opening.json` owns the common script and each segment's direction.
Qwen uses one speaker (`Vivian`) throughout. Use the 1.7B CustomVoice model:
the 0.6B variant does not support instruction control. The MLX conversion and
original weights are labeled Apache-2.0; MLX Audio is MIT. Package versions and
the exact model revision are recorded with the outputs.

The experiment is complete when both real WAVs pass format/loudness checks and
can be compared on the page. Naturalness, pronunciation and emotional suitability
still require listening. The experiment does not change the production provider
or approve the episode. Episode 01 uses the MeloTTS voice (A); its music and
motion are configured in the episode manifest, separately from these auditions.

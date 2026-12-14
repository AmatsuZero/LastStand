"""Generate the approved audition with a pinned MLX CustomVoice model."""

import argparse
import hashlib
import importlib.metadata
import json
import os
from pathlib import Path
import time
import wave


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--model-cache", type=Path, required=True)
    parser.add_argument("--downloader", choices=("huggingface", "aria2", "local"), default="huggingface")
    parser.add_argument("--model-dir", type=Path)
    parser.add_argument("--aria2-rpc-url")
    parser.add_argument("--aria2-dir", help="Download directory as seen by the aria2 service")
    parser.add_argument("--aria2-local-dir", type=Path,
                        help="Same directory as seen by this machine; defaults to --model-dir")
    parser.add_argument("--aria2-secret-env", default="ARIA2_RPC_SECRET",
                        help="Environment variable containing the aria2 RPC secret")
    parser.add_argument("--download-timeout-seconds", type=int, default=4 * 60 * 60)
    args = parser.parse_args()
    config = json.loads(args.config.read_text())
    started = time.monotonic()
    if args.downloader == "aria2":
        if not args.aria2_rpc_url or not args.aria2_dir or not args.model_dir:
            parser.error("--downloader aria2 requires --aria2-rpc-url, --aria2-dir and --model-dir")
        from model_download import download_with_aria2

        secret = os.environ.get(args.aria2_secret_env, "")
        model_path = download_with_aria2(
            model=config["model"], revision=config["revision"],
            model_directory=args.model_dir,
            visible_directory=args.aria2_local_dir or args.model_dir,
            remote_directory=args.aria2_dir,
            rpc_url=args.aria2_rpc_url,
            secret=secret,
            timeout_seconds=args.download_timeout_seconds,
        )
    elif args.downloader == "local":
        if not args.model_dir:
            parser.error("--downloader local requires --model-dir")
        model_path = args.model_dir.expanduser().resolve()
        from model_download import PINNED_MODEL, PINNED_REVISION, validate_local_snapshot, validate_model_directory
        if config["model"] == PINNED_MODEL and config["revision"] == PINNED_REVISION:
            validate_model_directory(model_path)
        else:
            validate_local_snapshot(model_path)
    else:
        # Set before importing Hugging Face Hub or MLX Audio.
        os.environ["HF_HUB_CACHE"] = str(args.model_cache.resolve())
        from huggingface_hub import snapshot_download

        model_path = snapshot_download(
            config["model"], revision=config["revision"],
            cache_dir=args.model_cache,
            allow_patterns=["*.json", "*.txt", "*.safetensors", "README.md"],
        )
        from model_download import PINNED_MODEL, PINNED_REVISION, validate_local_snapshot, validate_model_directory
        if config["model"] == PINNED_MODEL and config["revision"] == PINNED_REVISION:
            validate_model_directory(Path(model_path))
        else:
            validate_local_snapshot(Path(model_path))

    import mlx.core as mx
    import numpy as np
    from mlx_audio.tts.utils import load_model

    print(f"Loading {config['model']} @ {config['revision']}", flush=True)
    model = load_model(Path(model_path))
    # A 0.6B CustomVoice silently ignores instructions in MLX Audio.
    if model.config.tts_model_type != "custom_voice" or model.config.tts_model_size != "1b7":
        raise ValueError("The audition requires the instruction-capable 1.7B CustomVoice model")
    args.output.mkdir(parents=True, exist_ok=True)
    evidence = {
        "model": config["model"], "revision": config["revision"] ,
        "downloader": args.downloader,
        "speaker": config["speaker"], "seed": config["seed"],
        "mlxAudioVersion": importlib.metadata.version("mlx-audio"),
        "mlxVersion": importlib.metadata.version("mlx"), "segments": [],
    }
    for index, segment in enumerate(config["segments"]):
        mx.random.seed(config["seed"] + index)
        print(f"Qwen segment {index + 1}/{len(config['segments'])}: {segment['text']}", flush=True)
        segment_start = time.monotonic()
        chunks = list(model.generate_custom_voice(
            text=segment["text"], speaker=config["speaker"], language="Chinese",
            instruct=segment["instruct"], max_tokens=650, stream=False,
        ))
        if not chunks or any(chunk.token_count >= 650 for chunk in chunks):
            raise ValueError("Speech generation failed or hit its limit; refuse potentially truncated audio")
        sample_rate = chunks[0].sample_rate
        if any(chunk.sample_rate != sample_rate for chunk in chunks):
            raise ValueError("Inconsistent generated sample rates")
        samples = np.concatenate([np.asarray(chunk.audio).reshape(-1) for chunk in chunks])
        if samples.size == 0 or not np.isfinite(samples).all():
            raise ValueError("Generated audio is empty or contains non-finite samples")
        pcm = np.rint(np.clip(samples, -1, 1) * 32767).astype("<i2")
        destination = args.output / f"qwen-{index + 1:02}.wav"
        with wave.open(str(destination), "wb") as output:
            output.setnchannels(1)
            output.setsampwidth(2)
            output.setframerate(sample_rate)
            output.writeframes(pcm.tobytes())
        evidence["segments"].append({
            "text": segment["text"], "instruct": segment["instruct"],
            "durationMs": round(samples.size / sample_rate * 1000),
            "elapsedSeconds": round(time.monotonic() - segment_start, 3),
            "sha256": hashlib.sha256(destination.read_bytes()).hexdigest(),
            "tokenCount": sum(chunk.token_count for chunk in chunks),
        })
        print(json.dumps(evidence["segments"][-1], ensure_ascii=False), flush=True)
        mx.clear_cache()
    evidence["elapsedSeconds"] = round(time.monotonic() - started, 3)
    (args.output / "qwen-generation.json").write_text(json.dumps(evidence, ensure_ascii=False, indent=2) + "\n")


if __name__ == "__main__":
    main()

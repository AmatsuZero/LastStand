"""Download the pinned Qwen audition model through Hugging Face or aria2 RPC."""

from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import time
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlsplit
from urllib.request import Request, urlopen


MODEL_FILES = (
    {"path": "README.md", "size": 1118},
    {"path": "config.json", "size": 6058},
    {"path": "generation_config.json", "size": 245},
    {"path": "merges.txt", "size": 1671839},
    {
        "path": "model.safetensors",
        "size": 2393308931,
        "sha256": "b696f4bf45f54497b6de758981e76f1410bd68af05a657477dee466b0202df1a",
    },
    {"path": "model.safetensors.index.json", "size": 71786},
    {"path": "preprocessor_config.json", "size": 127},
    {"path": "speech_tokenizer/config.json", "size": 2336},
    {"path": "speech_tokenizer/configuration.json", "size": 76},
    {
        "path": "speech_tokenizer/model.safetensors",
        "size": 682293092,
        "sha256": "836b7b357f5ea43e889936a3709af68dfe3751881acefe4ecf0dbd30ba571258",
    },
    {"path": "speech_tokenizer/preprocessor_config.json", "size": 234},
    {"path": "tokenizer_config.json", "size": 7344},
    {"path": "vocab.json", "size": 2776833},
)
PINNED_MODEL = "mlx-community/Qwen3-TTS-12Hz-1.7B-CustomVoice-8bit"
PINNED_REVISION = "41d3337e8b7f2843a75841595fc14e4b9a7a4b96"


def validate_model_directory(directory: Path, files=MODEL_FILES) -> None:
    """Fail closed on missing, truncated, or checksum-mismatched model files."""
    for item in files:
        file_path = directory / item["path"]
        if not file_path.is_file():
            raise ValueError(f"Model file is missing: {item['path']}")
        actual_size = file_path.stat().st_size
        if actual_size != item["size"]:
            raise ValueError(
                f"Model file has the wrong size: {item['path']} "
                f"(expected {item['size']}, got {actual_size})"
            )
        if "sha256" in item:
            digest = hashlib.sha256()
            with file_path.open("rb") as source:
                for chunk in iter(lambda: source.read(8 * 1024 * 1024), b""):
                    digest.update(chunk)
            if digest.hexdigest() != item["sha256"]:
                raise ValueError(f"Model file SHA-256 mismatch: {item['path']}")


def validate_local_snapshot(directory: Path) -> None:
    """Check a non-manifest local snapshot has its config and nonempty weights."""
    directory = directory.expanduser().resolve()
    if not directory.is_dir() or not (directory / "config.json").is_file():
        raise ValueError(f"Model snapshot is missing its config.json: {directory}")
    weights = list(directory.glob("*.safetensors"))
    if not weights or any(not file.is_file() or file.stat().st_size == 0 for file in weights):
        raise ValueError(f"Model snapshot has no usable safetensors weights: {directory}")


class Aria2Rpc:
    """Small stdlib JSON-RPC client; credentials are read from the environment."""

    def __init__(self, endpoint: str, secret: str = "", timeout: int = 20):
        if not endpoint.startswith(("http://", "https://")):
            raise ValueError("aria2 RPC URL must use http:// or https://")
        parsed = urlsplit(endpoint)
        if secret and parsed.scheme != "https" and parsed.hostname not in {"localhost", "127.0.0.1", "::1"}:
            raise ValueError("Use HTTPS when sending an aria2 secret to a non-local RPC host")
        self.endpoint = endpoint
        self.secret = secret
        self.timeout = timeout
        self._request_id = 0

    def call(self, method: str, *params):
        self._request_id += 1
        rpc_params = ([f"token:{self.secret}"] if self.secret else []) + list(params)
        body = json.dumps({
            "jsonrpc": "2.0", "id": str(self._request_id),
            "method": method, "params": rpc_params,
        }).encode("utf-8")
        request = Request(self.endpoint, data=body, headers={"Content-Type": "application/json"})
        try:
            with urlopen(request, timeout=self.timeout) as response:
                payload = json.load(response)
        except (HTTPError, URLError, TimeoutError) as error:
            detail = f"HTTP {error.code}" if isinstance(error, HTTPError) else type(error).__name__
            raise RuntimeError(f"aria2 RPC request failed ({method}): {detail}") from error
        if "error" in payload:
            details = payload["error"]
            message = str(details.get("message", "unknown error"))
            if self.secret:
                message = message.replace(self.secret, "[redacted]")
            raise RuntimeError(f"aria2 RPC {method} failed: {message}")
        return payload.get("result")


def _remote_file_map(rpc: Aria2Rpc) -> dict[str, list[dict]]:
    transfers = []
    for method, params in (
        ("aria2.tellActive", (["gid", "status", "files", "completedLength", "totalLength", "downloadSpeed", "errorMessage"],)),
        ("aria2.tellWaiting", (0, 1000, ["gid", "status", "files", "completedLength", "totalLength", "downloadSpeed", "errorMessage"])),
    ):
        result = rpc.call(method, *params)
        if result:
            transfers.extend(result)
    by_path: dict[str, list[dict]] = {}
    for transfer in transfers:
        for file in transfer.get("files", []):
            file_path = file.get("path")
            if file_path:
                by_path.setdefault(os.path.normpath(file_path), []).append(transfer)
    return by_path


def _remote_path(remote_directory: str, relative_path: str) -> str:
    directory = PurePosixPath(remote_directory)
    relative = PurePosixPath(relative_path)
    if not directory.is_absolute() or ".." in directory.parts:
        raise ValueError("aria2 download directory must be an absolute path without '..'")
    if relative.is_absolute() or ".." in relative.parts:
        raise ValueError(f"Invalid model manifest path: {relative_path}")
    return str(directory / relative)


def download_with_aria2(
    *, model: str, revision: str, model_directory: Path,
    remote_directory: str, rpc_url: str, visible_directory: Path | None = None,
    secret: str = "", rpc_client: Aria2Rpc | None = None,
    timeout_seconds: int = 4 * 60 * 60, files=MODEL_FILES,
    poll_interval: float = 5,
) -> Path:
    """Queue missing pinned files, resume matching active transfers, then verify."""
    if model != PINNED_MODEL:
        raise ValueError(f"No pinned aria2 manifest is available for {model}")
    if revision != PINNED_REVISION:
        raise ValueError(f"No pinned aria2 manifest is available for revision {revision}")
    if timeout_seconds <= 0:
        raise ValueError("Download timeout must be positive")

    model_directory = model_directory.expanduser().resolve()
    model_directory.mkdir(parents=True, exist_ok=True)
    visible_directory = (visible_directory or model_directory).expanduser().resolve()
    visible_directory.mkdir(parents=True, exist_ok=True)
    has_partial = any(Path(f"{model_directory / item['path']}.aria2").is_file() for item in files)
    if all((model_directory / item["path"]).is_file() for item in files) and not has_partial:
        validate_model_directory(model_directory, files)
        return model_directory

    rpc = rpc_client or Aria2Rpc(rpc_url, secret)
    remote_directory = str(PurePosixPath(remote_directory))
    active_by_path = _remote_file_map(rpc)
    waiting_gids: dict[str, str] = {}

    for item in files:
        relative_path = item["path"]
        destination = model_directory / relative_path
        visible_path = visible_directory / relative_path
        remote_path = _remote_path(remote_directory, relative_path)
        if destination.exists():
            if destination == visible_path and Path(f"{destination}.aria2").is_file():
                print(f"Resuming aria2 partial file: {relative_path}", flush=True)
            else:
                validate_model_directory(model_directory, [item])
                continue

        matches = active_by_path.get(os.path.normpath(remote_path), [])
        if len(matches) > 1:
            raise RuntimeError(f"Multiple aria2 transfers target {remote_path}; refusing to add a duplicate")
        if matches:
            transfer = matches[0]
            if transfer.get("status") == "paused":
                rpc.call("aria2.unpause", transfer["gid"])
            waiting_gids[relative_path] = transfer["gid"]
            continue

        if visible_path.exists():
            if Path(f"{visible_path}.aria2").is_file():
                print(f"Resuming aria2 partial file: {relative_path}", flush=True)
            else:
                validate_model_directory(visible_directory, [item])
                if visible_path != destination:
                    destination.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(visible_path, destination)
                continue

        quoted_path = quote(relative_path, safe="/")
        source_url = f"https://huggingface.co/{model}/resolve/{revision}/{quoted_path}"
        visible_path.parent.mkdir(parents=True, exist_ok=True)
        options = {
            "dir": str(PurePosixPath(remote_path).parent),
            "out": PurePosixPath(relative_path).name,
            "continue": "true",
            "auto-file-renaming": "false",
            "allow-overwrite": "false",
        }
        gid = rpc.call("aria2.addUri", [source_url], options)
        if not isinstance(gid, str) or not gid:
            raise RuntimeError(f"aria2 did not return a download id for {relative_path}")
        waiting_gids[relative_path] = gid
        print(f"Queued {relative_path} ({item['size']} bytes), aria2 GID {gid}", flush=True)

    started = time.monotonic()
    last_report = 0.0
    total_bytes = sum(item["size"] for item in files)
    while waiting_gids:
        complete = []
        completed_bytes = 0
        speeds = []
        for item in files:
            relative_path = item["path"]
            gid = waiting_gids.get(relative_path)
            if not gid:
                completed_bytes += item["size"]
                continue
            status = rpc.call("aria2.tellStatus", gid, ["status", "completedLength", "totalLength", "downloadSpeed", "errorMessage"])
            state = status.get("status")
            completed_bytes += int(status.get("completedLength", 0))
            speeds.append(int(status.get("downloadSpeed", 0)))
            if state == "complete":
                complete.append(relative_path)
            elif state in {"error", "removed"}:
                message = status.get("errorMessage") or state
                raise RuntimeError(f"aria2 download failed for {relative_path}: {message}")
        for relative_path in complete:
            item = next(item for item in files if item["path"] == relative_path)
            staged = visible_directory / relative_path
            validate_model_directory(visible_directory, [item])
            destination = model_directory / relative_path
            if staged != destination:
                destination.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(staged, destination)
            del waiting_gids[relative_path]

        now = time.monotonic()
        if now - last_report >= 15 and waiting_gids:
            rate = sum(speeds)
            print(
                f"aria2 progress {completed_bytes}/{total_bytes} bytes; "
                f"{rate} B/s; {len(waiting_gids)} file(s) pending",
                flush=True,
            )
            last_report = now
        if waiting_gids:
            if now - started > timeout_seconds:
                raise TimeoutError(
                    f"aria2 download timed out after {timeout_seconds}s; "
                    "transfers remain in aria2 and can be resumed by rerunning"
                )
            time.sleep(poll_interval)

    validate_model_directory(model_directory, files)
    return model_directory

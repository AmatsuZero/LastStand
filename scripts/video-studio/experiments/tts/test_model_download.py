import hashlib
from pathlib import Path
import tempfile
import unittest

from model_download import (
    Aria2Rpc,
    MODEL_FILES,
    _remote_path,
    download_with_aria2,
    validate_model_directory,
)


MODEL = "mlx-community/Qwen3-TTS-12Hz-1.7B-CustomVoice-8bit"
REVISION = "41d3337e8b7f2843a75841595fc14e4b9a7a4b96"


class FakeAria2:
    def __init__(self, contents, active=None):
        self.contents = contents
        self.active = active or []
        self.calls = []
        self.targets = {}

    def call(self, method, *params):
        self.calls.append((method, params))
        if method == "aria2.tellActive":
            return self.active
        if method == "aria2.tellWaiting":
            return []
        if method == "aria2.addUri":
            options = params[1]
            target = Path(options["dir"]) / options["out"]
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(self.contents[options["out"]])
            self.targets["fake-gid"] = target
            return "fake-gid"
        if method == "aria2.tellStatus":
            for transfer in self.active:
                if transfer.get("gid") == params[0]:
                    target = Path(transfer["files"][0]["path"])
                    target.write_bytes(self.contents[target.name])
            return {
                "status": "complete", "completedLength": "5", "totalLength": "5",
                "downloadSpeed": "0", "errorMessage": "",
            }
        raise AssertionError(method)


class ModelDownloadTests(unittest.TestCase):
    def test_validates_manifest_size_and_sha256(self):
        content = b"model"
        manifest = [{"path": "nested/model.bin", "size": len(content), "sha256": hashlib.sha256(content).hexdigest()}]
        with tempfile.TemporaryDirectory() as directory:
            model = Path(directory)
            (model / "nested").mkdir()
            (model / "nested/model.bin").write_bytes(content)
            validate_model_directory(model, manifest)
            (model / "nested/model.bin").write_bytes(b"wrong")
            with self.assertRaisesRegex(ValueError, "SHA-256 mismatch"):
                validate_model_directory(model, manifest)

    def test_rejects_truncated_model(self):
        with tempfile.TemporaryDirectory() as directory:
            model = Path(directory)
            (model / "weights.bin").write_bytes(b"short")
            with self.assertRaisesRegex(ValueError, "wrong size"):
                validate_model_directory(model, [{"path": "weights.bin", "size": 10}])

    def test_aria2_queues_files_preserves_layout_and_verifies_before_return(self):
        contents = {"model.bin": b"model", "tokenizer.bin": b"token"}
        files = [
            {"path": "model.bin", "size": 5, "sha256": hashlib.sha256(contents["model.bin"]).hexdigest()},
            {"path": "nested/tokenizer.bin", "size": 5, "sha256": hashlib.sha256(contents["tokenizer.bin"]).hexdigest()},
        ]
        fake = FakeAria2(contents)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            model_directory = root / "model"
            remote_root = root / "service-downloads"
            result = download_with_aria2(
                model=MODEL, revision=REVISION, model_directory=model_directory,
                visible_directory=remote_root, remote_directory=str(remote_root),
                rpc_url="http://localhost:6800/jsonrpc", timeout_seconds=10,
                files=files, rpc_client=fake,
            )
            self.assertEqual(result, model_directory.resolve())
            self.assertEqual((result / "model.bin").read_bytes(), contents["model.bin"])
            self.assertEqual((result / "nested/tokenizer.bin").read_bytes(), contents["tokenizer.bin"])
            add_calls = [call for call in fake.calls if call[0] == "aria2.addUri"]
            self.assertEqual(len(add_calls), 2)
            self.assertIn("https://huggingface.co/", add_calls[0][1][0][0])

    def test_rejects_unpinned_aria2_model_or_revision(self):
        with tempfile.TemporaryDirectory() as directory:
            args = dict(
                model=MODEL, revision=REVISION, model_directory=Path(directory) / "model",
                visible_directory=Path(directory) / "download", remote_directory="/downloads/model",
                rpc_url="http://localhost:6800/jsonrpc", timeout_seconds=1,
            )
            with self.assertRaisesRegex(ValueError, "No pinned aria2 manifest"):
                download_with_aria2(**{**args, "revision": "main"})

    def test_reuses_active_transfer_for_preallocated_partial_file(self):
        content = b"model"
        manifest = [{"path": "model.bin", "size": len(content), "sha256": hashlib.sha256(content).hexdigest()}]
        with tempfile.TemporaryDirectory() as directory:
            model = Path(directory) / "model"
            model.mkdir()
            target = model / "model.bin"
            target.write_bytes(b"xxxxx")  # aria2 may preallocate the final length before transfer completes.
            Path(f"{target}.aria2").write_text("partial")
            fake = FakeAria2({"model.bin": content}, active=[{
                "gid": "existing-gid", "status": "active", "files": [{"path": str(target)}],
            }])
            result = download_with_aria2(
                model=MODEL, revision=REVISION, model_directory=model,
                visible_directory=model, remote_directory=str(model),
                rpc_url="http://localhost:6800/jsonrpc", timeout_seconds=10,
                files=manifest, rpc_client=fake,
            )
            self.assertEqual(result, model.resolve())
            self.assertEqual(target.read_bytes(), content)
            self.assertFalse(any(method == "aria2.addUri" for method, _ in fake.calls))

    def test_manifest_contains_both_weight_hashes(self):
        weights = [item for item in MODEL_FILES if item["path"].endswith(".safetensors")]
        self.assertEqual(len(weights), 2)
        self.assertTrue(all(len(item["sha256"]) == 64 for item in weights))

    def test_remote_path_rejects_relative_directory_and_traversal(self):
        with self.assertRaisesRegex(ValueError, "absolute path"):
            _remote_path("downloads/model", "model.bin")
        with self.assertRaisesRegex(ValueError, "absolute path"):
            _remote_path("/downloads/../tmp", "model.bin")

    def test_rpc_secret_requires_https_for_nonlocal_hosts(self):
        with self.assertRaisesRegex(ValueError, "Use HTTPS"):
            Aria2Rpc("http://aria2.example:6800/jsonrpc", "secret")
        self.assertEqual(Aria2Rpc("http://localhost:6800/jsonrpc", "secret").endpoint,
                         "http://localhost:6800/jsonrpc")


if __name__ == "__main__":
    unittest.main()

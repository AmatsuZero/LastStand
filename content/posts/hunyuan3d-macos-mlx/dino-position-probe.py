"""Check the Paint DINOv2-giant position grid on CPU and MPS.

Run from the repository root with the locked research dependency group:
    PYTORCH_ENABLE_MPS_FALLBACK=1 uv run --locked --group hunyuan3d-research python content/posts/hunyuan3d-macos-mlx/dino-position-probe.py path/to/model.safetensors
Use fallback=1 for Torch 2.5.1 and fallback=0 for the 2.14.1 native comparison.
"""
import argparse

import torch
import torch.nn.functional as F
from safetensors import safe_open


def position_grid(table):
    # Drop CLS, then expose the checkpoint's patch table as an NCHW view.
    return table[:, 1:].reshape(1, 37, 37, 1536).permute(0, 3, 1, 2)


def interpolate(grid):
    return F.interpolate(grid, size=(16, 16), mode="bicubic", align_corners=False).half()


def compare(stage, actual, reference):
    a = actual.cpu().double().reshape(-1)
    b = reference.cpu().double().reshape(-1)
    cosine = F.cosine_similarity(a, b, dim=0).item()
    print(f"{stage:32s}  equal={torch.equal(a, b)!s:5s}  cosine={cosine:.9f}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("checkpoint", help="DINOv2-giant model.safetensors")
    args = parser.parse_args()
    with safe_open(args.checkpoint, framework="pt", device="cpu") as weights:
        table = weights.get_tensor("embeddings.position_embeddings").half()

    cpu = position_grid(table)
    mps = position_grid(table.to("mps"))
    cpu_fp32 = cpu.float()
    reference = interpolate(cpu_fp32)
    print(f"torch {torch.__version__}")
    compare("permuted fp16 input", mps, cpu)
    for label, view in [("original", mps), ("contiguous first", mps.contiguous())]:
        fp32 = view.float()
        compare(f"{label} / fp32 input", fp32, cpu_fp32)
        compare(f"{label} / bicubic output", interpolate(fp32), reference)


if __name__ == "__main__":
    main()

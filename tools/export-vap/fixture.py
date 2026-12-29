"""サンプル音声に対する本家VapV3(PyTorch)の出力を、test/ の照合用に保存する: uv run python fixture.py"""
import json
from pathlib import Path

import soundfile as sf
import torch

from maai_ref import load_model

ROOT = Path(__file__).parents[2]


def main() -> None:
    audio = torch.from_numpy(sf.read(ROOT / "public/samples/dialogue.wav", dtype="float32")[0])[None]
    out = load_model().process_batch(audio, torch.zeros_like(audio))
    rows = torch.cat([out["p_now"][0, :, :1], out["p_future"][0, :, :1], out["vad"][0, :, :1]], 1)
    path = ROOT / "test/dialogue.reference.json"
    path.write_text(json.dumps([[round(v, 5) for v in row] for row in rows.tolist()]))
    print(path, len(rows), "フレーム")


if __name__ == "__main__":
    main()

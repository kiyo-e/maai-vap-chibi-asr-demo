"""書き出したONNXモデルを、本家VapV3のストリーミング推論と1フレームずつ照合する: uv run python verify.py a.wav [b.wav]"""
import argparse
import json
import time
from pathlib import Path

import numpy as np
import onnxruntime as ort
import soundfile as sf
import torch

from export import OUT
from maai_ref import load_model
from step_model import HISTORY, HOP, OUTPUTS, Stream


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("wav", nargs="+", help="16 kHzモノラルの音声ファイル。1本だけ指定すると2ch目は無音になる")
    parser.add_argument("--onnx", type=Path, default=OUT / "vap_v3_small_mc_jp_kyoto.onnx")
    parser.add_argument("--seconds", type=float, default=60)
    parser.add_argument("--save", type=Path, help="ONNX側の出力をJSONに保存する(ブラウザ版の照合に使う)")
    args = parser.parse_args()

    n = int(args.seconds * 16000)
    channels = []
    for path in args.wav[:2]:
        x, rate = sf.read(path, dtype="float32", frames=n)
        assert rate == 16000 and x.ndim == 1, f"{path}: 16 kHzモノラルの音声を指定してください"
        channels.append(x)
    if len(channels) == 1:
        channels.append(np.zeros_like(channels[0]))
    length = min(map(len, channels)) // HOP * HOP
    audio = np.stack([c[:length] for c in channels])

    model = load_model()
    reference = {k: v[0].numpy() for k, v in model.process_batch(*torch.from_numpy(audio)[:, None]).items()}

    options = ort.SessionOptions()
    options.intra_op_num_threads = 1
    session = ort.InferenceSession(str(args.onnx), options)
    padded = np.pad(audio, ((0, 0), (HISTORY, 0)))
    stream = Stream(lambda feeds: session.run(OUTPUTS, feeds), 7)
    frames, started = [], time.perf_counter()
    for t in range(length // HOP):
        frames.append(stream.push(padded[:, t * HOP : t * HOP + HISTORY + HOP]))
    ms = (time.perf_counter() - started) * 1000 / len(frames)

    print(f"{len(frames)}フレーム、1フレームあたり {ms:.1f} ms(1スレッド)")
    for key in ("p_now", "p_future", "vad", "p_bins"):
        got = np.stack([f[key] for f in frames])
        diff = np.abs(got - reference[key]).reshape(len(frames), -1).max(1)
        print(f"{key:9s} 最大誤差: 最初の1秒 {diff[:13].max():.4f}  1秒以降 {diff[13:].max():.5f}  30秒以降 {diff[375:].max(initial=0):.5f}")
    if args.save:
        args.save.write_text(json.dumps([{k: f[k].tolist() for k in ("p_now", "p_future", "vad")} for f in frames]))


if __name__ == "__main__":
    main()

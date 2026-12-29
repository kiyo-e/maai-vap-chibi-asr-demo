"""VAP v3 small を src/assets/ に書き出す: uv run python export.py"""
import argparse
from pathlib import Path

import numpy as np
import onnx
import torch
from onnx import TensorProto, helper, numpy_helper

from maai_ref import load_model
from step_model import HISTORY, HOP, INPUTS, OUTPUTS, VapStep, zero_state

OUT = Path(__file__).parents[2] / "src" / "assets"


def store_weights_as_fp16(model: onnx.ModelProto) -> None:
    """重みだけをfloat16で保存し、グラフの先頭でfloat32に戻す(計算はfloat32のままで、ファイルサイズは約半分になる)。"""
    casts = []
    for tensor in model.graph.initializer:
        if tensor.data_type != TensorProto.FLOAT or np.prod(tensor.dims) < 1024:
            continue
        name = tensor.name
        tensor.CopyFrom(numpy_helper.from_array(numpy_helper.to_array(tensor).astype(np.float16), name + "_fp16"))
        casts.append(helper.make_node("Cast", [name + "_fp16"], [name], to=TensorProto.FLOAT))
    for node in reversed(casts):
        model.graph.node.insert(0, node)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--clean", action="store_true", help="ノイズロバスト(mc)ではない通常モデルを使う")
    parser.add_argument("--fp32", action="store_true", help="重みをfloat16に変換しない")
    parser.add_argument("--out", type=Path, default=OUT / "vap_v3_small_mc_jp_kyoto.onnx")
    args = parser.parse_args()

    step = VapStep(load_model(noise_robust=not args.clean)).eval()
    state = zero_state(step.n_caches)
    example = (torch.zeros(2, HISTORY + HOP), *(state[k] for k in INPUTS[1:]))
    args.out.parent.mkdir(parents=True, exist_ok=True)
    with torch.no_grad():
        torch.onnx.export(step, example, str(args.out), input_names=INPUTS, output_names=OUTPUTS, opset_version=17, dynamo=False)
    model = onnx.load(str(args.out))
    if not args.fp32:
        store_weights_as_fp16(model)
    onnx.checker.check_model(model)
    onnx.save(model, str(args.out))
    print(f"{args.out} {args.out.stat().st_size / 1e6:.1f} MB")


if __name__ == "__main__":
    main()

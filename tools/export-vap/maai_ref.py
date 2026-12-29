"""MaAI本家のコードと公開されている重みを固定リビジョンで取得し、VapV3を読み込む。

maaiパッケージの __init__ はマイクやGUI向けの依存を読み込むため実行せず、必要なサブモジュールだけを使う。
"""
import pickle
import subprocess
import sys
import types
from pathlib import Path

import torch
from huggingface_hub import hf_hub_download

MAAI_REPO = "https://github.com/MaAI-Kyoto/MaAI.git"
MAAI_COMMIT = "8a9af83b369390c8f270f54f35f6c36ab031f465"
CPC_URL = "https://dl.fbaipublicfiles.com/librilight/CPC_checkpoints/60k_epoch4-d0f474de.pt"
HF_REPO = "maai-kyoto/vap_jp_kyoto"
HF_REVISION = "0a81610bd83cb6d286bd6a66ae7a46f3e48daca3"
CACHE = Path(__file__).parent / ".cache"


def maai_source() -> Path:
    src = CACHE / "MaAI"
    if not src.exists():
        src.mkdir(parents=True)
        for args in (["init", "-q"], ["fetch", "-q", "--depth", "1", MAAI_REPO, MAAI_COMMIT], ["checkout", "-q", "FETCH_HEAD"]):
            subprocess.run(["git", "-C", str(src), *args], check=True)
    return src


def import_v3():
    root = maai_source() / "src" / "maai"
    for name, path in (("maai", root), ("maai.models", root / "models")):
        if name not in sys.modules:
            package = types.ModuleType(name)
            package.__path__ = [str(path)]
            sys.modules[name] = package
    import maai.models.vap_v3 as v3

    return v3


class _TensorsOnly(pickle.Unpickler):
    """CPCの重みは旧pickle形式で weights_only=True が使えないため、テンソルの復元に必要な型だけを許可する。"""

    ALLOWED = {("collections", "OrderedDict"), ("torch._utils", "_rebuild_tensor"), ("torch._utils", "_rebuild_tensor_v2")}

    def find_class(self, module, name):
        if (module, name) not in self.ALLOWED:
            raise pickle.UnpicklingError(f"許可していない型です: {module}.{name}")
        return super().find_class(module, name)


def cpc_checkpoint() -> Path:
    path = CACHE / "cpc_60k_weights.pt"
    if not path.exists():
        original = CACHE / "60k_epoch4-d0f474de.pt"
        original.parent.mkdir(exist_ok=True)
        if not original.exists():
            torch.hub.download_url_to_file(CPC_URL, str(original), hash_prefix="d0f474de", progress=False)
        restricted = types.SimpleNamespace(
            __name__="restricted_pickle", Unpickler=_TensorsOnly, load=lambda f, **kw: _TensorsOnly(f, **kw).load())
        checkpoint = torch.load(original, map_location="cpu", weights_only=False, pickle_module=restricted)
        torch.save({"weights": checkpoint["weights"]}, path)
    return path


def load_model(noise_robust: bool = True):
    v3 = import_v3()
    name = f"vap_v3_small{'_mc' if noise_robust else ''}_jp_kyoto.pt"
    path = hf_hub_download(HF_REPO, name, revision=HF_REVISION)
    checkpoint = torch.load(path, map_location="cpu", weights_only=True)
    return v3.load_v3(checkpoint, "cpu", cpc_model=str(cpc_checkpoint()))

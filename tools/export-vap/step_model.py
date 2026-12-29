"""VapV3(small)を、状態を外出しして80 msずつ1フレーム分進めるモジュールに組み直す。

本家のストリーミング実装(CPC12Stream + KVキャッシュ)と同じ計算をする。テンソルの形状を固定するための工夫は次の2点。
- KVキャッシュは長さ374(= window - 1)で固定し、呼び出し側がリングバッファとして管理する。
  ALiBiは相対距離しか見ないため、並び順の代わりに各スロットの距離 `rel` を渡せば結果は変わらない。
- 最初の1回だけ `live` に0を渡す。音声開始前の特徴を各層で0にし、本家の信号先頭の処理(畳み込みの
  ゼロパディングとLSTMの初期状態)と一致させる。先頭フレームは30秒間アテンションの対象に残り、
  ここが異なると p_now が大きく変わるため省略できない。
"""
import torch
import torch.nn as nn
import torch.nn.functional as F

HISTORY = 320
HOP = 1280
CACHE = 374
EMPTY = -1e9  # 未使用スロットの距離。softmax後に0になる


class VapStep(nn.Module):
    def __init__(self, model):
        super().__init__()
        self.encoder = model.cores["cpc12"].enc
        self.proj = model.proj["cpc12"]
        self.channel_layers = model.ar_channel.layers
        self.cross_layers = model.ar.layers
        self.combinator = model.ar.combinator
        self.va_classifier = model.va_classifier
        self.vap_head = model.vap_head
        objective = model.objective
        states = objective.codebook.decode(torch.arange(objective.n_classes))  # [256, 2話者, 4区間]
        self.register_buffer("bins", states.reshape(256, 8).clone())
        self.n_caches = len(self.channel_layers) + 2 * len(self.cross_layers)

    def encode(self, audio, h, c, live):
        """gEncoder + LSTM。開始前の区間(履歴320サンプル分)には各層で `live` を掛ける。"""
        g = self.encoder.encoder.gEncoder
        z, before = audio[:, None], HISTORY
        for i, stride in enumerate((5, 4, 2, 2, 2)):
            z = F.relu(getattr(g, f"batchNorm{i}")(getattr(g, f"conv{i}")(z)))
            before //= stride
            z = torch.cat([z[..., :before] * live, z[..., before:]], -1)
        z = z[..., 1:9].transpose(1, 2)
        lstm = self.encoder.encoder.gAR.baseNet
        first, (h, c) = lstm(z[:, :1], (h, c))  # 初回は開始前のフレームなので、出力も状態も捨てる
        rest, (h, c) = lstm(z[:, 1:], (h * live, c * live))
        return torch.cat([first * live, rest], 1), h, c

    def attend(self, mha, query, source, cache, rel):
        """1フレーム分のアテンション。cache: [2(k,v), 2ch, heads, 374, head_dim]"""
        def split(x):
            return x.reshape(2, 1, mha.num_heads, mha.head_dim).transpose(1, 2)

        k, v = split(mha.key(source)), split(mha.value(source))
        keys, values = torch.cat([cache[0], k], 2), torch.cat([cache[1], v], 2)
        scores = split(mha.query(query)) @ keys.transpose(-1, -2) * mha.scale
        scores = scores + mha.m.reshape(1, -1, 1, 1) * rel
        y = scores.softmax(-1) @ values
        return mha.proj(y.transpose(1, 2).reshape(2, 1, -1)), torch.stack([k, v])

    def forward(self, audio, live, h, c, context, cache, rel):
        g, h, c = self.encode(audio, h, c, live)
        seq = torch.cat([context, g], 1)
        x = self.encoder.downsample(seq).reshape(2, 1, 1024)
        x = F.relu(self.proj(F.layer_norm(x, (1024,))))

        rel = rel.reshape(1, 1, 1, CACHE + 1)
        new, i = [], 0
        for layer in self.channel_layers:
            q = layer.ln_self_attn(x)
            y, kv = self.attend(layer.mha, q, q, cache[i], rel)
            new.append(kv)
            i += 1
            x = x + y
            x = x + layer.ffnetwork(layer.ln_ffnetwork(x))
        for layer in self.cross_layers:
            source = layer.ln_src_kv(x.flip(0))
            q = layer.ln_self_attn(x)
            y, kv = self.attend(layer.mha, q, q, cache[i], rel)
            new.append(kv)
            x = x + y
            y, kv = self.attend(layer.mha_cross, layer.ln_src_attn(x), source, cache[i + 1], rel)
            new.append(kv)
            i += 2
            x = x + y
            x = x + layer.ffnetwork(layer.ln_ffnetwork(x))

        probs = self.vap_head(self.combinator(x[:1], x[1:])).softmax(-1).reshape(1, 256)
        p_bins = (probs @ self.bins).reshape(2, 4)
        now, future = p_bins[:, :2].sum(-1), p_bins[:, 2:].sum(-1)
        p_now, p_future = now / (now.sum() + 1e-5), future / (future.sum() + 1e-5)
        vad = self.va_classifier(x).sigmoid().reshape(2)
        return p_now, p_future, vad, p_bins, h, c, seq[:, -3:], torch.stack(new)


INPUTS = ["audio", "live", "h", "c", "context", "cache", "rel"]
OUTPUTS = ["p_now", "p_future", "vad", "p_bins", "h_out", "c_out", "context_out", "kv"]


def zero_state(n_caches: int):
    """最初の呼び出しに渡す初期状態(audio以外)を返す。"""
    rel = torch.full((CACHE + 1,), EMPTY)
    rel[-1] = 0
    return {
        "live": torch.zeros(1), "h": torch.zeros(1, 2, 256), "c": torch.zeros(1, 2, 256), "context": torch.zeros(2, 3, 256),
        "cache": torch.zeros(n_caches, 2, 2, 4, CACHE, 64), "rel": rel,
    }


class Stream:
    """`run(dict) -> list` を80 msずつ進める。ブラウザ側(src/vap/stream.ts)と同じ手順。"""

    def __init__(self, run, n_caches: int):
        self.run, self.state, self.step = run, {k: v.numpy() for k, v in zero_state(n_caches).items()}, 0

    def push(self, audio):
        s = self.state
        out = dict(zip(OUTPUTS, self.run({"audio": audio, **s})))
        s["h"], s["c"], s["context"] = out["h_out"], out["c_out"], out["context_out"]
        s["live"][:] = 1
        rel = s["rel"]
        rel[:CACHE] -= rel[:CACHE] > EMPTY / 2
        slot = self.step % CACHE
        s["cache"][..., slot, :] = out["kv"][..., 0, :]
        rel[slot] = -1
        self.step += 1
        return out

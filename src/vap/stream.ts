/** VAP v3 small のONNXモデルを80 msずつ進める。tools/export-vap/step_model.py の Stream と同じ手順。 */
import type { InferenceSession, Tensor, TypedTensor } from "onnxruntime-web/wasm";
import type { VapFrame } from "./endpointer.ts";

export const HOP = 1280;
const HISTORY = 320;
/** 学習時のウィンドウ(375フレーム = 30秒)から現在のフレームを除いた長さ。 */
export const CACHE = 374;
const CACHES = 7;
const HEADS = 4;
const HEAD_DIM = 64;
/** [キャッシュの種類, k/v, 話者, ヘッド] を1列に並べた数。 */
const LANES = CACHES * 2 * 2 * HEADS;
const EMPTY = -1e9;
/** 録音開始前に入力する無音のフレーム数(6秒)と、そのうち参照対象から外す先頭のフレーム数(1秒)。 */
const PRIMING = 75;
const START_UP = 13;

type TensorConstructor = new (type: "float32", data: Float32Array, dims: number[]) => Tensor;

export class VapStream {
  /** 参照する時間(フレーム数)。 */
  context = CACHE;
  private readonly session: InferenceSession;
  private readonly Tensor: TensorConstructor;
  private step = 0;
  /** これより前のフレームは参照しない。 */
  private since = 0;
  private audio = new Float32Array(2 * (HISTORY + HOP));
  private h: Float32Array = new Float32Array(2 * 256);
  private c: Float32Array = new Float32Array(2 * 256);
  private convolution: Float32Array = new Float32Array(2 * 3 * 256);
  private cache = new Float32Array(LANES * CACHE * HEAD_DIM);

  constructor(session: InferenceSession, Tensor: TensorConstructor) {
    this.session = session;
    this.Tensor = Tensor;
  }

  /**
   * 無音を流し、音声の先頭にあたるフレームを参照範囲から外す。これをしないと、開始直後の数秒間、VAPは
   * 文の途中の短い間でも「話し終わった」と予測しやすい(READMEの「発話の区切り方」を参照)。
   */
  async prime(): Promise<this> {
    for (let i = 0; i < PRIMING; i++) await this.push(new Float32Array(HOP));
    this.since = START_UP;
    return this;
  }

  /** 現在の状態を引き継いだ独立した複製を返す。 */
  fork(): VapStream {
    const copy = new VapStream(this.session, this.Tensor);
    copy.step = this.step;
    copy.since = this.since;
    copy.context = this.context;
    copy.audio = this.audio.slice();
    copy.cache = this.cache.slice();
    // 残りは push のたびに新しい配列へ差し替わるので、共有してよい
    copy.h = this.h;
    copy.c = this.c;
    copy.convolution = this.convolution;
    return copy;
  }

  /** 16 kHzの1280サンプルを受け取り、自分(1ch目)から見た予測を返す。2ch目を省略すると無音とみなす。 */
  async push(own: Float32Array, other?: Float32Array): Promise<VapFrame> {
    const width = HISTORY + HOP;
    for (const [channel, samples] of [own, other].entries()) {
      const at = channel * width;
      this.audio.copyWithin(at, at + HOP, at + width);
      if (samples) this.audio.set(samples, at + HISTORY);
    }

    const distance = new Float32Array(CACHE + 1);
    for (let slot = 0; slot < CACHE; slot++) {
      // slotに最後に書き込んだのが何フレーム前か(1〜374)。まだ書き込んでいなければstepを超える
      const age = ((((this.step - 1 - slot) % CACHE) + CACHE) % CACHE) + 1;
      distance[slot] = age <= Math.min(this.step - this.since, this.context) ? -age : EMPTY;
    }

    const tensor = (data: Float32Array, dims: number[]) => new this.Tensor("float32", data, dims);
    const out = await this.session.run({
      audio: tensor(this.audio, [2, width]),
      live: tensor(Float32Array.of(this.step === 0 ? 0 : 1), [1]),
      h: tensor(this.h, [1, 2, 256]),
      c: tensor(this.c, [1, 2, 256]),
      context: tensor(this.convolution, [2, 3, 256]),
      cache: tensor(this.cache, [CACHES, 2, 2, HEADS, CACHE, HEAD_DIM]),
      rel: tensor(distance, [CACHE + 1]),
    });
    const data = (name: string) => (out[name] as TypedTensor<"float32">).data as Float32Array;

    this.h = data("h_out");
    this.c = data("c_out");
    this.convolution = data("context_out");
    const kv = data("kv");
    const slot = this.step % CACHE;
    for (let lane = 0; lane < LANES; lane++) {
      this.cache.set(kv.subarray(lane * HEAD_DIM, (lane + 1) * HEAD_DIM), (lane * CACHE + slot) * HEAD_DIM);
    }
    this.step++;
    return { pNow: data("p_now")[0], pFuture: data("p_future")[0], vad: data("vad")[0] };
  }
}

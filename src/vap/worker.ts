/** 音声を受け取り、VAPで区切りを判定し、区切った発話をASRのWorkerへ渡す。 */
import * as ort from "onnxruntime-web/wasm";
import wasmUrl from "onnxruntime-web/ort-wasm-simd-threaded.wasm?url";
import modelUrl from "../assets/vap_v3_small_mc_jp_kyoto.onnx?url";
import { Resampler } from "../audio/resampler.ts";
import { fetchBytes } from "../fetch-bytes.ts";
import type { Captured, FromVap, Settings, ToVap, VapToAsr } from "../messages.ts";
import { SITE_BYTES } from "../sizes.ts";
import { DEFAULTS, Endpointer, FRAME_SECONDS } from "./endpointer.ts";
import { CACHE, HOP, VapStream } from "./stream.ts";

/** 発話の前後に付け足して認識に渡すフレーム数(320 ms)。 */
const MARGIN = 4;

const post = (message: FromVap) => postMessage(message);
const toAsr = (message: VapToAsr) => asr.postMessage(message, "samples" in message ? [message.samples.buffer] : []);

/** 録音開始前の無音入力を済ませた状態。録音のたびに、ここから複製して始める。 */
let primed: VapStream;
let asr: MessagePort;
let settings: Settings = { ...DEFAULTS, contextSeconds: 5 };
let recording: Recording | null = null;
let utterances = 0;
/** 音声・停止・開始を届いた順に1つずつ処理するためのキュー。 */
let tail: Promise<void> = Promise.resolve();

class Recording {
  readonly endpointer = new Endpointer(settings);
  readonly stream = primed.fork();
  /** 自分の音声とAIの音声。 */
  private readonly inputs: { resampler: Resampler; pending: Float32Array }[];
  private readonly audio: MessagePort;
  private readonly drafts: boolean;
  private origin: number | null = null;
  private waiting = 0;
  /** 認識に渡すために保持している直近のフレームと、その先頭のフレーム番号。 */
  private frames: Float32Array[] = [];
  private oldest = 0;
  /** すでに認識に渡した最後のフレーム番号。 */
  private used = -1;

  constructor(audio: MessagePort, rate: number, drafts: boolean) {
    this.audio = audio;
    this.drafts = drafts;
    this.inputs = [0, 1].map(() => ({ resampler: new Resampler(rate), pending: new Float32Array(0) }));
    this.apply();
    audio.onmessage = ({ data }: MessageEvent<Captured>) => {
      if (this.origin === null) post({ type: "origin", at: (this.origin = data.at) });
      const seconds = data.own.length / rate;
      this.waiting += seconds;
      enqueue(async () => {
        await this.push(data);
        this.waiting -= seconds;
      });
    };
  }

  apply() {
    this.endpointer.options = settings;
    this.stream.context = Math.min(CACHE, Math.round(settings.contextSeconds / FRAME_SECONDS));
  }

  private async push({ own, other }: Captured) {
    const [mine, theirs] = [own, other].map((samples, i) => {
      const input = this.inputs[i];
      const resampled = input.resampler.push(samples);
      const joined = new Float32Array(input.pending.length + resampled.length);
      joined.set(input.pending);
      joined.set(resampled, input.pending.length);
      return joined;
    });
    let at = 0;
    for (; at + HOP <= mine.length; at += HOP) await this.advance(mine.slice(at, at + HOP), theirs.slice(at, at + HOP));
    this.inputs[0].pending = mine.slice(at);
    this.inputs[1].pending = theirs.slice(at);
  }

  private async advance(frame: Float32Array, other: Float32Array) {
    const started = performance.now();
    const result = await this.stream.push(frame, other);
    const ms = performance.now() - started;
    this.frames.push(frame);

    post({ type: "frame", ...result, peak: loudest(frame), otherPeak: loudest(other), ms, behind: this.waiting });

    const wasSpeaking = this.endpointer.speaking;
    this.handle(this.endpointer.push(result));
    if (wasSpeaking && this.endpointer.speaking) toAsr({ type: "feed", samples: frame.slice() });
    if (this.drafts && this.endpointer.pause === 1) {
      const { firstSpeech, lastSpeech } = this.endpointer.span;
      toAsr({ type: "draft", id: utterances, key: lastSpeech, samples: this.slice(firstSpeech - MARGIN, lastSpeech + 1) });
    }
    if (!this.endpointer.speaking) this.forget(MARGIN);
  }

  handle(events: ReturnType<Endpointer["push"]>) {
    for (const event of events) {
      if (event.type === "start") {
        toAsr({ type: "begin", id: ++utterances, samples: this.slice(event.frame - MARGIN, event.frame) });
      } else if (event.type === "discard") {
        toAsr({ type: "discard" });
      } else if (event.type === "cut") {
        const end = event.lastSpeech + MARGIN;
        toAsr({ type: "recognize", id: utterances, key: event.lastSpeech, samples: this.slice(event.firstSpeech - MARGIN, end) });
        this.used = Math.min(end, this.oldest + this.frames.length - 1);
      }
      post({ type: "endpoint", id: utterances, event });
    }
  }

  /** フレーム first〜last(両端を含む)の音声を切り出す。前の発話に使った分と、まだ届いていない分は除く。 */
  private slice(first: number, last: number): Float32Array {
    const from = Math.max(first, this.used + 1, this.oldest) - this.oldest;
    const frames = this.frames.slice(from, last - this.oldest + 1);
    const samples = new Float32Array(frames.length * HOP);
    frames.forEach((frame, i) => samples.set(frame, i * HOP));
    return samples;
  }

  private forget(keep: number) {
    const drop = Math.max(0, this.frames.length - keep);
    this.frames.splice(0, drop);
    this.oldest += drop;
  }

  finish() {
    this.audio.close();
    this.handle(this.endpointer.finish());
  }
}

const loudest = (samples: Float32Array) => samples.reduce((peak, v) => Math.max(peak, Math.abs(v)), 0);

function enqueue(job: () => void | Promise<void>) {
  tail = tail.then(job).catch((error: unknown) => post({ type: "error", message: String(error) }));
}

async function load() {
  const started = performance.now();
  // 1スレッドで足りるので、SharedArrayBuffer(COOP/COEPヘッダー)を必要としない設定にする
  ort.env.wasm.numThreads = 1;
  const received = { model: 0, wasm: 0 };
  const progress = (name: keyof typeof received) => (bytes: number) => {
    received[name] = bytes;
    post({ type: "progress", fraction: (received.model + received.wasm) / SITE_BYTES });
  };
  const [model, wasm] = await Promise.all([fetchBytes(modelUrl, progress("model")), fetchBytes(wasmUrl, progress("wasm"))]);
  ort.env.wasm.wasmBinary = wasm;
  const session = await ort.InferenceSession.create(model, { executionProviders: ["wasm"], graphOptimizationLevel: "all" });
  primed = await new VapStream(session, ort.Tensor).prime();
  post({ type: "ready", ms: performance.now() - started });
}

onmessage = ({ data }: MessageEvent<ToVap>) => {
  if (data.type === "load") {
    asr = data.asr;
    enqueue(load);
  } else if (data.type === "settings") {
    settings = data.settings;
    recording?.apply();
  } else if (data.type === "start") {
    enqueue(() => { recording = new Recording(data.audio, data.rate, data.drafts); });
  } else {
    enqueue(() => {
      recording?.finish();
      recording = null;
      post({ type: "stopped" });
    });
  }
};

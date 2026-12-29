/** chibi-asrのWorker。発話中は途中経過を、VAPが区切った時点で確定テキストを返す。 */
import { load, type Heard } from "chibi-runtime/asr";
import type { FromAsr, ToAsr, VapToAsr } from "../messages.ts";

type Recognizer = Awaited<ReturnType<typeof load>>;
type Listener = ReturnType<Recognizer["listen"]>;

/** Listenerは途中経過にだけ使う。区切りはVAPが判定するので、無音で区切れない長さにしておく。 */
const NEVER = 60;

const post = (message: FromAsr) => postMessage(message);
const int16 = (samples: Float32Array) =>
  Int16Array.from(samples, (v) => Math.max(-32768, Math.min(32767, Math.round(v * 32767))));

let recognizer: Recognizer;
/** 先に済ませた文字起こし結果。そのまま話し終わりになれば、認識し直さずに再利用する。 */
let drafted: { id: number; key: number; text: string; ms: number } | null = null;
let current: { id: number; listener: Listener; settled: string; shown: string } | null = null;

function feed(samples: Float32Array) {
  if (!current) return;
  const { utterances, partial } = JSON.parse(current.listener.push(int16(samples))) as Heard;
  // 10秒を超えるとListenerが自動で区切ることがある。その分は確定テキストとして前につなげる
  for (const utterance of utterances) current.settled += utterance.text;
  const text = current.settled + partial;
  if (text && text !== current.shown) post({ type: "partial", id: current.id, text });
  current.shown = text;
}

function drop() {
  current?.listener.free();
  current = null;
}

function recognize(samples: Float32Array): { text: string; ms: number } {
  const started = performance.now();
  const { sel, ctc } = JSON.parse(recognizer.recognize(int16(samples))) as { sel: string; ctc: string };
  return { text: sel || ctc, ms: performance.now() - started };
}

function fromVap({ data }: MessageEvent<VapToAsr>) {
  try {
    if (data.type === "begin") {
      drop();
      current = { id: data.id, listener: recognizer.listen(NEVER), settled: "", shown: "" };
      feed(data.samples);
    } else if (data.type === "feed") {
      feed(data.samples);
    } else if (data.type === "draft") {
      drafted = { id: data.id, key: data.key, ...recognize(data.samples) };
      post({ type: "draft", id: data.id, text: drafted.text });
    } else {
      drop();
      if (data.type !== "recognize") return;
      const { id, key, samples } = data;
      const { text, ms } = drafted?.id === id && drafted.key === key ? drafted : recognize(samples);
      post({ type: "final", id, text, seconds: samples.length / 16000, ms });
    }
  } catch (error) {
    post({ type: "error", message: String(error) });
  }
}

onmessage = async ({ data }: MessageEvent<ToAsr>) => {
  try {
    const started = performance.now();
    recognizer = await load("chibi-asr", { progress: (fraction) => post({ type: "progress", fraction }) });
    recognizer.recognize(new Int16Array(8000)); // 最初の1回は遅いので先に済ませる
    data.vap.onmessage = fromVap;
    post({ type: "ready", ms: performance.now() - started });
  } catch (error) {
    post({ type: "error", message: String(error) });
  }
};

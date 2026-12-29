import type { FromAsr, FromTalk, FromVap, Loading, Settings, ToAsr, ToTalk, ToVap } from "./messages.ts";
import { bytesOf, megabytes, missingBytes, rememberSiteFiles, type Part } from "./models.ts";
import { Conversation, type Action } from "./talk/conversation.ts";
import { Voice } from "./talk/voice.ts";
import example from "./ui/example.json";
import { emptyScore, Score, type ScoreData, type Span } from "./ui/score.ts";
import { DEFAULTS, FRAME_SECONDS, requiredWait, SPEAKING, type Cut } from "./vap/endpointer.ts";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const settings: Settings = { ...DEFAULTS, contextSeconds: 5 };

// ---------------------------------------------------------------- 画面の状態

/** ready: 開始前 / loading: ダウンロード・準備中 / live: 音声を処理中 / done: 停止後。表示の切り替えはCSSで行う。 */
type State = "ready" | "loading" | "live" | "done";
const show = (state: State) => { document.body.dataset.state = state; };
const status = (text: string) => { $("status").textContent = text; };

function fail(message: string) {
  $("error").textContent = message;
  $("error").hidden = !message;
}

const CAPTIONS = {
  dialogue: "帯は、次の0.7秒にどちらが話すかの予測(p_now)です。秒数は、話し終わってからAIが応答するまでの時間です。",
  solo: "帯は、このあとも話し続けるかの予測(p_now)です。秒数は無音になってから発話を区切るまでの待機時間、破線は無音0.6秒で固定して区切った場合の位置です。",
};
const score = new Score($<HTMLCanvasElement>("score"), $("tooltip"));
let data: ScoreData = emptyScore(true);

function showScore(next: ScoreData) {
  data = next;
  score.show(next, true);
  $("caption").textContent = CAPTIONS[next.dialogue ? "dialogue" : "solo"];
}

/** 開始前は、このページで実際に処理した会話の記録を表示する。 */
function showExample() {
  const points = example.points.map(([pNow, pFuture, vad, peak, otherPeak]) => ({ pNow, pFuture, vad, peak, otherPeak }));
  score.show({ ...example, points, spans: example.spans as Span[], held: [] }, false);
  $("caption").textContent = `動作例: このページに合成音声で話しかけたときの記録です。${CAPTIONS.dialogue}`;
}

// ---------------------------------------------------------------- モデル(Worker)

let vap: Worker;
let asr: Worker;
let talker: Worker;
/** 読み込みが完了したモデル。使えるようになると true。 */
const started = { base: false, talk: false };
let models: Promise<void> | null = null;
let talkModels: Promise<void> | null = null;
const post = (message: ToVap, transfer: Transferable[] = []) => vap.postMessage(message, transfer);
const toTalk = (message: ToTalk) => talker.postMessage(message);

/** Workerのモデルが使えるようになるまで待つ。読み込みに関するもの以外のメッセージは `handle` へ渡す。 */
function ready<M extends Loading | { type: string }>(part: Part, worker: Worker, handle: (message: Exclude<M, Loading>) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    worker.onmessage = ({ data: message }: MessageEvent<Loading>) => {
      if (message.type === "progress") {
        received.set(part, message.fraction * bytesOf(part));
        showProgress();
      } else if (message.type === "ready") {
        resolve();
      } else if (message.type === "error") {
        reject(new Error(message.message));
        fail(message.message);
      } else handle(message as Exclude<M, Loading>);
    };
    worker.onerror = (event) => {
      const message = event.message || "バックグラウンド処理を起動できませんでした。";
      reject(new Error(message));
      fail(message);
    };
  });
}

/** VAPとASRのモデル。初回利用時に1度だけ、別々のWorkerに読み込む。 */
function loadModels(): Promise<void> {
  models ??= (async () => {
    vap = new Worker(new URL("./vap/worker.ts", import.meta.url), { type: "module" });
    asr = new Worker(new URL("./asr/worker.ts", import.meta.url), { type: "module" });
    const both = Promise.all([ready<FromVap>("vap", vap, fromVap).then(rememberSiteFiles), ready<FromAsr>("asr", asr, fromAsr)]);
    const { port1, port2 } = new MessageChannel();
    asr.postMessage({ type: "load", vap: port2 } satisfies ToAsr, [port2]);
    post({ type: "load", asr: port1 }, [port1]);
    post({ type: "settings", settings });
    await both;
    started.base = true;
  })().catch((error: unknown) => {
    models = null;
    throw error;
  });
  return models;
}

/** 会話と読み上げのモデル。「AIと話す」の初回利用時に1度だけ読み込む。 */
function loadTalkModels(): Promise<void> {
  talkModels ??= (async () => {
    talker = new Worker(new URL("./talk/worker.ts", import.meta.url), { type: "module" });
    const loaded = ready<FromTalk>("talk", talker, fromTalk);
    toTalk({ type: "load" });
    await loaded;
    started.talk = true;
  })().catch((error: unknown) => {
    talkModels = null;
    throw error;
  });
  return talkModels;
}

// ---------------------------------------------------------------- ダウンロード容量と進捗

/** モデルごとの未ダウンロードのバイト数と、受信済みのバイト数。 */
const missing = new Map<Part, number>();
const received = new Map<Part, number>();
let wanted: Part[] = [];
const total = (parts: Part[]) => parts.reduce((sum, part) => sum + (missing.get(part) ?? bytesOf(part)), 0);

const WAYS = {
  talk: { parts: ["vap", "asr", "talk"] as Part[], start: "会話を始める" },
  scribe: { parts: ["vap", "asr"] as Part[], start: "サンプル音声で試す" },
};

/** 開始前にダウンロード容量を表示する。ブラウザに保存済みの分は差し引く。 */
async function showCosts() {
  await Promise.all((["vap", "asr", "talk"] as Part[]).map(async (part) => missing.set(part, await missingBytes(part))));
  for (const [way, { parts, start }] of Object.entries(WAYS)) {
    const left = megabytes(total(parts));
    const whole = parts.every((part) => missing.get(part) === bytesOf(part));
    $(`${way}-lead`).textContent = !left ? "モデル" : whole ? "初回ダウンロード容量" : "残りのダウンロード容量";
    $(`${way}-size`).textContent = left ? `約${left} MB` : "ダウンロード済み";
    $(`${way}-size`).parentElement!.classList.toggle("kept", !left);
    $(`${way}-note`).textContent = left
      ? "通信量が大きいため、Wi-Fi環境での利用をおすすめします。"
      : "ブラウザに保存済みのモデルを使うため、すぐに始められます。";
    $(way === "talk" ? "talk" : "sample").textContent = left ? `${start} (約${left} MB)` : start;
  }
}

function showProgress() {
  const all = total(wanted);
  const now = wanted.reduce((sum, part) => sum + Math.min(received.get(part) ?? 0, missing.get(part) ?? 0), 0);
  const preparing = all === 0 || now >= all * 0.999;
  $<HTMLProgressElement>("progress").value = all ? now / all : 1;
  $("loading-title").textContent = preparing ? "モデルを準備中" : "モデルをダウンロード中";
  $("loading-size").textContent = all ? `${megabytes(now)} / ${megabytes(all)} MB` : "";
}

class Cancelled extends Error {}
let cancel = () => {};

/** 必要なモデルがそろうまで待つ。「キャンセル」が押されたら、読み込み途中のWorkerを終了する。 */
async function prepare(talking: boolean) {
  wanted = talking ? WAYS.talk.parts : WAYS.scribe.parts;
  if (started.base && (started.talk || !talking)) return;
  received.clear();
  showProgress();
  show("loading");
  const cancelled = new Promise<never>((_, reject) => { cancel = () => reject(new Cancelled()); });
  try {
    await Promise.race([Promise.all([loadModels(), talking ? loadTalkModels() : null]), cancelled]);
  } catch (error) {
    if (!started.base) {
      vap?.terminate();
      asr?.terminate();
      models = null;
    }
    if (!started.talk) {
      talker?.terminate();
      talkModels = null;
    }
    throw error;
  } finally {
    void showCosts();
  }
}

// ---------------------------------------------------------------- 入力

type Source = { kind: "talk" } | { kind: "mic" } | { kind: "file"; name: string; data: () => Promise<ArrayBuffer> };
let context: AudioContext | null = null;
let microphone: MediaStream | null = null;
let ending: ReturnType<typeof setTimeout> | undefined;
let latest: Source | null = null;

async function start(source: Source) {
  latest = source;
  fail("");
  // 読み込みを待つとユーザー操作の有効期限が切れて音を出せなくなるため、先に作っておく
  const audio = (context = new AudioContext());
  void audio.resume();
  try {
    if (source.kind !== "file") {
      // 加工された音はVAPとASRの学習時の音から離れるため、音量の自動調整だけを使う。
      // 会話時は、スピーカーから出たAIの音声を自分への返答と取り違えないよう、エコー除去も有効にする
      microphone = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: source.kind === "talk", noiseSuppression: false, autoGainControl: true },
      });
    }
    await prepare(source.kind === "talk");
    await audio.audioWorklet.addModule(`${import.meta.env.BASE_URL}capture-worklet.js`);

    let node: AudioNode;
    let play = () => {};
    if (source.kind !== "file") {
      node = audio.createMediaStreamSource(microphone!);
    } else {
      const player = audio.createBufferSource();
      player.buffer = await audio.decodeAudioData(await source.data()).catch(() => {
        throw new Error(`${source.name}を音声ファイルとして読み込めませんでした。別のファイルを選択してください。`);
      });
      player.connect(audio.destination);
      // 最後の発話が区切られるまで、無音を流してから停止する
      player.onended = () => { ending = setTimeout(stop, (settings.maxWait + 0.6) * 1000); };
      play = () => player.start();
      node = player;
    }
    const capture = new AudioWorkletNode(audio, "capture", { numberOfInputs: 2, channelCount: 1, channelCountMode: "explicit" });
    const silent = new GainNode(audio, { gain: 0 });
    node.connect(capture).connect(silent).connect(audio.destination);

    const { port1, port2 } = new MessageChannel();
    resetSession(source.kind === "talk");
    if (source.kind === "talk") startTalk(audio, capture);
    post({ type: "start", audio: port2, rate: audio.sampleRate, drafts: source.kind === "talk" }, [port2]);
    capture.port.postMessage(port1, [port1]);
    play();
    show("live");
    status(source.kind === "talk" ? "どうぞ話しかけてください" : source.kind === "mic" ? "音声を認識しています" : `${source.name}を再生しています`);
  } catch (error) {
    closeAudio();
    show("ready");
    if (!(error instanceof Cancelled)) fail(describe(error));
  }
}

/** 音声を停止する。届いている分をVAPが処理し終えると "stopped" が返り、次を開始できるようになる。 */
function stop() {
  closeAudio();
  post({ type: "stop" });
}

function closeAudio() {
  clearTimeout(ending);
  if (talk) {
    toTalk({ type: "cancel" });
    hushSpans();
  }
  talk = null;
  for (const track of microphone?.getTracks() ?? []) track.stop();
  microphone = null;
  void context?.close();
  context = null;
}

function describe(error: unknown): string {
  if (error instanceof DOMException && error.name === "NotAllowedError") {
    return "マイクの使用が許可されていません。ブラウザの設定でマイクへのアクセスを許可してから、もう一度お試しください。マイクなしでも、サンプル音声は試せます。";
  }
  if (error instanceof DOMException && error.name === "NotFoundError") return "マイクが見つかりませんでした。マイクなしでも、サンプル音声は試せます。";
  return error instanceof Error ? error.message : String(error);
}

// ---------------------------------------------------------------- 会話

let talk: { conversation: Conversation; voice: Voice } | null = null;
let nods: { sounds: { text: string; samples: Float32Array<ArrayBuffer> }[]; rate: number; next: number } | null = null;
/** 最初のフレームの時刻(AudioContextの時計)と、最後に区切られた発話が終わったフレーム。 */
let origin = 0;
let userEnd = 0;
const frameAt = (time: number) => (time - origin) / FRAME_SECONDS;
/** 返答の番号 → 生成した文。音声が鳴り始めるまでは画面に表示しない。 */
const drafts = new Map<number, string[]>();
let answer: { request: number; row: Row; text: string; delay: number } | null = null;

function startTalk(audio: AudioContext, capture: AudioNode) {
  const conversation = new Conversation();
  const voice = new Voice(audio, [{ node: audio.destination, input: 0 }, { node: capture, input: 1 }]);
  voice.onsound = (text, at, seconds) => {
    data.spans.push({ lane: "ai", first: frameAt(at), last: frameAt(at + seconds), text });
  };
  voice.onstart = (request, at) => {
    conversation.aiStarted(request);
    const delay = (frameAt(at) - userEnd) * FRAME_SECONDS;
    timing.delays.push(delay);
    data.waits.push({ frame: userEnd, seconds: delay });
    answer = { request, delay, text: (drafts.get(request) ?? []).join(""), row: addRow("ai") };
    showAnswer("");
    $("delay").textContent = median(timing.delays).toFixed(2);
  };
  voice.onfinish = (_, spoken) => {
    conversation.aiFinished(spoken);
    answer = null;
  };
  talk = { conversation, voice };
}

function act(actions: Action[]) {
  if (!talk) return;
  const { conversation, voice } = talk;
  for (const action of actions) {
    if (action.type === "generate") {
      drafts.clear();
      voice.begin(action.request);
      toTalk(action);
    } else if (action.type === "warm") {
      toTalk(action);
    } else if (action.type === "cancel") {
      voice.begin(0);
      toTalk(action);
    } else if (action.type === "play") {
      voice.release(action.request);
    } else if (action.type === "hush") {
      toTalk({ type: "cancel" });
      conversation.aiFinished(voice.stop());
      hushSpans();
      showAnswer(" (割り込みで中断しました)");
      answer = null;
    } else if (nods) {
      voice.nod({ ...nods.sounds[nods.next++ % nods.sounds.length], rate: nods.rate });
    }
  }
}

/** AIの音声を停止した時点で、タイムライン上のAIの発話も切る。まだ再生していない文は削除する。 */
function hushSpans() {
  const now = data.points.length;
  data.spans = data.spans.filter(({ lane, first }) => lane === "own" || first < now);
  for (const span of data.spans) if (span.lane === "ai" && span.last !== null) span.last = Math.min(span.last, now);
}

function fromTalk(message: Exclude<FromTalk, Loading>) {
  if (message.type === "nods") {
    nods = { sounds: message.nods, rate: message.rate, next: 0 };
  } else if (message.type === "phrase") {
    const { request, text, samples, rate, ms } = message;
    const texts = drafts.get(request) ?? [];
    if (!texts.length) timing.talk.push(ms);
    drafts.set(request, [...texts, text]);
    if (answer?.request === request) {
      answer.text += text;
      showAnswer("");
    }
    talk?.voice.add(request, { text, samples, rate });
  } else {
    talk?.voice.done(message.request);
  }
}

function showAnswer(note: string) {
  if (!answer) return;
  answer.row.text.textContent = answer.text;
  answer.row.meta.textContent = `応答時間 ${answer.delay.toFixed(2)}秒${note}`;
  follow();
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

// ---------------------------------------------------------------- 表示

interface Row {
  text: HTMLElement;
  meta: HTMLElement;
}
const timing = { vap: 0, asrMs: 0, asrSeconds: 0, talk: [] as number[], delays: [] as number[] };
/** 発話の番号 → 会話履歴の行と、タイムライン上の発話。 */
const rows = new Map<number, Row & { span: Span }>();
/** 話している途中の発話。 */
let live: { id: number; span: Span } | null = null;

function resetSession(dialogue: boolean) {
  showScore(emptyScore(dialogue));
  document.body.dataset.mode = dialogue ? "talk" : "scribe";
  rows.clear();
  drafts.clear();
  timing.delays = [];
  live = answer = null;
  following = true;
  list.replaceChildren();
  $("delay").textContent = "–";
}

function fromVap(message: Exclude<FromVap, Loading>) {
  if (message.type === "origin") {
    origin = message.at;
  } else if (message.type === "frame") {
    const { pNow, pFuture, vad, peak, otherPeak, ms, behind } = message;
    data.points.push({ pNow, pFuture, vad, peak, otherPeak });
    if (talk) act(talk.conversation.frame(vad > SPEAKING, pNow));
    $("wait").textContent = requiredWait(pNow, settings).toFixed(1);
    timing.vap = timing.vap ? timing.vap * 0.95 + ms * 0.05 : ms;
    if (data.points.length % 12 === 0) showSpeed(behind);
  } else if (message.type === "endpoint") {
    const { id, event } = message;
    if (event.type === "start") {
      live = { id, span: { lane: "own", first: event.frame, last: null, text: "" } };
      data.spans.push(live.span);
      talk?.conversation.userStarted();
    } else if (event.type === "held") {
      if (!data.dialogue) data.held.push(event.frame);
    } else if (event.type === "discard") {
      data.spans = data.spans.filter((span) => span !== live?.span);
      live = null;
      talk?.conversation.userDiscarded();
    } else {
      const span = live!.span;
      live = null;
      span.last = event.lastSpeech + 1;
      const role = talk?.conversation.userCut(id, event.reason);
      if (role !== "nod") userEnd = span.last;
      if (!data.dialogue && event.reason === "vap") data.waits.push({ frame: span.last, seconds: event.waited });
      const row = addRow("own");
      const note = role === "nod" ? "あいづちと判断し、AIは話し続けました" : explain(event);
      row.text.textContent = span.text || "認識中...";
      row.text.classList.add("pending");
      row.meta.textContent = note;
      rows.set(id, { ...row, span });
      follow();
    }
  } else {
    status("停止しました");
    show("done");
  }
  score.draw();
}

function fromAsr(message: Exclude<FromAsr, Loading>) {
  if (message.type === "partial") {
    if (message.id !== live?.id) return;
    live.span.text = message.text;
    if (talk) act(talk.conversation.partial(message.text));
  } else if (message.type === "draft") {
    if (talk && message.id === live?.id) act(talk.conversation.draft(message.text));
  } else {
    if (talk) act(talk.conversation.heard(message.id, message.text));
    const row = rows.get(message.id);
    timing.asrMs += message.ms;
    timing.asrSeconds += message.seconds;
    showSpeed(0);
    if (!row) return;
    row.span.text = message.text;
    row.text.textContent = message.text || "(聞き取れませんでした)";
    row.text.classList.toggle("pending", !message.text);
    follow();
  }
  score.draw();
}

function explain({ reason, waited, pNow, heldPauses }: Cut): string {
  const why = {
    vap: `${waited.toFixed(2)}秒待って区切りました (p_now ${pNow.toFixed(2)})`,
    length: "話が長くなったので途中で区切りました",
    stop: "停止したため区切りました",
  }[reason];
  return heldPauses ? `0.6秒以上の無音${heldPauses}回は区切らず、${why}` : why;
}

const list = $("transcript");
/** 会話履歴の最新の行に自動スクロールしているか。上にスクロールして読んでいる間は追従しない。 */
let following = true;
const follow = () => { if (following) list.scrollTop = list.scrollHeight; };
list.onscroll = () => { following = list.scrollHeight - list.scrollTop - list.clientHeight < 40; };
new ResizeObserver(follow).observe(list);

function addRow(lane: Span["lane"]): Row {
  const item = document.createElement("li");
  item.className = lane;
  const [who, text, meta] = ["who", "text", "meta"].map((name) => {
    const p = document.createElement("p");
    p.className = name;
    item.append(p);
    return p;
  });
  who.textContent = lane === "ai" ? "AI" : data.dialogue ? "あなた" : "話者";
  list.append(item);
  follow();
  return { text, meta };
}

function showSpeed(behind: number) {
  const parts = [`VAP: 80ミリ秒の音声を${timing.vap.toFixed(1)}ミリ秒で処理`];
  if (timing.asrMs) parts.push(`chibi-asr: リアルタイムの${Math.round((timing.asrSeconds * 1000) / timing.asrMs)}倍速`);
  if (timing.talk.length) parts.push(`返答の最初の音声: ${Math.round(median(timing.talk))}ミリ秒で生成`);
  if (behind > 0.5) parts.push(`処理の遅れ: ${behind.toFixed(1)}秒`);
  $("speed").textContent = parts.join(" / ");
}

// ---------------------------------------------------------------- 操作

$("talk").onclick = () => start({ kind: "talk" });
$("mic").onclick = () => start({ kind: "mic" });
$("sample").onclick = () =>
  start({ kind: "file", name: "サンプル音声", data: async () => (await fetch(`${import.meta.env.BASE_URL}samples/dialogue.wav`)).arrayBuffer() });
$("file").onclick = () => $("file-input").click();
$<HTMLInputElement>("file-input").onchange = ({ target }) => {
  const input = target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (file) void start({ kind: "file", name: file.name, data: () => file.arrayBuffer() });
};
$("cancel").onclick = () => cancel();
$("stop").onclick = stop;
$("again").onclick = () => latest && start(latest);
$("back").onclick = () => {
  list.replaceChildren();
  showExample();
  show("ready");
};

function bindSettings() {
  const min = $<HTMLInputElement>("min-wait");
  const max = $<HTMLInputElement>("max-wait");
  const past = $<HTMLSelectElement>("context");
  const label = () => {
    $("min-out").textContent = `${settings.minWait.toFixed(2)}秒`;
    $("max-out").textContent = `${settings.maxWait.toFixed(1)}秒`;
  };
  min.valueAsNumber = settings.minWait;
  max.valueAsNumber = settings.maxWait;
  past.value = String(settings.contextSeconds);
  min.oninput = max.oninput = past.onchange = () => {
    settings.minWait = min.valueAsNumber;
    settings.maxWait = max.valueAsNumber;
    settings.contextSeconds = Number(past.value);
    label();
    if (models) post({ type: "settings", settings });
  };
  label();
}

// 開発中だけ、タイムラインのデータを取り出せるようにする。動作例(src/ui/example.json)はこれで記録した
if (import.meta.env.DEV) Object.assign(globalThis, { scoreData: () => data });

bindSettings();
showExample();
void showCosts();

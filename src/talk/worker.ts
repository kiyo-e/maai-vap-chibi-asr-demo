/** chibi-llmで返答を生成し、できた文から順にchibi-ttsで音声にする。 */
import { resolve } from "chibi-runtime";
import { load as loadLlm, prompt } from "chibi-runtime/llm";
import { load as loadTts } from "chibi-runtime/tts";
import { load as loadYomi } from "chibi-runtime/yomi";
import { bytesOf } from "../models.ts";
import type { FromTalk, ToTalk } from "../messages.ts";
import type { Message } from "./conversation.ts";
import { phraseEnd, trimStart } from "./phrases.ts";

/** chibi-llmの学習に使われたキャラクター C01 の設定。 */
const CARD =
  "名前はミオ、年齢は十九歳、一人称はわたし、口調はやわらかいくだけた口調（〜だね、〜かな、〜よ）、" +
  "性格は明るく落ち着いていて、やさしい、好きなものは温かいお茶、部屋で育てている小さな観葉植物、苦手なものは朝早く起きること。";
const VOICE = "mio";
const NODS = ["うん。", "うんうん。", "へえ。"];

const post = (message: FromTalk, transfer: Transferable[] = []) => postMessage(message, { transfer });

let chat: Awaited<ReturnType<typeof loadLlm>>;
let speaker: Awaited<ReturnType<typeof loadTts>>;
let active = 0;
let busy = false;

/** 届いているメッセージ(キャンセルや次のリクエスト)を先に処理させる。setTimeoutは4 ms以上待たされるため使わない。 */
const channel = new MessageChannel();
const waiting: (() => void)[] = [];
channel.port1.onmessage = () => waiting.shift()?.();
const breathe = () => new Promise<void>((resolve) => {
  waiting.push(resolve);
  channel.port2.postMessage(null);
});

const speak = (text: string) => trimStart(speaker.speak(text, { voice: VOICE }).audio, speaker.sampleRate);
const encode = (messages: Message[]) => chat.llm.encode(prompt(chat.chat, CARD, messages));
/** 最後の発話がまだ続く前提で、そこまでの内容をchibi-llmに事前入力しておく。次の返答では同じ部分を読み直さずに済む。 */
const warm = (messages: Message[]) => chat.llm.begin(chat.llm.encode(prompt(chat.chat, CARD, messages).slice(0, -chat.chat.assistant.length)));

async function reply(request: number, messages: Message[]) {
  const started = performance.now();
  const { llm, sampling: s } = chat;
  let phrases = 0;
  const say = (text: string) => {
    let samples: Float32Array<ArrayBuffer>;
    try {
      samples = speak(text);
    } catch {
      return; // 記号だけなど読み上げられない文はスキップする
    }
    phrases++;
    post({ type: "phrase", request, text, samples, rate: speaker.sampleRate, ms: performance.now() - started }, [samples.buffer]);
  };

  llm.begin(encode(messages));
  const ids: number[] = [];
  let text = "";
  let spoken = 0;
  while (ids.length < s.max_new_tokens) {
    await breathe();
    if (active !== request) return;
    const id = llm.next(s.temperature, s.top_k, s.top_p, s.repetition_penalty);
    if (id < 0) break;
    ids.push(id);
    text = llm.decode(ids).trimStart();
    const end = phraseEnd(text, spoken);
    if (end === null) continue;
    say(text.slice(spoken, end));
    spoken = end;
  }
  if (text.slice(spoken).trim()) say(text.slice(spoken).trim());
  if (!phrases) say(NODS[0]);
  post({ type: "done", request });

  // 相手が話している間に終わるよう、ここまでの会話を事前入力しておく
  await breathe();
  if (active === request) warm([...messages, { role: "assistant", content: text.trim() }, { role: "user", content: "" }]);
}

onmessage = async ({ data }: MessageEvent<ToTalk>) => {
  try {
    if (data.type === "generate") {
      active = data.request;
      await breathe();
      if (active !== data.request) return;
      busy = true;
      await reply(data.request, data.messages);
      if (active === data.request) busy = false;
    } else if (data.type === "warm") {
      if (!busy) warm(data.messages);
    } else if (data.type === "cancel") {
      active = 0;
      busy = false;
    } else {
      const started = performance.now();
      const received = new Map<string, number>();
      const progress = (name: string) => (fraction: number) => {
        received.set(name, fraction * resolve(name).file.size);
        post({ type: "progress", fraction: [...received.values()].reduce((a, b) => a + b, 0) / bytesOf("talk") });
      };
      [chat, speaker] = await Promise.all([
        loadLlm("chibi-llm", { progress: progress("chibi-llm") }),
        loadYomi("chibi-yomi", { progress: progress("chibi-yomi") }).then((reader) => {
          progress("chibi-yomi:words")(1); // 一緒にダウンロードされる単語表は進捗が通知されない
          return loadTts("chibi-tts", { reader, progress: progress("chibi-tts") });
        }),
      ]);
      const nods = NODS.map((text) => ({ text, samples: speak(text) }));
      warm([{ role: "user", content: "" }]);
      post({ type: "nods", nods, rate: speaker.sampleRate });
      post({ type: "ready", ms: performance.now() - started });
    }
  } catch (error) {
    post({ type: "error", message: String(error) });
  }
};

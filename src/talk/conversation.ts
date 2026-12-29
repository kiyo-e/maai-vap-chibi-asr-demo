/**
 * 会話の進行を管理する。VAP・文字起こし・音声再生からのイベントを受け取り、次のアクションを返す。
 * 音声やモデルを直接扱わないため、単体でテストできる。
 */
import type { CutReason } from "../vap/endpointer.ts";

export interface Message {
  role: "user" | "assistant";
  content: string;
}

export type Action =
  /** 返答の生成を開始する。前のリクエストは破棄し、"play" を受け取るまで音声を再生しない。 */
  | { type: "generate"; request: number; messages: Message[] }
  | { type: "cancel" }
  /** 話している間の途中経過を事前入力しておき、返答の生成を始めるまでの時間を短縮する。 */
  | { type: "warm"; messages: Message[] }
  | { type: "play"; request: number }
  /** AIの音声を途中で停止する。 */
  | { type: "hush" }
  | { type: "nod" };

/** 区切られた発話の扱い。turn: 返答する / nod: AIの発話へのあいづち / more: 続きを待つ / none: 停止 */
export type Role = "turn" | "nod" | "more" | "none";

/** AIの音声に重なった有声フレームがこの数(0.48秒)に達したら、あいづちではなく割り込みとみなす。 */
export const TAKEOVER = 6;
/** 先読み中や再生待ちの返答は、有声フレームがこの数に達してから破棄する。1フレームだけの揺れでは破棄しない。 */
const RESUMED = 2;
/**
 * AIがあいづちを打つ条件: 続けて話した長さ(1.6秒)、間の長さ(0.4秒)、「まだ続く」の確率。
 * 無音になった直後は確率がまだ高いため、早いタイミングで打つと話し終わりにもあいづちが出てしまい、返答が遅れる。
 */
const NOD_AFTER = 20;
const NOD_PAUSE = 5;
const NOD_P_NOW = 0.8;

interface Reply {
  request: number;
  /** この返答の対象となる発話。 */
  text: string;
  released: boolean;
  sounding: boolean;
  /** 生成をリクエストしたあとに検出された有声フレーム数。 */
  resumed: number;
}

/** 句読点の違いだけなら、同じ文とみなす。 */
const plain = (text: string) => text.replace(/[、。！？!?\s]/g, "");

export class Conversation {
  private readonly history: Message[] = [];
  /** 区切られたものの、まだ返答が再生されていない発話。 */
  private unanswered = "";
  private reply: Reply | null = null;
  private requests = 0;
  private open = false;
  private voiced = 0;
  private silent = 0;
  private sinceNod = 0;
  private readonly roles = new Map<number, Role>();

  get aiSpeaking(): boolean {
    return this.reply?.sounding ?? false;
  }

  userStarted() {
    this.open = true;
    this.voiced = this.silent = 0;
  }

  userDiscarded() {
    this.open = false;
  }

  /** 80 msごとに呼ばれる。`voice` は、このフレームでユーザーが発声しているかを表す。 */
  frame(voice: boolean, pNow: number): Action[] {
    if (!this.open) return [];
    if (!voice) {
      this.silent++;
      if (this.aiSpeaking || this.silent !== NOD_PAUSE || this.sinceNod < NOD_AFTER || pNow < NOD_P_NOW) return [];
      this.sinceNod = 0;
      return [{ type: "nod" }];
    }
    this.silent = 0;
    this.voiced++;
    if (!this.reply) {
      this.sinceNod++;
      return [];
    }
    if (this.reply.sounding) return this.voiced >= TAKEOVER ? [{ type: "hush" }] : [];
    this.sinceNod++;
    if (++this.reply.resumed < RESUMED) return [];
    this.reply = null;
    return [{ type: "cancel" }];
  }

  /** 話している途中の文字起こしを受け取る。 */
  partial(text: string): Action[] {
    return text && !this.reply ? [{ type: "warm", messages: this.with(this.unanswered + text) }] : [];
  }

  /** 無音になった時点までの文字起こしを受け取り、話し終わりが確定する前に返答の先読みを始める。 */
  draft(text: string): Action[] {
    if (!text || this.aiSpeaking) return [];
    return this.ask(this.unanswered + text, false);
  }

  /** 発話が区切られたときに呼ばれる。文字起こし結果は少し遅れて `heard` に届く。 */
  userCut(id: number, reason: CutReason): Role {
    this.open = false;
    const role = reason === "stop" ? "none" : this.aiSpeaking ? "nod" : reason === "length" ? "more" : "turn";
    this.roles.set(id, role);
    return role;
  }

  heard(id: number, text: string): Action[] {
    const role = this.roles.get(id);
    this.roles.delete(id);
    if (role === "nod" || role === "none" || role === undefined) return [];
    this.unanswered += text;
    if (this.aiSpeaking) return [];
    // 認識結果を待つ間にまた話し始めたら、続きと合わせて返答する
    const goingOn = role === "more" || (this.open && this.voiced >= RESUMED);
    if (goingOn || !text) {
      if (!this.reply || this.reply.sounding) return [];
      this.reply = null;
      return [{ type: "cancel" }];
    }
    this.sinceNod = 0;
    return this.ask(this.unanswered, true);
  }

  /** 返答の最初の音声が再生され始めたときに呼ばれる。 */
  aiStarted(request: number) {
    if (this.reply?.request !== request) return;
    this.reply.sounding = true;
    this.add("user", this.unanswered);
    this.unanswered = "";
    this.voiced = 0;
  }

  /** 返答の再生が終わった、または途中で停止されたときに呼ばれる。`spoken` には最後まで再生された文だけが入る。 */
  aiFinished(spoken: string) {
    this.reply = null;
    this.add("assistant", spoken);
  }

  private ask(text: string, released: boolean): Action[] {
    const play = released && !this.reply?.released;
    if (this.reply && plain(this.reply.text) === plain(text)) {
      this.reply.resumed = 0;
      this.reply.released ||= released;
      return play ? [{ type: "play", request: this.reply.request }] : [];
    }
    const request = ++this.requests;
    this.reply = { request, text, released, sounding: false, resumed: 0 };
    const generate: Action = { type: "generate", request, messages: this.with(text) };
    return released ? [generate, { type: "play", request }] : [generate];
  }

  /** 会話モデルの書式に合わせ、user と assistant が必ず交互に並ぶようにする。 */
  private with(text: string): Message[] {
    const messages = this.history.map((message) => ({ ...message }));
    const last = messages.at(-1);
    if (last?.role === "user") last.content += text;
    else messages.push({ role: "user", content: text });
    return messages;
  }

  private add(role: Message["role"], content: string) {
    if (!content) return;
    const last = this.history.at(-1);
    if (last?.role === role) last.content += content;
    else this.history.push({ role, content });
  }
}

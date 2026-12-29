/**
 * 会話の進行。VAP・文字起こし・再生の出来事を受け取り、次にすることを返す。
 * 音やモデルには触れないので、これだけでテストできる。
 */
import type { CutReason } from "../vap/endpointer.ts";

export interface Message {
  role: "user" | "assistant";
  content: string;
}

export type Action =
  /** 返答を作り始める。前に頼んだ分は捨てる。声は "play" まで鳴らさない。 */
  | { type: "generate"; request: number; messages: Message[] }
  | { type: "cancel" }
  /** 話している途中の文を先に読ませ、返答を作り始めるまでの時間を縮める。 */
  | { type: "warm"; messages: Message[] }
  | { type: "play"; request: number }
  /** AIの声を途中で止める。 */
  | { type: "hush" }
  | { type: "nod" };

/** 区切られた発話の扱い。turn: 返事をする / nod: AIの話への相槌 / more: 続きを待つ / none: 停止 */
export type Role = "turn" | "nod" | "more" | "none";

/** AIの声に重なった有声フレームがこの数(0.48秒)に達したら、相槌ではなく割り込みとみなす。 */
export const TAKEOVER = 6;
/** 先読みや再生待ちの返答を捨てるのは、声がこの数だけ戻ってから。1フレームだけの揺れでは捨てない。 */
const RESUMED = 2;
/**
 * AIが相槌を打つ条件: 続けて話した長さ(1.6秒)、間の長さ(0.4秒)、「まだ続く」の確率。
 * 間に入った直後の確率はまだ高いので、早く打つと話し終わりにも打ってしまい、返事が遅れる。
 */
const NOD_AFTER = 20;
const NOD_PAUSE = 5;
const NOD_P_NOW = 0.8;

interface Reply {
  request: number;
  /** この返答が答えている発話。 */
  text: string;
  released: boolean;
  sounding: boolean;
  /** 頼んだあとに戻ってきた有声フレームの数。 */
  resumed: number;
}

/** 句読点の違いだけなら、同じ文とみなす。 */
const plain = (text: string) => text.replace(/[、。！？!?\s]/g, "");

export class Conversation {
  private readonly history: Message[] = [];
  /** 区切られたが、まだ返事が声になっていない発話。 */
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

  /** 80 msごと。`voice` は、このフレームでユーザーが声を出しているか。 */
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

  /** 話している途中の文字起こし。 */
  partial(text: string): Action[] {
    return text && !this.reply ? [{ type: "warm", messages: this.with(this.unanswered + text) }] : [];
  }

  /** 声が途切れた時点までの文字起こし。話し終わりと決まる前に、返答を作り始める。 */
  draft(text: string): Action[] {
    if (!text || this.aiSpeaking) return [];
    return this.ask(this.unanswered + text, false);
  }

  /** 発話が区切られた。文字起こしは少し遅れて `heard` に届く。 */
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
    // 認識を待つ間にまた話し始めたら、続きと合わせて答える
    const goingOn = role === "more" || (this.open && this.voiced >= RESUMED);
    if (goingOn || !text) {
      if (!this.reply || this.reply.sounding) return [];
      this.reply = null;
      return [{ type: "cancel" }];
    }
    this.sinceNod = 0;
    return this.ask(this.unanswered, true);
  }

  /** 返答の最初の声が鳴り始めた。 */
  aiStarted(request: number) {
    if (this.reply?.request !== request) return;
    this.reply.sounding = true;
    this.add("user", this.unanswered);
    this.unanswered = "";
    this.voiced = 0;
  }

  /** 返答が終わった、または止められた。`spoken` は最後まで声になった文だけ。 */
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

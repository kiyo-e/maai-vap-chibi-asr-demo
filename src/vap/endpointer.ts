/** VAPの1フレーム(80 ms)ごとの出力から、発話の開始と区切りを判定する。 */

export const FRAME_SECONDS = 0.08;

export interface VapFrame {
  /** 次の0〜720 msに自分(マイク側)が発話権を持つ確率。 */
  pNow: number;
  /** 720〜2400 ms先に自分が発話権を持つ確率。 */
  pFuture: number;
  /** いま自分が声を出している確率。 */
  vad: number;
}

export interface EndpointOptions {
  /** VAPが「話し終わった」と予測しているとき(pNow = 0)の無音の待機時間(秒)。 */
  minWait: number;
  /** VAPが「まだ話す」と予測しているとき(pNow = 1)の無音の待機時間(秒)。 */
  maxWait: number;
}

/** 実際の対話音声で、誤って区切る割合と待機時間のバランスがよかった値(READMEを参照)。 */
export const DEFAULTS: EndpointOptions = { minWait: 0.2, maxWait: 1.5 };

const EXPONENT = 3;
/** vad がこの値を超えたら声が出ているとみなす。 */
export const SPEAKING = 0.5;
/** 比較用: 無音の長さだけで区切る方式の代表値。 */
export const FIXED_SILENCE = 0.6;
/** chibi-asrが一度に認識できるのは20秒まで。 */
export const LONGEST = 18;
/** これより短い声(3フレーム未満)は物音とみなす。 */
const FEWEST_SPEECH = 3;

export type CutReason = "vap" | "length" | "stop";

export interface Cut {
  /** 発話の最初と最後の有声フレーム(両端を含む)。 */
  firstSpeech: number;
  lastSpeech: number;
  reason: CutReason;
  /** 無音になってから区切るまでの秒数。 */
  waited: number;
  /** 区切りを判定した時点の pNow。 */
  pNow: number;
  /** 発話の途中にあった、一定の無音時間で区切る方式なら区切られていた間(ま)の数。 */
  heldPauses: number;
}

export type EndpointEvent =
  | { type: "start"; frame: number }
  | { type: "held"; frame: number }
  | { type: "discard" }
  | ({ type: "cut" } & Cut);

export function requiredWait(pNow: number, { minWait, maxWait }: EndpointOptions): number {
  return minWait + Math.max(0, maxWait - minWait) * pNow ** EXPONENT;
}

export class Endpointer {
  options: EndpointOptions;
  private frame = -1;
  private open = false;
  private firstSpeech = 0;
  private lastSpeech = 0;
  private speechFrames = 0;
  private heldPauses = 0;
  private previous = 1;

  constructor(options: EndpointOptions = DEFAULTS) {
    this.options = options;
  }

  get speaking(): boolean {
    return this.open;
  }

  /** 発話の途中で無音になってからのフレーム数。声が出ているときや物音とみなす短さのときは0。 */
  get pause(): number {
    return this.open && this.speechFrames >= FEWEST_SPEECH ? this.frame - this.lastSpeech : 0;
  }

  /** 現在の発話の最初と最後の有声フレーム。 */
  get span(): { firstSpeech: number; lastSpeech: number } {
    return { firstSpeech: this.firstSpeech, lastSpeech: this.lastSpeech };
  }

  push({ pNow, vad }: VapFrame): EndpointEvent[] {
    this.frame++;
    const smoothed = (this.previous + pNow) / 2;
    this.previous = pNow;

    if (vad > SPEAKING) {
      const events: EndpointEvent[] = [];
      if (!this.open) {
        this.open = true;
        this.firstSpeech = this.frame;
        this.speechFrames = this.heldPauses = 0;
        events.push({ type: "start", frame: this.frame });
      } else if ((this.frame - 1 - this.lastSpeech) * FRAME_SECONDS >= FIXED_SILENCE - 1e-6) {
        this.heldPauses++;
        events.push({ type: "held", frame: this.lastSpeech + Math.ceil(FIXED_SILENCE / FRAME_SECONDS) });
      }
      this.lastSpeech = this.frame;
      this.speechFrames++;
      if ((this.frame - this.firstSpeech + 1) * FRAME_SECONDS >= LONGEST) events.push(this.close("length", pNow));
      return events;
    }

    if (!this.open) return [];
    const waited = (this.frame - this.lastSpeech) * FRAME_SECONDS;
    // 無音になった直後は、直前の有声フレームの値を平均に混ぜない
    const score = this.frame - this.lastSpeech === 1 ? pNow : smoothed;
    return waited >= requiredWait(score, this.options) - 1e-6 ? [this.close("vap", score)] : [];
  }

  /** 録音を終了する。話している途中なら、そこまでを1つの発話として閉じる。 */
  finish(): EndpointEvent[] {
    return this.open ? [this.close("stop", this.previous)] : [];
  }

  private close(reason: CutReason, pNow: number): EndpointEvent {
    this.open = false;
    if (this.speechFrames < FEWEST_SPEECH) return { type: "discard" };
    const { firstSpeech, lastSpeech, heldPauses } = this;
    return { type: "cut", firstSpeech, lastSpeech, reason, waited: (this.frame - lastSpeech) * FRAME_SECONDS, pNow, heldPauses };
  }
}

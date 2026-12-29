/**
 * 会話のタイムライン。上に自分、下にAIの音声と発話を、話した時刻の位置に配置する。
 * 間の帯は、次にどちらが話すかというVAPの予測(p_now)を2色の割合で表す。
 */
import { FRAME_SECONDS, type VapFrame } from "../vap/endpointer.ts";

export interface Point extends VapFrame {
  peak: number;
  otherPeak: number;
}
/** 発話のまとまり。`first` と `last` はフレーム番号(小数でもよい)。話している途中なら `last` は null。 */
export interface Span {
  lane: "own" | "ai";
  first: number;
  last: number | null;
  text: string;
}
export interface ScoreData {
  /** 相手(AI)がいるか。いない場合は、自分の音声と帯だけを描く。 */
  dialogue: boolean;
  points: Point[];
  spans: Span[];
  /** 待機した秒数。`frame` は無音になった位置。 */
  waits: { frame: number; seconds: number }[];
  /** 無音0.6秒で固定して区切る方式なら切れていた位置。 */
  held: number[];
}

export const emptyScore = (dialogue: boolean): ScoreData => ({ dialogue, points: [], spans: [], waits: [], held: [] });

const PIXELS_PER_SECOND = 56;
const DX = PIXELS_PER_SECOND * FRAME_SECONDS;
const LEFT = 84;
const LINE = 18;
const LINES = 3;
const OWN = { text: 16, wave: 16 + LINE * LINES + 6 };
const WAVE = 32;
const BAND = { top: OWN.wave + WAVE + 4, height: 56 };
const AI = { wave: BAND.top + BAND.height + 4, text: BAND.top + BAND.height + 4 + WAVE + 8 };
const AXIS = 22;
const HEIGHT = { solo: BAND.top + BAND.height + 6 + AXIS, dialogue: AI.text + LINE * LINES + 2 + AXIS };

const words = new Intl.Segmenter("ja", { granularity: "word" });

/** 間を置かずに続く発話(1つの返答の文どうし)を1つにまとめる。 */
function joined(spans: Span[]): Span[] {
  const result: Span[] = [];
  for (const span of spans) {
    const before = result.at(-1);
    if (before?.last != null && span.first - before.last < 1) Object.assign(before, { last: span.last, text: before.text + span.text });
    else result.push({ ...span });
  }
  return result;
}

export class Score {
  private data = emptyScore(true);
  /** リアルタイムに動くタイムラインか。動くときは、最新の発話が収まる余白を右側に残す。 */
  private moving = false;
  private readonly canvas: HTMLCanvasElement;
  private readonly tooltip: HTMLElement;
  private hover: number | null = null;
  private scheduled = false;

  constructor(canvas: HTMLCanvasElement, tooltip: HTMLElement) {
    this.canvas = canvas;
    this.tooltip = tooltip;
    new ResizeObserver(() => this.draw()).observe(canvas);
    matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => this.draw());
    canvas.addEventListener("pointermove", (event) => {
      this.hover = event.offsetX;
      this.draw();
    });
    canvas.addEventListener("pointerleave", () => {
      this.hover = null;
      this.draw();
    });
  }

  show(data: ScoreData, moving: boolean) {
    this.data = data;
    this.moving = moving;
    this.canvas.style.height = `${data.dialogue ? HEIGHT.dialogue : HEIGHT.solo}px`;
    this.draw();
  }

  draw() {
    if (this.scheduled) return;
    this.scheduled = true;
    requestAnimationFrame(() => {
      this.scheduled = false;
      this.paint();
    });
  }

  private paint() {
    const { canvas } = this;
    const { dialogue, points, held } = this.data;
    let { spans, waits } = this.data;
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    const ratio = devicePixelRatio;
    if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
    }
    const g = canvas.getContext("2d")!;
    const style = getComputedStyle(canvas);
    const color = (name: string) => style.getPropertyValue(name).trim();
    const font = (size: number, weight = 400) => { g.font = `${weight} ${size}px ${style.fontFamily}`; };
    g.setTransform(ratio, 0, 0, ratio, 0, 0);
    g.clearRect(0, 0, width, height);
    g.textBaseline = "middle";

    const ahead = this.moving ? Math.min(180, width * 0.28) : 0;
    const visible = Math.floor((width - LEFT - ahead) / DX);
    let start = Math.max(0, points.length - visible);
    if (!this.moving) {
      // 静止表示のタイムラインは、発話の途中からにならないよう、自分の発話の先頭から見せる
      start = Math.max(0, ...spans.filter(({ lane, first }) => lane === "own" && first - 3 <= start).map(({ first }) => Math.floor(first) - 3));
      spans = spans.filter(({ first }) => first >= start);
      waits = waits.filter(({ frame }) => frame >= start);
    }
    const x = (frame: number) => LEFT + (frame - start) * DX;
    const bottom = BAND.top + BAND.height;

    g.save();
    g.beginPath();
    g.rect(LEFT, 0, width - LEFT, height);
    g.clip();

    // 時間の目盛り
    font(11);
    g.fillStyle = color("--ink-2");
    g.textAlign = "center";
    const first = Math.ceil((start * FRAME_SECONDS) / 5) * 5;
    for (let s = first; x(s / FRAME_SECONDS) < width; s += 5) {
      const at = x(s / FRAME_SECONDS);
      g.textAlign = at < LEFT + 12 ? "left" : "center";
      g.fillText(`${s}秒`, at, height - AXIS / 2);
    }

    // 帯: 上から p_now の割合だけ自分の色、残りは相手(文字起こしだけのときは「話し終わり」)の色
    g.fillStyle = color("--strip");
    g.fillRect(LEFT, BAND.top, width - LEFT, BAND.height);
    const own = color("--you");
    const other = color(dialogue ? "--ai" : "--rest");
    for (let i = start; i < points.length; i++) {
      const split = points[i].pNow * BAND.height;
      g.fillStyle = own;
      g.fillRect(x(i), BAND.top, DX + 0.5, split);
      g.fillStyle = other;
      g.fillRect(x(i), BAND.top + split, DX + 0.5, BAND.height - split);
    }

    // 音量(フレームごとの最大振幅)
    const bar = (peak: number) => Math.max(1, Math.min(1, peak * 1.6) * WAVE);
    for (let i = start; i < points.length; i++) {
      g.fillStyle = own;
      g.fillRect(x(i) + 0.5, OWN.wave + WAVE - bar(points[i].peak), DX - 1, bar(points[i].peak));
      if (!dialogue) continue;
      g.fillStyle = color("--ai");
      g.fillRect(x(i) + 0.5, AI.wave, DX - 1, bar(points[i].otherPeak));
    }

    // 無音0.6秒で固定して区切る方式なら切れていた位置
    g.strokeStyle = color("--ink");
    g.lineWidth = 1;
    g.setLineDash([3, 3]);
    for (const frame of held) {
      const at = Math.round(x(frame + 1)) + 0.5;
      g.beginPath();
      g.moveTo(at, OWN.wave);
      g.lineTo(at, bottom);
      g.stroke();
    }
    g.setLineDash([]);

    // 無音になってから区切るまでの待機時間
    font(12, 600);
    g.textAlign = "left";
    for (const { frame, seconds } of waits) {
      const from = x(frame);
      const to = from + (seconds / FRAME_SECONDS) * DX;
      const y = OWN.wave + WAVE - 5;
      g.strokeStyle = g.fillStyle = color("--ink");
      g.lineWidth = 2;
      g.beginPath();
      g.moveTo(from + 1, y);
      g.lineTo(to, y);
      g.moveTo(to, y - 4);
      g.lineTo(to, y + 4);
      g.stroke();
      // 波形に重なっても読めるよう、文字の縁を背景色で抜く
      const label = `${seconds.toFixed(2)}秒`;
      g.strokeStyle = color("--page");
      g.lineWidth = 5;
      g.lineJoin = "round";
      g.strokeText(label, from + 2, y - 13);
      g.fillText(label, from + 2, y - 13);
    }

    // 発話テキスト
    font(13, 500);
    g.fillStyle = color("--ink");
    for (const lane of ["own", "ai"] as const) {
      const placed = joined(spans.filter((span) => span.lane === lane));
      let free = -Infinity;
      for (const [i, { first, last, text }] of placed.entries()) {
        // 前の発話が長引いていたら、その右に並べる
        const from = Math.max(x(first), free);
        const until = x(last ?? points.length);
        const next = placed[i + 1] ? x(placed[i + 1].first) - 8 : Infinity;
        // 短い発話のテキストは、次の発話か、少し先までの空きにはみ出してよい
        const edge = this.moving ? Infinity : width - 4;
        const room = Math.min(next, edge, Math.max(until, from + 150)) - from;
        if (Math.max(from + room, until) < LEFT - 200) continue;
        const lines = this.wrap(g, text, Math.max(room, 40));
        const top = lane === "ai" ? AI.text : OWN.text + (LINES - lines.length) * LINE;
        lines.forEach((line, n) => g.fillText(line, from, top + (n + 0.5) * LINE));
        free = from + Math.max(0, ...lines.map((line) => g.measureText(line).width)) + 6;
      }
    }
    g.restore();

    this.paintLabels(g, color, font);
    this.paintHover(g, { start, x, width, height, color });
  }

  /** 左端の見出し。帯の色が何を表すかも、ここで示す。 */
  private paintLabels(g: CanvasRenderingContext2D, color: (name: string) => string, font: (size: number, weight?: number) => void) {
    const { dialogue } = this.data;
    const row = (text: string, y: number, swatch?: string) => {
      if (swatch) {
        g.fillStyle = swatch;
        g.fillRect(0, y - 5, 10, 10);
      }
      g.fillStyle = color("--ink");
      g.fillText(text, swatch ? 15 : 0, y);
    };
    g.textAlign = "left";
    font(13, 600);
    row(dialogue ? "あなた" : "話者", OWN.wave + WAVE - 8);
    if (dialogue) row("AI", AI.wave + 8);
    font(11);
    row(dialogue ? "あなたの番" : "まだ続く", BAND.top + 10, color("--you"));
    row(dialogue ? "AIの番" : "話し終わり", BAND.top + BAND.height - 10, color(dialogue ? "--ai" : "--rest"));
  }

  private readonly wrapped = new Map<string, string[]>();

  /** 単語の切れ目で折り返す。句読点は前の語につけ、入りきらない分は「…」にする。 */
  private wrap(g: CanvasRenderingContext2D, text: string, width: number): string[] {
    const key = `${Math.round(width)} ${text}`;
    const kept = this.wrapped.get(key);
    if (kept) return kept;
    const lines = [""];
    for (const { segment, isWordLike } of words.segment(text)) {
      const line = lines[lines.length - 1];
      if (line && isWordLike && g.measureText(line + segment).width > width) lines.push(segment);
      else lines[lines.length - 1] += segment;
    }
    if (lines.length > LINES) {
      lines.length = LINES;
      lines[LINES - 1] = `${lines[LINES - 1].slice(0, -1)}…`;
    }
    if (this.wrapped.size > 500) this.wrapped.clear();
    this.wrapped.set(key, lines);
    return lines;
  }

  private paintHover(
    g: CanvasRenderingContext2D,
    { start, x, width, height, color }:
      { start: number; x: (f: number) => number; width: number; height: number; color: (n: string) => string },
  ) {
    const index = this.hover === null ? -1 : start + Math.floor((this.hover - LEFT) / DX);
    const point = this.data.points[index];
    this.tooltip.hidden = !point || index < start;
    if (this.tooltip.hidden) return;
    const at = x(index + 0.5);
    g.strokeStyle = color("--ink");
    g.lineWidth = 1;
    g.beginPath();
    g.moveTo(at, OWN.wave);
    g.lineTo(at, height - AXIS);
    g.stroke();
    const row = (label: string, value: string) => {
      const div = document.createElement("div");
      const strong = document.createElement("strong");
      strong.textContent = value;
      div.append(label, strong);
      return div;
    };
    this.tooltip.replaceChildren(
      row("時刻", `${(index * FRAME_SECONDS).toFixed(2)}秒`),
      row("p_now", point.pNow.toFixed(2)),
      row("p_future", point.pFuture.toFixed(2)),
      row("vad", point.vad.toFixed(2)),
    );
    this.tooltip.style.left = `${at > width - 160 ? at - 142 : at + 12}px`;
  }
}

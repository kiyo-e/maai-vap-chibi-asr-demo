import type { Message } from "./talk/conversation.ts";
import type { EndpointEvent, EndpointOptions, VapFrame } from "./vap/endpointer.ts";

export interface Settings extends EndpointOptions {
  /** VAPが参照する過去の時間(秒)。 */
  contextSeconds: number;
}

export type Loading = { type: "progress"; fraction: number } | { type: "ready"; ms: number } | { type: "error"; message: string };

/** 収音のworkletから届く、同じ時刻の2つの音。`at` は先頭サンプルの時刻(AudioContextの時計)。 */
export interface Captured {
  own: Float32Array;
  other: Float32Array;
  at: number;
}

export type ToVap =
  | { type: "load"; asr: MessagePort }
  | { type: "settings"; settings: Settings }
  /** `drafts`: 声が途切れるたびに、そこまでを先に文字起こしする。 */
  | { type: "start"; audio: MessagePort; rate: number; drafts: boolean }
  | { type: "stop" };

export type FromVap =
  | Loading
  /** 最初のフレームの先頭時刻(AudioContextの時計)。 */
  | { type: "origin"; at: number }
  /** `peak` と `otherPeak` は自分とAIの音声の最大振幅、`ms` は推論時間、`behind` は処理待ち音声の秒数。 */
  | ({ type: "frame"; peak: number; otherPeak: number; ms: number; behind: number } & VapFrame)
  | { type: "endpoint"; id: number; event: EndpointEvent }
  | { type: "stopped" };

/** VAPのWorkerからASRのWorkerへ。`id` は発話の通し番号、`key` は最後の有声フレームの番号。 */
export type VapToAsr =
  | { type: "begin"; id: number; samples: Float32Array }
  | { type: "feed"; samples: Float32Array }
  | { type: "discard" }
  | { type: "draft"; id: number; key: number; samples: Float32Array }
  | { type: "recognize"; id: number; key: number; samples: Float32Array };

export type ToAsr = { type: "load"; vap: MessagePort };

export type FromAsr =
  | Loading
  | { type: "partial"; id: number; text: string }
  | { type: "draft"; id: number; text: string }
  | { type: "final"; id: number; text: string; seconds: number; ms: number };

export type ToTalk =
  | { type: "load" }
  | { type: "generate"; request: number; messages: Message[] }
  | { type: "warm"; messages: Message[] }
  | { type: "cancel" };

export type FromTalk =
  | Loading
  /** あいづちの声。 */
  | { type: "nods"; nods: { text: string; samples: Float32Array<ArrayBuffer> }[]; rate: number }
  /** 返答の一区切り。`ms` は、要求を受けてからこの音声が生成されるまでの時間。 */
  | { type: "phrase"; request: number; text: string; samples: Float32Array<ArrayBuffer>; rate: number; ms: number }
  | { type: "done"; request: number };

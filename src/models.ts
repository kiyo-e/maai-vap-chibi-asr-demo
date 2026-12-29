/** ダウンロードするモデルの総容量と、このブラウザに未保存の容量を管理する。 */
import { resolve } from "chibi-runtime";
import wasmUrl from "onnxruntime-web/ort-wasm-simd-threaded.wasm?url";
import vapUrl from "./assets/vap_v3_small_mc_jp_kyoto.onnx?url";
import { SITE_BYTES } from "./sizes.ts";

export type Part = "vap" | "asr" | "talk";

/** Hugging Faceからダウンロードするモデル。chibi-runtimeがCache Storageに保存する。 */
const HUB: Record<Part, string[]> = {
  vap: [],
  asr: ["chibi-asr"],
  talk: ["chibi-llm", "chibi-tts", "chibi-yomi", "chibi-yomi:words"],
};
/** このサイトからダウンロードするファイルはブラウザの通常キャッシュに保存される。中身が変わるとURLも変わる。 */
const SITE = `${wasmUrl} ${vapUrl}`;
const SITE_KEY = "loaded-site-files";

const files = (part: Part) => HUB[part].map((name) => resolve(name).file);
export const bytesOf = (part: Part) => files(part).reduce((sum, { size }) => sum + size, part === "vap" ? SITE_BYTES : 0);

/** ブラウザに未保存のバイト数を返す。確認できない場合はすべてダウンロードするものとして計算する。 */
export async function missingBytes(part: Part): Promise<number> {
  try {
    if (part === "vap") return localStorage.getItem(SITE_KEY) === SITE ? 0 : SITE_BYTES;
    const kept = (await (await caches.open("chibi-runtime")).keys()).map(({ url }) => url);
    return files(part).reduce((sum, { size, sha256 }) => sum + (kept.some((url) => url.includes(sha256)) ? 0 : size), 0);
  } catch {
    return bytesOf(part);
  }
}

export function rememberSiteFiles() {
  try {
    localStorage.setItem(SITE_KEY, SITE);
  } catch {
    // 保存できない環境では、次回もダウンロード容量を表示するだけにする
  }
}

export const megabytes = (bytes: number) => Math.round(bytes / 1e6);

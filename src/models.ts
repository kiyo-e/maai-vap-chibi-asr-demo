/** 読み込むモデルの容量と、このブラウザにまだ保存されていない分。 */
import { resolve } from "chibi-runtime";
import wasmUrl from "onnxruntime-web/ort-wasm-simd-threaded.wasm?url";
import vapUrl from "./assets/vap_v3_small_mc_jp_kyoto.onnx?url";
import { SITE_BYTES } from "./sizes.ts";

export type Part = "vap" | "asr" | "talk";

/** Hugging Faceから読み込むモデル。chibi-runtimeがCache Storageに保存する。 */
const HUB: Record<Part, string[]> = {
  vap: [],
  asr: ["chibi-asr"],
  talk: ["chibi-llm", "chibi-tts", "chibi-yomi", "chibi-yomi:words"],
};
/** このサイトから配信する分は、ブラウザの通常のキャッシュに入る。中身が変わればURLも変わる。 */
const SITE = `${wasmUrl} ${vapUrl}`;
const SITE_KEY = "loaded-site-files";

const files = (part: Part) => HUB[part].map((name) => resolve(name).file);
export const bytesOf = (part: Part) => files(part).reduce((sum, { size }) => sum + size, part === "vap" ? SITE_BYTES : 0);

/** まだ保存されていないバイト数。調べられないときは、すべて読み込むものとして計算する。 */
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
    // 保存できない設定なら、次回も読み込む量を表示するだけ
  }
}

export const megabytes = (bytes: number) => Math.round(bytes / 1e6);

/** 作りかけの返答を、読み上げられる所まで切り出す。 */

const ENDS = /[。！？!?\n]/;
/** 最初の一声だけは、この文字数を超えていれば読点でも区切り、早く声にする。 */
const FEWEST = 5;

/** `text` の `from` 文字目から始まる一区切りの終わり。まだ区切れなければ null。 */
export function phraseEnd(text: string, from: number): number | null {
  for (let i = from; i < text.length; i++) {
    if (ENDS.test(text[i])) {
      // 「！？」のように続く記号は、次の文字が来るまで分けずに待つ
      let end = i + 1;
      while (end < text.length && ENDS.test(text[end])) end++;
      return end;
    }
    if (from === 0 && text[i] === "、" && i >= FEWEST) return i + 1;
  }
  return null;
}

/** 先頭の無音を20 msだけ残して落とす。 */
export function trimStart(samples: Float32Array, rate: number): Float32Array<ArrayBuffer> {
  const first = samples.findIndex((v) => Math.abs(v) > 0.01);
  return new Float32Array(samples.subarray(Math.max(0, first - Math.round(rate * 0.02))));
}

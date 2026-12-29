import assert from "node:assert/strict";
import { test } from "node:test";
import { Resampler } from "../src/audio/resampler.ts";

function tone(rate: number, hertz: number, chunk: number): Float32Array {
  const resampler = new Resampler(rate);
  const input = Float32Array.from({ length: rate }, (_, i) => Math.sin((2 * Math.PI * hertz * i) / rate));
  const parts: number[] = [];
  for (let i = 0; i < input.length; i += chunk) parts.push(...resampler.push(input.subarray(i, i + chunk)));
  return Float32Array.from(parts);
}

for (const rate of [48000, 44100, 24000, 8000]) {
  test(`${rate} Hzの1 kHz正弦波を、位相と振幅を保って16 kHzに変換する`, () => {
    const output = tone(rate, 1000, 1024);
    assert.ok(Math.abs(output.length - 16000) < 100, `${output.length}サンプル`);
    let worst = 0;
    for (let n = 200; n < output.length - 200; n++) worst = Math.max(worst, Math.abs(output[n] - Math.sin((2 * Math.PI * 1000 * n) / 16000)));
    assert.ok(worst < 0.01, `最大誤差 ${worst}`);
  });
}

test("入力チャンクの長さが変わっても変換結果は同じになる", () => {
  assert.deepEqual(tone(48000, 440, 1024).slice(0, 15000), tone(48000, 440, 333).slice(0, 15000));
});

test("8 kHzを超える成分は折り返しを起こさずに減衰する", () => {
  const output = tone(48000, 11000, 1024).subarray(200, -200);
  assert.ok(Math.max(...output) < 0.01);
});

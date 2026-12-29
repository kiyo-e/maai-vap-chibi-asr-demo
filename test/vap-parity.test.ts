import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as ort from "onnxruntime-web/wasm";
import { HOP, VapStream } from "../src/vap/stream.ts";

const read = (path: string) => readFileSync(new URL(path, import.meta.url));

test("ブラウザ用のWASMで動かしたVAPの出力が、本家(PyTorch)の出力と一致する", async () => {
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.wasmBinary = read("../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm");
  const session = await ort.InferenceSession.create(read("../src/assets/vap_v3_small_mc_jp_kyoto.onnx"), { executionProviders: ["wasm"] });
  const reference = JSON.parse(read("./dialogue.reference.json").toString()) as number[][];
  const wav = read("../public/samples/dialogue.wav");
  const data = wav.indexOf("data") + 8;
  const samples = Float32Array.from({ length: (wav.length - data) >> 1 }, (_, i) => wav.readInt16LE(data + 2 * i) / 32768);

  const stream = new VapStream(session, ort.Tensor);
  let worst = 0;
  for (const [t, expected] of reference.entries()) {
    const { pNow, pFuture, vad } = await stream.push(samples.slice(t * HOP, (t + 1) * HOP));
    [pNow, pFuture, vad].forEach((value, i) => { worst = Math.max(worst, Math.abs(value - expected[i])); });
  }
  assert.ok(reference.length > 250);
  assert.ok(worst < 0.01, `最大誤差 ${worst}`);
  console.log(`${reference.length}フレーム、最大誤差 ${worst.toFixed(4)}`);
});

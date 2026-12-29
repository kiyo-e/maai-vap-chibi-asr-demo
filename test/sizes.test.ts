import assert from "node:assert/strict";
import { statSync } from "node:fs";
import { test } from "node:test";
import { ORT_BYTES, VAP_BYTES } from "../src/sizes.ts";

const size = (path: string) => statSync(new URL(path, import.meta.url)).size;

test("画面に表示する容量が、実際のファイルサイズと一致する", () => {
  assert.equal(size("../src/assets/vap_v3_small_mc_jp_kyoto.onnx"), VAP_BYTES);
  assert.equal(size("../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm"), ORT_BYTES);
});

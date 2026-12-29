import { defineConfig } from "vite";

export default defineConfig({
  worker: { format: "es" },
  build: { target: "es2023", chunkSizeWarningLimit: 1500 },
  // どちらも自分の .wasm を import.meta.url から探すので、事前バンドルで場所を動かさない
  optimizeDeps: { exclude: ["onnxruntime-web", "chibi-runtime"] },
});

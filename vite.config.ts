import { defineConfig } from "vite";

export default defineConfig({
  worker: { format: "es" },
  build: { target: "es2023", chunkSizeWarningLimit: 1500 },
  // どちらも自身の .wasm を import.meta.url から探すため、事前バンドルで配置を変えない
  optimizeDeps: { exclude: ["onnxruntime-web", "chibi-runtime"] },
});

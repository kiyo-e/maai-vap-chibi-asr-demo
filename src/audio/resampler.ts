/** 任意のサンプルレートのモノラル音声を、届いた分だけ16 kHzに変換する(窓付きsinc)。 */
export class Resampler {
  private readonly step: number;
  private readonly cutoff: number;
  private readonly half: number;
  /** 未処理の入力。先頭 `half` サンプルは直前までの履歴。 */
  private buffer: Float32Array;
  /** 次の出力に対応する buffer 内の位置。 */
  private position: number;

  constructor(inputRate: number, outputRate = 16000) {
    this.step = inputRate / outputRate;
    this.cutoff = Math.min(1, 1 / this.step) * 0.94;
    this.half = Math.ceil(16 * Math.max(1, this.step));
    this.buffer = new Float32Array(this.half);
    this.position = this.half;
  }

  push(input: Float32Array): Float32Array {
    if (this.step === 1) return input;
    const { half, step, cutoff } = this;
    const buffer = new Float32Array(this.buffer.length + input.length);
    buffer.set(this.buffer);
    buffer.set(input, this.buffer.length);

    const count = Math.max(0, Math.ceil((buffer.length - half - this.position) / step));
    const output = new Float32Array(count);
    let position = this.position;
    for (let n = 0; n < count; n++, position += step) {
      const center = Math.floor(position);
      let sum = 0;
      let weight = 0;
      for (let i = center - half + 1; i <= center + half; i++) {
        const x = i - position;
        const window = 0.5 + 0.5 * Math.cos((Math.PI * x) / (half + 1));
        const phase = Math.PI * cutoff * x;
        const w = window * (phase === 0 ? 1 : Math.sin(phase) / phase);
        sum += buffer[i] * w;
        weight += w;
      }
      output[n] = sum / weight;
    }

    const drop = Math.max(0, Math.floor(position) - half);
    this.buffer = buffer.slice(drop);
    this.position = position - drop;
    return output;
  }
}

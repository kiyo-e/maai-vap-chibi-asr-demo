// 2つの入力(0: マイクや音声ファイル、1: AIの声)を約20 msずつまとめ、
// 渡されたMessagePort(VAPのWorker)に直接送る。何もつながっていない間は無音を送る(ファイルの終わりでも、
// 最後の区切りまで時間が進むように)。
const SIZE = 1024;

class Capture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.out = null;
    this.begin();
    this.port.onmessage = ({ data }) => {
      this.out = data;
      this.begin();
    };
  }

  begin() {
    this.chunk = [new Float32Array(SIZE), new Float32Array(SIZE)];
    this.filled = 0;
  }

  process(inputs, [output]) {
    const length = output[0].length;
    if (this.filled === 0) this.at = currentTime;
    for (let i = 0; i < length; ) {
      const n = Math.min(length - i, SIZE - this.filled);
      inputs.forEach(([samples], k) => {
        if (samples) this.chunk[k].set(samples.subarray(i, i + n), this.filled);
      });
      this.filled += n;
      i += n;
      if (this.filled === SIZE) {
        const [own, other] = this.chunk;
        this.out?.postMessage({ own, other, at: this.at }, [own.buffer, other.buffer]);
        this.begin();
      }
    }
    return true;
  }
}

registerProcessor("capture", Capture);

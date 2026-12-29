/** AIの音声を再生する。返答は再生してよいと決まるまで保留し、途中で止めたら、どこまで再生されたかを返す。 */

interface Phrase {
  text: string;
  samples: Float32Array<ArrayBuffer>;
  rate: number;
}

/** 止めるときに音量を絞る秒数。 */
const FADE = 0.06;

export class Voice {
  /** 最初の音声が再生され始める時刻(AudioContextの時計)とともに呼ばれる。 */
  onstart: (request: number, at: number) => void = () => {};
  /** 1つの音声(返答の一区切りかあいづち)が、時刻 `at` から `seconds` 秒間再生される。 */
  onsound: (text: string, at: number, seconds: number) => void = () => {};
  onfinish: (request: number, spoken: string) => void = () => {};
  private readonly audio: AudioContext;
  private readonly outputs: { node: AudioNode; input: number }[];
  private bus: GainNode;
  private request = 0;
  private held: Phrase[] = [];
  private released = false;
  private started = false;
  private complete = false;
  private playing = 0;
  private spoken = "";
  private nodding: { gain: AudioParam; source: AudioBufferSourceNode } | null = null;
  /** 再生予定が入っている最後の時刻。 */
  private end = 0;

  constructor(audio: AudioContext, outputs: { node: AudioNode; input: number }[]) {
    this.audio = audio;
    this.outputs = outputs;
    this.bus = this.connect();
  }

  /** 新しい返答を保留状態で始める。 */
  begin(request: number) {
    this.request = request;
    this.held = [];
    this.released = this.started = this.complete = false;
    this.playing = 0;
    this.spoken = "";
  }

  add(request: number, phrase: Phrase) {
    if (request !== this.request) return;
    this.held.push(phrase);
    this.flush();
  }

  release(request: number) {
    if (request !== this.request) return;
    this.released = true;
    this.flush();
  }

  /** この返答の文はもう来ない。 */
  done(request: number) {
    if (request !== this.request) return;
    this.complete = true;
    this.settle();
  }

  nod({ text, samples, rate }: Phrase) {
    this.nodding = this.play({ text, samples, rate }, 0.7);
  }

  /** すぐに止め、最後まで再生された文を返す。 */
  stop(): string {
    const { bus, spoken } = this;
    const now = this.audio.currentTime;
    bus.gain.setValueAtTime(1, now);
    bus.gain.linearRampToValueAtTime(0, now + FADE);
    setTimeout(() => bus.disconnect(), FADE * 1000 + 100);
    this.bus = this.connect();
    this.end = 0;
    this.begin(0);
    return spoken;
  }

  private connect(): GainNode {
    const bus = new GainNode(this.audio);
    for (const { node, input } of this.outputs) bus.connect(node, 0, input);
    return bus;
  }

  private flush() {
    if (!this.released) return;
    const { request } = this;
    if (!this.started && this.held.length) this.stopNodding();
    for (const phrase of this.held.splice(0)) {
      this.playing++;
      const { source, at } = this.play(phrase, 1);
      source.onended = () => {
        if (request !== this.request) return;
        this.playing--;
        this.spoken += phrase.text;
        this.settle();
      };
      if (!this.started) {
        this.started = true;
        this.onstart(request, at);
      }
    }
  }

  /** 返事を待たせないよう、再生中のあいづちは途中で音量を絞る。 */
  private stopNodding() {
    if (!this.nodding) return;
    const { gain, source } = this.nodding;
    const now = this.audio.currentTime;
    gain.setTargetAtTime(0, now, FADE / 4);
    source.stop(now + FADE);
    this.nodding = null;
    this.end = 0;
  }

  private settle() {
    if (!this.complete || !this.started || this.playing || this.held.length) return;
    const { request, spoken } = this;
    this.begin(0);
    this.onfinish(request, spoken);
  }

  private play({ text, samples, rate }: Phrase, gain: number) {
    const buffer = this.audio.createBuffer(1, samples.length, rate);
    buffer.copyToChannel(samples, 0);
    const source = new AudioBufferSourceNode(this.audio, { buffer });
    const volume = new GainNode(this.audio, { gain });
    source.connect(volume).connect(this.bus);
    const at = Math.max(this.audio.currentTime, this.end);
    source.start(at);
    this.end = at + buffer.duration;
    this.onsound(text, at, buffer.duration);
    return { source, at, gain: volume.gain };
  }
}

// src/protocol.ts
var NAM_PROCESSOR_NAME = "nam-processor";
var INPUT_GAIN = "inputGain";
var OUTPUT_GAIN = "outputGain";

// src/engine.ts
var nextRequestId = 1;
var AudioWorkletNodeBase = globalThis.AudioWorkletNode ?? class {
};
var NamNode = class extends AudioWorkletNodeBase {
  /** @internal Use NamEngine.createNode(). */
  constructor(context) {
    super(context, NAM_PROCESSOR_NAME, {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      channelCount: 1,
      channelCountMode: "explicit"
    });
    /** What the loaded model says about itself; `null` without a model. */
    this.info = null;
    this.pending = /* @__PURE__ */ new Map();
    this.disposed = false;
    this.port.onmessage = (event) => {
      const response = event.data;
      const pending = this.pending.get(response.requestId);
      if (!pending) return;
      this.pending.delete(response.requestId);
      if (response.ok) {
        pending.resolve(response.modelInfo);
      } else {
        pending.reject(new Error(response.error));
      }
    };
  }
  /** Linear gain ahead of the model: how hard it is driven. */
  get inputGain() {
    return this.parameters.get(INPUT_GAIN);
  }
  /** Linear gain after the model. */
  get outputGain() {
    return this.parameters.get(OUTPUT_GAIN);
  }
  /** @internal */
  request(message, transfer) {
    if (this.disposed) {
      return Promise.reject(new Error("NamNode is disposed"));
    }
    return new Promise((resolve, reject) => {
      this.pending.set(message.requestId, { resolve, reject });
      this.port.postMessage(message, transfer ?? []);
    });
  }
  /**
   * Load a model from the contents of a .nam file, replacing any current
   * model. The model is parsed on the audio thread; rendering through this
   * node pauses for the duration (typically 100-300 ms) and fades back in
   * click-free.
   */
  async loadModel(json, options) {
    const modelInfo = await this.request({
      type: "load-model",
      requestId: nextRequestId++,
      json,
      // Negative means full model (mirrors the C API).
      slimSize: options?.slimSize ?? -1
    });
    this.info = modelInfo;
    return this.info;
  }
  /** Unload the model; the node passes audio through unchanged. */
  async unloadModel() {
    await this.request({ type: "unload-model", requestId: nextRequestId++ });
    this.info = null;
  }
  /**
   * Loudness normalization, on by default: a model that states its loudness
   * is levelled to -18 dB, so models are comparable in volume. Off, the model
   * runs at the level it was captured at. Holds across model loads.
   */
  async setNormalize(normalize) {
    await this.request({
      type: "set-normalize",
      requestId: nextRequestId++,
      normalize
    });
  }
  /**
   * Input calibration, off by default. Give the analog level, in dBu, that
   * drives the audio interface's input to full scale; a model that states
   * the level it was captured at is then driven as the real gear was. `null`
   * turns it off. Holds across model loads.
   */
  async setCalibration(inputLevelDbu) {
    await this.request({
      type: "set-calibration",
      requestId: nextRequestId++,
      inputLevelDbu
    });
  }
  /**
   * Re-slim the loaded model without reparsing (slimmable models only).
   * @param slimSize Raw NAM-core slimmable size in [0.0, 1.0].
   */
  async setSlimSize(slimSize) {
    await this.request({
      type: "set-slim-size",
      requestId: nextRequestId++,
      slimSize
    });
  }
  /**
   * Destroy the node's wasm instance, disconnect it from the graph, and stop
   * its processor. The node cannot be used afterwards.
   */
  async dispose() {
    if (this.disposed) return;
    try {
      await this.request({ type: "destroy", requestId: nextRequestId++ });
    } finally {
      this.disposed = true;
      for (const pending of this.pending.values()) {
        pending.reject(new Error("NamNode is disposed"));
      }
      this.pending.clear();
      this.disconnect();
    }
  }
};
var enginesByContext = /* @__PURE__ */ new WeakMap();
function resolveAssetUrl(assetBaseUrl, fallback, filename) {
  if (assetBaseUrl === void 0) return fallback();
  const base = new URL(assetBaseUrl, globalThis.location?.href);
  const withSlash = base.href.endsWith("/") ? base.href : `${base.href}/`;
  return new URL(filename, withSlash);
}
var NamEngine = class _NamEngine {
  constructor(context, wasmBytes) {
    this.context = context;
    this.wasmBytes = wasmBytes;
  }
  /**
   * Attach the engine to an AudioContext: registers the worklet module and
   * fetches the wasm binary (both once per context; repeated calls return
   * the same engine).
   */
  static attach(context, assets) {
    let promise = enginesByContext.get(context);
    if (!promise) {
      promise = (async () => {
        if (!globalThis.AudioWorkletNode || !context.audioWorklet) {
          throw new Error(
            "AudioWorklet is not available. It requires a secure context: serve the page over https (or localhost)."
          );
        }
        const workletUrl = resolveAssetUrl(
          assets?.assetBaseUrl,
          () => new URL("./nam-worklet.js", import.meta.url),
          "nam-worklet.js"
        );
        const wasmUrl = resolveAssetUrl(
          assets?.assetBaseUrl,
          () => new URL("./nam-engine.wasm", import.meta.url),
          "nam-engine.wasm"
        );
        const [wasmBytes] = await Promise.all([
          (async () => {
            const response = await fetch(wasmUrl);
            if (!response.ok) {
              throw new Error(`Failed to fetch ${wasmUrl}: ${response.status}`);
            }
            return response.arrayBuffer();
          })(),
          context.audioWorklet.addModule(workletUrl)
        ]);
        return new _NamEngine(context, wasmBytes);
      })();
      enginesByContext.set(context, promise);
      promise.catch(() => enginesByContext.delete(context));
    }
    return promise;
  }
  /**
   * Create a NamNode ready for model loading. The first node instantiates
   * the wasm module inside the worklet scope; later nodes share it.
   */
  async createNode() {
    const node = new NamNode(this.context);
    await node.request({
      type: "init",
      requestId: nextRequestId++,
      wasmBytes: this.wasmBytes
    });
    return node;
  }
};

// src/ir.ts
var RAMP = 0.01;
var IrNode = class {
  constructor(context) {
    this.context = context;
    this._mix = 1;
    this.input = new GainNode(context);
    this.output = new GainNode(context);
    this.convolver = new ConvolverNode(context, { disableNormalization: true });
    this.makeup = new GainNode(context);
    this.wet = new GainNode(context, { gain: 0 });
    this.dry = new GainNode(context, { gain: 1 });
    this.input.connect(this.convolver);
    this.convolver.connect(this.makeup);
    this.makeup.connect(this.wet);
    this.wet.connect(this.output);
    this.input.connect(this.dry);
    this.dry.connect(this.output);
  }
  /** The loaded impulse response; `null` passes the input through. */
  get buffer() {
    return this.convolver.buffer;
  }
  /** Wet/dry of the loaded IR, in [0, 1]. */
  get mix() {
    return this._mix;
  }
  /** Load an impulse response, or `null` to pass the input through. */
  load(buffer, options = {}) {
    this.convolver.buffer = buffer;
    if (buffer === null) {
      this.crossfade(0);
      return;
    }
    const gainDb = options.normalize === false ? 0 : irInBandGainDb(buffer);
    this.makeup.gain.setTargetAtTime(
      Math.pow(10, gainDb / 20),
      this.context.currentTime,
      RAMP
    );
    this.setMix(options.mix ?? 1);
  }
  setMix(mix) {
    this._mix = Math.max(0, Math.min(1, mix));
    if (this.buffer !== null) this.crossfade(this._mix);
  }
  crossfade(wet) {
    const t = this.context.currentTime;
    this.wet.gain.setTargetAtTime(wet, t, RAMP);
    this.dry.gain.setTargetAtTime(1 - wet, t, RAMP);
  }
};
var BAND_LO_HZ = 100;
var BAND_HI_HZ = 5e3;
var BAND_POINTS = 64;
var MAX_BOOST_DB = 24;
var MAX_CUT_DB = 48;
function irInBandGainDb(buffer) {
  const taps = buffer.getChannelData(0);
  const n = taps.length;
  const sampleRate = buffer.sampleRate;
  let acc = 0;
  for (let k = 0; k < BAND_POINTS; k++) {
    const f = BAND_LO_HZ * Math.pow(BAND_HI_HZ / BAND_LO_HZ, k / (BAND_POINTS - 1));
    const w = 2 * Math.PI * f / sampleRate;
    const cw = Math.cos(w);
    const sw = Math.sin(w);
    let c = 1;
    let s = 0;
    let re = 0;
    let im = 0;
    for (let i = 0; i < n; i++) {
      const x = taps[i];
      re += x * c;
      im += x * s;
      const c2 = c * cw - s * sw;
      s = s * cw + c * sw;
      c = c2;
    }
    acc += re * re + im * im;
  }
  const meanH2 = acc / BAND_POINTS;
  if (!(meanH2 > 0) || !Number.isFinite(meanH2)) return 0;
  const db = -10 * Math.log10(meanH2);
  return Math.max(-MAX_CUT_DB, Math.min(MAX_BOOST_DB, db));
}

// src/chain.ts
var RAMP2 = 5e-3;
var SETTLE_MS = 30;
var entry = (stage) => "input" in stage ? stage.input : stage;
var exit = (stage) => "output" in stage ? stage.output : stage;
var Chain = class {
  constructor(context, stages = []) {
    this.context = context;
    this._stages = [];
    this._bypassed = false;
    this.rewiring = Promise.resolve();
    this.input = new GainNode(context);
    this.output = new GainNode(context);
    this.wet = new GainNode(context);
    this.dry = new GainNode(context, { gain: 0 });
    this.input.connect(this.dry);
    this.dry.connect(this.output);
    this.wet.connect(this.output);
    this.input.connect(this.wet);
    this.wire(stages);
  }
  get stages() {
    return this._stages;
  }
  get bypassed() {
    return this._bypassed;
  }
  /**
   * Replace the stages. The processed path is faded out around the change,
   * so it is click-free while audio runs. Stages that leave the chain are
   * disconnected from it, not disposed.
   */
  setStages(stages) {
    this.rewiring = this.rewiring.then(async () => {
      const running = this.context.state === "running";
      if (running) {
        this.wet.gain.setTargetAtTime(0, this.context.currentTime, RAMP2);
        await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
      }
      this.wire(stages);
      this.wet.gain.setTargetAtTime(
        this._bypassed ? 0 : 1,
        this.context.currentTime,
        RAMP2
      );
    });
    return this.rewiring;
  }
  /** Send the input straight to the output, around every stage. */
  setBypass(bypassed) {
    if (this._bypassed === bypassed) return;
    this._bypassed = bypassed;
    const t = this.context.currentTime;
    this.dry.gain.setTargetAtTime(bypassed ? 1 : 0, t, RAMP2);
    this.wet.gain.setTargetAtTime(bypassed ? 0 : 1, t, RAMP2);
  }
  /** Disconnect the chain from its stages and from whatever it feeds. */
  dispose() {
    this.wire([]);
    this.input.disconnect();
    this.output.disconnect();
  }
  wire(stages) {
    const old = this._stages;
    const first = old.length ? entry(old[0]) : this.wet;
    this.input.disconnect(first);
    old.forEach(
      (stage, i) => exit(stage).disconnect(i + 1 < old.length ? entry(old[i + 1]) : this.wet)
    );
    this._stages = [...stages];
    let tail = this.input;
    for (const stage of stages) {
      tail.connect(entry(stage));
      tail = exit(stage);
    }
    tail.connect(this.wet);
  }
};

// src/live.ts
var METER_FFT = 2048;
var RAMP3 = 0.02;
var MAX_CHANNELS = 32;
var dbToLinear = (db) => Math.pow(10, db / 20);
var LiveInput = class _LiveInput {
  constructor(context, stream, source, gain, splitter, handleEnded, options) {
    this.context = context;
    this.stream = stream;
    this.source = source;
    this.gain = gain;
    this.splitter = splitter;
    this.handleEnded = handleEnded;
    this.closed = false;
    const settings = stream.getAudioTracks()[0].getSettings();
    this.deviceId = settings.deviceId ?? options.deviceId ?? "";
    this.channelCount = settings.channelCount ?? 1;
    this._gainsDb = Array.from(
      { length: this.channelCount },
      (_, i) => options.gainsDb?.[i] ?? 0
    );
    this._channel = options.channel !== void 0 && options.channel < this.channelCount ? options.channel : 0;
    this.output = context.createChannelMerger(1);
    this.meters = Array.from(
      { length: this.channelCount },
      () => new AnalyserNode(context, { fftSize: METER_FFT })
    );
    gain.gain.value = dbToLinear(this._gainsDb[this._channel]);
    source.connect(gain);
    gain.connect(splitter);
    this.meters.forEach((meter, i) => splitter.connect(meter, i));
    splitter.connect(this.output, this._channel, 0);
  }
  /**
   * Open an interface with the browser's voice processing switched off
   * (echo cancellation, noise suppression, auto gain). Asks for microphone
   * permission if the page does not have it. Falls back to the default
   * device when `deviceId` is gone.
   */
  static async open(context, options = {}) {
    const constraints = {
      channelCount: { ideal: MAX_CHANNELS },
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false
    };
    const { deviceId } = options;
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          ...constraints,
          deviceId: deviceId ? { exact: deviceId } : void 0
        }
      });
    } catch (error) {
      if (deviceId && error instanceof DOMException && error.name === "OverconstrainedError") {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: constraints
        });
      } else {
        throw error;
      }
    }
    const track = stream.getAudioTracks()[0];
    const channelCount = track.getSettings().channelCount ?? 1;
    let live = null;
    const handleEnded = () => {
      if (live && !live.closed) options.onEnded?.();
    };
    track.addEventListener("ended", handleEnded);
    live = new _LiveInput(
      context,
      stream,
      context.createMediaStreamSource(stream),
      new GainNode(context),
      context.createChannelSplitter(channelCount),
      handleEnded,
      options
    );
    if (context.state === "suspended") await context.resume();
    return live;
  }
  get channel() {
    return this._channel;
  }
  /** Input gain per channel, in dB. */
  get gainsDb() {
    return this._gainsDb;
  }
  /** Switch to another channel, at the gain last set for it. */
  selectChannel(channel) {
    if (this.closed || channel < 0 || channel >= this.channelCount) return;
    this.splitter.disconnect(this.output);
    this.splitter.connect(this.output, channel, 0);
    this._channel = channel;
    this.rampGain();
  }
  /** Gain of the selected channel, remembered per channel. */
  setGainDb(gainDb) {
    if (this.closed) return;
    this._gainsDb = this._gainsDb.map(
      (db, i) => i === this._channel ? gainDb : db
    );
    this.rampGain();
  }
  /** Release the device and disconnect from the graph. */
  close() {
    if (this.closed) return;
    this.closed = true;
    this.stream.getTracks().forEach((track) => {
      track.removeEventListener("ended", this.handleEnded);
      track.stop();
    });
    this.source.disconnect();
    this.gain.disconnect();
    this.splitter.disconnect();
    this.output.disconnect();
    this.meters.forEach((meter) => meter.disconnect());
  }
  rampGain() {
    this.gain.gain.setTargetAtTime(
      dbToLinear(this._gainsDb[this._channel]),
      this.context.currentTime,
      RAMP3
    );
  }
};
var OutputRouter = class {
  constructor(context, source) {
    this.context = context;
    this.source = source;
    this.deviceId = null;
    this.destination = null;
    this.element = null;
    source.connect(context.destination);
  }
  async setDevice(deviceId) {
    const previous = this.deviceId;
    this.deviceId = deviceId;
    const context = this.context;
    if (typeof context.setSinkId === "function") {
      if (deviceId || previous) await context.setSinkId(deviceId ?? "");
      return;
    }
    this.release();
    this.source.disconnect();
    if (!deviceId) {
      this.source.connect(this.context.destination);
      return;
    }
    const destination = this.context.createMediaStreamDestination();
    this.source.connect(destination);
    const element = new Audio();
    element.srcObject = destination.stream;
    if (typeof element.setSinkId === "function") {
      await element.setSinkId(deviceId);
    }
    this.destination = destination;
    this.element = element;
    await element.play();
  }
  /** Stop routing and disconnect the node. */
  dispose() {
    this.release();
    this.source.disconnect();
  }
  release() {
    if (this.element) {
      this.element.pause();
      this.element.srcObject = null;
      this.element = null;
    }
    this.destination?.disconnect();
    this.destination = null;
  }
};

// src/fetch.ts
var models = /* @__PURE__ */ new Map();
var irs = /* @__PURE__ */ new WeakMap();
async function fetchOk(url, what) {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Failed to fetch ${what} (${response.status}): ${url}`);
  }
  return response;
}
function cached(cache, url, load) {
  let promise = cache.get(url);
  if (!promise) {
    promise = load();
    cache.set(url, promise);
    promise.catch(() => cache.delete(url));
  }
  return promise;
}
function fetchModel(url) {
  return cached(models, url, () => fetchOk(url, "model").then((r) => r.text()));
}
function fetchIr(context, url) {
  let byUrl = irs.get(context);
  if (!byUrl) {
    byUrl = /* @__PURE__ */ new Map();
    irs.set(context, byUrl);
  }
  return cached(
    byUrl,
    url,
    () => fetchOk(url, "IR").then((r) => r.arrayBuffer()).then((bytes) => context.decodeAudioData(bytes))
  );
}
export {
  Chain,
  IrNode,
  LiveInput,
  NamEngine,
  NamNode,
  OutputRouter,
  fetchIr,
  fetchModel,
  irInBandGainDb
};

/* Podcast Studio v5.0 — in-browser Whisper (Transformers.js). 100% local: only the model files are downloaded (once, then cached by the browser).
 * No Python, no pip, no helper needed. Runs as a module worker so the editor stays responsive.
 * v5.0: the worker + model stay WARM between takes — a 'load' for an already-loaded model now ALWAYS answers 'ready' (v4.6 stayed silent, which
 *       made the 2nd take hang on "Loading Whisper…" until you cancelled), and 'transcribe' never posts a stray 'ready'.
 * Messages in : { type:'load', model, device, attempt }  |  { type:'transcribe', id, audio:Float32Array(16 kHz mono), language, offsetSec }
 * Messages out: { type:'progress', ... } model download progress, { type:'status', text }, { type:'ready', device, warm }, { type:'result', id, chunks }, { type:'error', message } */
import { pipeline, env } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.7.1';
env.allowLocalModels = false;
let asr = null, loaded = '', device = 'wasm', loading = null, loadingKey = '';

async function loadModel(model, want) {
  const key = model + '|' + want;
  if (asr && loaded === key) return { warm: true };
  if (loading && loadingKey === key) { await loading; return { warm: false }; }   // a second 'load' while the first is still running joins it
  loadingKey = key;
  loading = (async () => {
    asr = null;
    let useGpu = false;
    if (want === 'webgpu' && self.navigator && self.navigator.gpu) {
      try { useGpu = !!(await self.navigator.gpu.requestAdapter()); } catch (e) { useGpu = false; }
    }
    const progress_callback = p => self.postMessage(Object.assign({ type: 'progress' }, p));
    const attempt = async gpu => pipeline('automatic-speech-recognition', model, gpu
      ? { dtype: { encoder_model: 'fp32', decoder_model_merged: 'q4' }, device: 'webgpu', progress_callback }
      : { dtype: { encoder_model: 'fp32', decoder_model_merged: 'q8' }, device: 'wasm', progress_callback });
    try {
      asr = await attempt(useGpu); device = useGpu ? 'webgpu' : 'wasm';
    } catch (err) {
      if (!useGpu) throw err;
      self.postMessage({ type: 'status', text: 'WebGPU unavailable — using WebAssembly…' });
      asr = await attempt(false); device = 'wasm';
    }
    loaded = key;
  })();
  try { await loading; } finally { loading = null; loadingKey = ''; }
  return { warm: false };
}

self.onmessage = async e => {
  const m = e.data || {};
  try {
    if (m.type === 'load') {
      const r = await loadModel(m.model, m.device);
      self.postMessage({ type: 'ready', device, warm: r.warm });      // always answer — also when the model is already warm
      return;
    }
    if (m.type === 'transcribe') {
      await loadModel(m.model, m.device);                              // silent: the app already got 'ready'
      const opts = { return_timestamps: 'word', chunk_length_s: 30, stride_length_s: 5, task: 'transcribe' };
      if (m.language) opts.language = m.language;
      let out;
      try { out = await asr(m.audio, opts); }
      catch (err) {
        if (device !== 'webgpu') throw err;
        // GPU path failed mid-run: redo this piece on WebAssembly
        self.postMessage({ type: 'status', text: 'WebGPU failed — retrying on WebAssembly…' });
        loaded = ''; await loadModel(m.model, 'wasm'); out = await asr(m.audio, opts);
      }
      self.postMessage({ type: 'result', id: m.id, chunks: out.chunks || [], text: out.text || '', device });
    }
  } catch (err) { self.postMessage({ type: 'error', message: String((err && err.message) || err) }); }
};

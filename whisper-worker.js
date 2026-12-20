/* Podcast Studio v4.6 — in-browser Whisper (Transformers.js). 100% local: only the model files are downloaded (once, then cached by the browser).
 * No Python, no pip, no helper needed. Runs as a module worker so the editor stays responsive.
 * Messages in : { type:'load', model, device }  |  { type:'transcribe', id, audio:Float32Array(16 kHz mono), language, offsetSec }
 * Messages out: { type:'progress', ... } model download progress, { type:'status', text }, { type:'ready', device }, { type:'result', id, chunks }, { type:'error', message } */
import { pipeline, env } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.7.1';
env.allowLocalModels = false;
let asr = null, loaded = '', device = 'wasm';

async function load(model, want) {
  const key = model + '|' + want;
  if (asr && loaded === key) return;
  asr = null;
  let useGpu = false;
  if (want === 'webgpu' && self.navigator && self.navigator.gpu) {
    try { useGpu = !!(await self.navigator.gpu.requestAdapter()); } catch (e) { useGpu = false; }
  }
  const progress_callback = p => self.postMessage(Object.assign({ type: 'progress' }, p));
  const attempt = async gpu => pipeline('automatic-speech-recognition', model, gpu
    ? { dtype: { encoder_model: 'fp32', decoder_model_merged: 'q4' }, device: 'webgpu', progress_callback }
    : { dtype: { encoder_model: 'fp32', decoder_model_merged: 'q8' }, device: 'wasm', progress_callback });
  self.postMessage({ type: 'status', text: 'Loading Whisper model…' });
  try {
    asr = await attempt(useGpu); device = useGpu ? 'webgpu' : 'wasm';
  } catch (err) {
    if (!useGpu) throw err;
    self.postMessage({ type: 'status', text: 'WebGPU unavailable — using WebAssembly…' });
    asr = await attempt(false); device = 'wasm';
  }
  loaded = key;
  self.postMessage({ type: 'ready', device });
}

self.onmessage = async e => {
  const m = e.data || {};
  try {
    if (m.type === 'load') { await load(m.model, m.device); return; }
    if (m.type === 'transcribe') {
      await load(m.model, m.device);
      const opts = { return_timestamps: 'word', chunk_length_s: 30, stride_length_s: 5, task: 'transcribe' };
      if (m.language) opts.language = m.language;
      let out;
      try { out = await asr(m.audio, opts); }
      catch (err) {
        if (device !== 'webgpu') throw err;
        // GPU path failed mid-run: redo this piece on WebAssembly
        self.postMessage({ type: 'status', text: 'WebGPU failed — retrying on WebAssembly…' });
        loaded = ''; await load(m.model, 'wasm'); out = await asr(m.audio, opts);
      }
      self.postMessage({ type: 'result', id: m.id, chunks: out.chunks || [], text: out.text || '', device });
    }
  } catch (err) { self.postMessage({ type: 'error', message: String((err && err.message) || err) }); }
};

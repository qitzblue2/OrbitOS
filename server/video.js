// Text-to-video. Uses whichever video keys you added (Hugging Face, fal.ai or Replicate), in order,
// with the model you chose for each key. Finished videos are saved under <data>/media and served
// to signed-in screens at /api/media/<id>.mp4.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { PROVIDERS } from './brain/catalog.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const LIMIT_MS = 8 * 60 * 1000; // video models can take several minutes

async function poll(fn, { signal, every = 3000 } = {}) {
  const until = Date.now() + LIMIT_MS;
  while (Date.now() < until) {
    if (signal?.aborted) throw new Error('Cancelled.');
    const r = await fn();
    if (r) return r;
    await sleep(every);
  }
  throw new Error('The video took too long to make. Try a shorter prompt or another model.');
}
const fail = async (r, who) => { const t = await r.text().catch(() => ''); const m = (t.match(/"(?:detail|error|message)"\s*:\s*"([^"]+)"/) || [])[1]; throw Object.assign(new Error(`${who}: ${m || `error ${r.status}`}`), { status: r.status }); };

// Each returns a URL or bytes of an MP4.
export const MAKERS = {
  async fal({ key, model, prompt, fetchImpl = fetch, signal }) {
    const h = { authorization: `Key ${key}`, 'content-type': 'application/json' };
    const r = await fetchImpl(`https://queue.fal.run/${model}`, { method: 'POST', headers: h, body: JSON.stringify({ prompt }) });
    if (!r.ok) await fail(r, 'fal.ai');
    const job = await r.json();
    await poll(async () => {
      const s = await (await fetchImpl(job.status_url, { headers: h })).json();
      if (s.status === 'COMPLETED') return true;
      if (/FAIL|ERROR/i.test(s.status || '')) throw new Error(`fal.ai: ${s.error || 'the video failed'}`);
      return null;
    }, { signal });
    const out = await (await fetchImpl(job.response_url, { headers: h })).json();
    const url = out.video?.url || out.videos?.[0]?.url || out.output?.video?.url;
    if (!url) throw new Error('fal.ai finished but returned no video.');
    return { url };
  },
  async replicate({ key, model, prompt, fetchImpl = fetch, signal }) {
    const h = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };
    const [owner, rest] = model.split('/'); const [name, version] = (rest || '').split(':');
    const r = version
      ? await fetchImpl('https://api.replicate.com/v1/predictions', { method: 'POST', headers: h, body: JSON.stringify({ version, input: { prompt } }) })
      : await fetchImpl(`https://api.replicate.com/v1/models/${owner}/${name}/predictions`, { method: 'POST', headers: h, body: JSON.stringify({ input: { prompt } }) });
    if (!r.ok) await fail(r, 'Replicate');
    let p = await r.json();
    p = await poll(async () => {
      if (p.status === 'succeeded') return p;
      if (p.status === 'failed' || p.status === 'canceled') throw new Error(`Replicate: ${p.error || 'the video failed'}`);
      p = await (await fetchImpl(p.urls.get, { headers: h })).json();
      return p.status === 'succeeded' ? p : null;
    }, { signal });
    const url = Array.isArray(p.output) ? p.output.find((x) => typeof x === 'string') : typeof p.output === 'string' ? p.output : p.output?.video;
    if (!url) throw new Error('Replicate finished but returned no video.');
    return { url };
  },
  async hf_video({ key, model, prompt, signal }) {
    const { InferenceClient } = await import('@huggingface/inference');
    const blob = await new InferenceClient(key).textToVideo({ model, inputs: prompt, provider: 'auto' }, { signal });
    return { bytes: Buffer.from(await blob.arrayBuffer()) };
  },
};

export class VideoMaker {
  constructor({ dataDir, keyring, fetchImpl = fetch, makers = MAKERS }) {
    this.dir = path.join(dataDir, 'media'); this.keyring = keyring; this.fetch = fetchImpl; this.makers = makers;
    fs.mkdirSync(this.dir, { recursive: true });
  }
  keys() { return this.keyring.data.keys.filter((k) => k.enabled && PROVIDERS[k.provider]?.kind === 'video'); }
  get available() { return this.keys().length > 0; }
  file(id) { return /^[a-f0-9]{16}$/.test(id) ? path.join(this.dir, `${id}.mp4`) : null; }

  async make(prompt, { signal } = {}) {
    const keys = this.keys();
    if (!keys.length) throw new Error('No video key yet. Add a Hugging Face, fal.ai or Replicate key under AI configuration.');
    let last;
    for (const k of keys) {
      const model = k.model || PROVIDERS[k.provider].models.video;
      try {
        const r = await this.makers[k.provider]({ key: this.keyring.secretOf(k), model, prompt, fetchImpl: this.fetch, signal });
        const bytes = r.bytes || Buffer.from(await (await this.fetch(r.url)).arrayBuffer());
        const id = crypto.randomBytes(8).toString('hex');
        fs.writeFileSync(path.join(this.dir, `${id}.mp4`), bytes);
        this.prune();
        this.keyring.markSuccess?.(k);
        return { id, url: `/api/media/${id}`, provider: PROVIDERS[k.provider].label, model };
      } catch (e) { last = e; this.keyring.markFailure?.(k, e); if (signal?.aborted) throw e; }
    }
    throw last;
  }
  // Keeps the 30 newest videos.
  prune() {
    const files = fs.readdirSync(this.dir).filter((f) => f.endsWith('.mp4')).map((f) => ({ f, t: fs.statSync(path.join(this.dir, f)).mtimeMs })).sort((a, b) => b.t - a.t);
    for (const { f } of files.slice(30)) fs.rmSync(path.join(this.dir, f), { force: true });
  }
}

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { VideoMaker, MAKERS } from '../server/video.js';
import { Keyring } from '../server/brain/keyring.js';
import { parseIntent } from '../server/intents.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-video-'));
const ok = (j) => ({ ok: true, status: 200, json: async () => j, text: async () => JSON.stringify(j), arrayBuffer: async () => new TextEncoder().encode('MP4DATA').buffer });

test('fal.ai: queue, poll, fetch result', async () => {
  const calls = []; let polls = 0;
  const f = async (url, o = {}) => {
    calls.push(`${o.method || 'GET'} ${url}`);
    if (url === 'https://queue.fal.run/fal-ai/wan/v2.2-5b/text-to-video') { assert.equal(o.headers.authorization, 'Key id:secret'); assert.equal(JSON.parse(o.body).prompt, 'a cat'); return ok({ status_url: 'https://q/s', response_url: 'https://q/r' }); }
    if (url === 'https://q/s') return ok({ status: ++polls < 2 ? 'IN_PROGRESS' : 'COMPLETED' });
    if (url === 'https://q/r') return ok({ video: { url: 'https://cdn/v.mp4' } });
    throw new Error(url);
  };
  const r = await MAKERS.fal({ key: 'id:secret', model: 'fal-ai/wan/v2.2-5b/text-to-video', prompt: 'a cat', fetchImpl: f });
  assert.equal(r.url, 'https://cdn/v.mp4');
});

test('Replicate: model prediction until it succeeds', async () => {
  let n = 0;
  const f = async (url, o = {}) => {
    if (url === 'https://api.replicate.com/v1/models/wan-video/wan-2.2-t2v-fast/predictions') return ok({ status: 'starting', urls: { get: 'https://r/p1' } });
    if (url === 'https://r/p1') return ok(++n < 2 ? { status: 'processing', urls: { get: 'https://r/p1' } } : { status: 'succeeded', output: 'https://cdn/out.mp4' });
    throw new Error(url);
  };
  const r = await MAKERS.replicate({ key: 'r8_x', model: 'wan-video/wan-2.2-t2v-fast', prompt: 'rain', fetchImpl: f });
  assert.equal(r.url, 'https://cdn/out.mp4');
});

test('video keys: model per key, failover, saved file, not used for chat', async () => {
  const dir = tmp(), kr = new Keyring(dir);
  assert.throws(() => kr.add({ provider: 'fal', key: 'nope' }), /doesn't look like/);
  const a = kr.add({ provider: 'fal', key: 'abc:def', model: 'fal-ai/custom-model' });
  kr.add({ provider: 'replicate', key: 'r8_abcdefghijklmnopqrstuvwxyz' });
  assert.equal(a.model, 'fal-ai/custom-model');
  assert.notEqual(kr.data.routes.fast.provider, 'fal', 'video keys never answer questions');
  const used = [];
  const vm = new VideoMaker({ dataDir: dir, keyring: kr, fetchImpl: async () => ok({}),
    makers: { fal: async ({ model }) => { used.push(model); throw new Error('fal down'); }, replicate: async ({ model }) => { used.push(model); return { url: 'https://cdn/x.mp4' }; } } });
  const v = await vm.make('a rocket');
  assert.deepEqual(used, ['fal-ai/custom-model', 'wan-video/wan-2.2-t2v-fast']);
  assert.match(v.url, /^\/api\/media\/[a-f0-9]{16}$/);
  assert.equal(fs.readFileSync(vm.file(v.id), 'utf8'), 'MP4DATA');
});

test('"Other" provider: your own address and model become the active model', () => {
  const kr = new Keyring(tmp());
  kr.add({ provider: 'custom', baseUrl: 'https://my.server/v1', model: 'my-model-7b' });
  assert.deepEqual(kr.data.routes.fast, { provider: 'custom', model: 'my-model-7b' });
  assert.deepEqual(kr.data.routes.reasoning, { provider: 'custom', model: 'my-model-7b' });
});

test('"make a video of ..." is understood', () => {
  assert.deepEqual(parseIntent('hey orbit make a video of a cat surfing'), { type: 'video', prompt: 'a cat surfing' });
  assert.equal(parseIntent('create a short clip of rain on a window').prompt, 'rain on a window');
});

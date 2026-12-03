// ORBIT server: dashboard + REST API + realtime WebSocket for the dashboard and Companion agents.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { WebSocketServer } from 'ws';
import { config } from './config.js';
import { JsonStore } from './store.js';
import { AuditLog } from './audit.js';
import { Memory, MEMORY_KINDS } from './memory.js';
import { DeviceRegistry, CAPABILITIES } from './devices.js';
import { Brain } from './brain/index.js';
import { Keyring, friendly } from './brain/keyring.js';
import { PROVIDERS } from './brain/catalog.js';
import { testVoiceKey } from './voice/cloud.js';
import { createHome } from './smarthome/index.js';
import { Automations } from './automations.js';
import { Engine } from './engine.js';
import { Agent } from './agent.js';
import { createPhoneSpeech } from './phone-speech.js';
import { Spotify, SPOTIFY_REDIRECT } from './spotify.js';
import { VoiceId, ENROLL_COUNT } from './voiceid.js';
import { weather, geocode, hostHealth } from './features.js';
import { VideoMaker } from './video.js';
import { Network } from './network.js';
import { GlobalMemory } from './globalmemory.js';

// Checks a video key without making (and paying for) a video.
async function testVideoKey(provider, key) {
  const check = { hf_video: ['https://huggingface.co/api/whoami-v2', { authorization: `Bearer ${key}` }], replicate: ['https://api.replicate.com/v1/account', { authorization: `Bearer ${key}` }] }[provider];
  if (!check) return; // fal.ai has no free "who am I" call; the key is checked on the first video
  const r = await fetch(check[0], { headers: check[1], signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw Object.assign(new Error(`key rejected (${r.status})`), { status: r.status });
}

export function createOrbit(cfg = config) {
  const settingsStore = new JsonStore(cfg.dataDir, 'settings', {
    userName: '', tone: 'composed', fullControl: false, customInstructions: '', voice: { name: '', rate: 1.05, pitch: 0.95 },
    wakeWord: true, proactive: { briefing: true, reminders: true, deviceAlerts: true }, retentionDays: 30,
    quietHours: { enabled: false, start: '22:30', end: '07:00' }, location: null, projectorRoom: 'Desk',
  });
  const settings = { get data() { return settingsStore.data; }, ackTimeoutMs: cfg.deviceAckTimeoutMs };
  const audit = new AuditLog(cfg.dataDir);
  const memory = new Memory(cfg.dataDir);
  const devices = new DeviceRegistry(cfg.dataDir);
  const keyring = new Keyring(cfg.dataDir);
  // One-time migration: a key from .env becomes the first keyring entry.
  if (cfg.ai.anthropicKey && !keyring.data.keys.some((k) => k.fp === keyring.fingerprint(cfg.ai.anthropicKey))) {
    try { keyring.add({ provider: 'anthropic', key: cfg.ai.anthropicKey, label: 'Anthropic (from .env)' }); } catch {}
  }
  const brain = new Brain(cfg.ai, keyring);
  brain.warmModels();
  const home = createHome(cfg);
  const automations = new Automations(cfg.dataDir);
  const engine = new Engine({ brain, memory, devices, home, automations, audit, settings });
  // Global memory: compact notes from every conversation, condensed by the fast model.
  engine.globalMemory = new GlobalMemory(cfg.dataDir, {
    summarize: async (system, text) => {
      if (brain.status().provider === 'offline') return null;
      let out = '';
      for await (const part of brain.answer({ text, system, tier: 'fast', maxTokens: 700 })) if (part.delta) out += part.delta;
      return out.trim();
    },
  });
  engine.agent = new Agent({ engine, brain, memory, devices, audit, settings });
  engine.agent.broadcast = (type, data) => broadcast(type, data);
  const spotify = new Spotify(cfg.dataDir);
  const voiceId = new VoiceId(cfg.dataDir);
  engine.settingsSave = () => settingsStore.save();
  // Rooms: each screen/phone tells ORBIT which room it is in (Settings > This device).
  const roomOf = (c) => (c.meta?.room || '').trim();
  const video = new VideoMaker({ dataDir: cfg.dataDir, keyring });
  const network = new Network(cfg.dataDir);
  const netTimer = setInterval(() => network.status().catch(() => {}), 60000); netTimer.unref?.(); // keeps the data counter current
  engine.extras = {
    spotify, voiceId, video, network, broadcast: (type, data) => broadcast(type, data),
    rooms: () => [...new Set([...uiClients].map(roomOf).filter(Boolean))],
    announce: (room, text, fromSession) => {
      let n = 0;
      for (const c of uiClients) {
        if (c.readyState !== 1 || c.sessionId === fromSession) continue;
        if (room && roomOf(c).toLowerCase() !== room.toLowerCase()) continue;
        c.send(JSON.stringify({ type: 'announce', text, from: [...uiClients].find((x) => x.sessionId === fromSession)?.meta?.room || '' })); n++;
      }
      audit.write({ kind: 'intercom', room: room || 'all', delivered: n });
      return n;
    },
    project: (content, seconds) => broadcast('project', { content, seconds }),
  };
  const uiClients = new Set();
  const heatWarned = new Map();
  const phoneSpeech = createPhoneSpeech(cfg, { keyring, settings, saveSettings: () => settingsStore.save() });
  const broadcast = (type, data) => { const m = JSON.stringify({ type, ...data }); for (const c of uiClients) if (c.readyState === 1) c.send(m); };

  const webRoot = path.join(cfg.root, 'web');
  // Version stamp of the dashboard files: changes whenever any file changes. It is added to every
  // script/style address, so browsers and CDNs can never keep running an old copy after an update.
  const VERSION = (() => {
    const h = crypto.createHash('sha1');
    for (const f of fs.readdirSync(webRoot).sort()) { const st = fs.statSync(path.join(webRoot, f)); if (st.isFile()) h.update(`${f}:${st.size}:${st.mtimeMs}`); }
    return h.digest('hex').slice(0, 10);
  })();
  const stamp = (text, ext) => (ext === '.html'
    ? text.replace(/(src|href)="((?:app|core|voice|overlay|projector|remote-speech|internet)\.js|app\.css|overlay\.css|projector\.css|manifest\.webmanifest)"/g, `$1="$2?v=${VERSION}"`)
    : ext === '.js' ? text.replace(/(from\s+|import\(\s*|addModule\(\s*|register\(\s*)'(\.\/)?([\w-]+\.js)'/g, `$1'./$3?v=${VERSION}'`).replace("'orbit-shell-v2'", `'orbit-shell-${VERSION}'`) : text);
  const MIME = { '.png': 'image/png', '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json', '.webmanifest': 'application/manifest+json' };
  const safeEq = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
  // Phones: paired once with a short code, each with its own revocable key (only a hash is stored).
  const phones = new JsonStore(cfg.dataDir, 'phones', { phones: [], codes: [] });
  const hash = (t) => crypto.createHash('sha256').update(t).digest('hex');
  const phoneFor = (t) => { const h = hash(t); return phones.data.phones.find((p) => safeEq(p.tokenHash, h)); };
  // Home Assistant's ingress proxy (only when ORBIT runs as a Home Assistant App).
  const fromIngress = (req) => !!process.env.ORBIT_INGRESS && /^(::ffff:)?172\.30\.32\.2$/.test(req.socket.remoteAddress || '') && !!req.headers['x-ingress-path'];
  const isAdmin = (req, url) => {
    const t = (req.headers.authorization || '').replace(/^Bearer /, '') || url.searchParams.get('token') || '';
    if (!t) return false;
    if (safeEq(t, cfg.adminToken)) return true;
    const p = phoneFor(t); if (p) { p.lastSeen = new Date().toISOString(); phones.save(); }
    return !!p;
  };
  // Brute-force guard for pairing codes (matters once ORBIT is on the internet): per address,
  // at most 8 failed attempts per 15 minutes, plus a global cap of 60.
  const fails = new Map(); let globalFails = [];
  const ipOf = (req) => (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '?';
  const limited = (req) => {
    const now = Date.now(), cut = now - 15 * 60 * 1000;
    globalFails = globalFails.filter((t) => t > cut);
    const mine = (fails.get(ipOf(req)) || []).filter((t) => t > cut);
    return mine.length >= 8 || globalFails.length >= 60;
  };
  const failed = (req) => { const ip = ipOf(req); fails.set(ip, [...(fails.get(ip) || []), Date.now()]); globalFails.push(Date.now()); };
  const lanUrls = (port) => Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => `http://${i.address}:${port}`);
  const json = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };
  const readBody = (req) => new Promise((resolve, reject) => {
    let b = ''; req.on('data', (c) => { b += c; if (b.length > 2e6) { reject(new Error('too large')); req.destroy(); } });
    req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch (e) { reject(e); } });
  });

  const overview = () => ({
    serverSpeech: phoneSpeech.available(), brain: brain.status(), aiKeys: keyring.list(), home: { name: home.name, simulated: !!home.simulated },
    devices: devices.list(), recent: engine.recent.slice(0, 12), routines: automations.routines(),
    reminders: automations.reminders().filter((r) => !r.done), memoryCount: memory.list().length,
    settings: settings.data, capabilities: CAPABILITIES, memoryKinds: MEMORY_KINDS,
  });

  const routes = {
    'GET /api/overview': () => overview(),
    'POST /api/command': async (b) => {
      const events = [];
      await engine.handle({ text: b.text, sessionId: b.sessionId || 'api', source: b.source === 'voice' ? 'voice' : 'text', emit: (type, data) => events.push({ type, ...data }) });
      return { events, reply: events.filter((e) => e.type === 'done').map((e) => e.text).join(' ') };
    },
    'GET /api/memory': () => memory.list(),
    'GET /api/memory/global': () => ({ notes: engine.globalMemory.data.notes, pending: engine.globalMemory.data.inbox.length, compactedAt: engine.globalMemory.data.compactedAt }),
    'POST /api/memory/global/compact': async () => ({ notes: await engine.globalMemory.compact() }),
    'PATCH /api/memory/global': (b) => ({ notes: engine.globalMemory.setNotes(b.notes) }),
    'DELETE /api/memory/global': () => { engine.globalMemory.clear(); audit.write({ kind: 'security', action: 'global memory cleared' }); return { ok: true }; },
    'POST /api/memory': (b) => memory.add(b),
    'PATCH /api/memory/:id': (b, id) => memory.update(id, b),
    'DELETE /api/memory/:id': (b, id) => ({ ok: memory.remove(id) }),
    'DELETE /api/memory': () => (memory.clear(), { ok: true }),
    'GET /api/devices': () => devices.list(),
    'POST /api/devices/pairing-code': () => devices.createPairingCode(),
    'PATCH /api/devices/:id': (b, id) => { if (b.name) devices.rename(id, b.name); if (b.permissions) { audit.write({ kind: 'security', action: 'permissions', deviceId: id, permissions: b.permissions }); return devices.setPermissions(id, b.permissions); } return devices.public(devices.get(id)); },
    'POST /api/devices/:id/check': async (b, id) => {
      const d = devices.get(id);
      if (!d || d.revoked) return { ok: false, steps: [{ name: 'Device', ok: false, message: 'Not paired.' }] };
      const steps = [];
      steps.push({ name: 'Connected', ok: devices.sockets.has(id), message: devices.sockets.has(id) ? 'ORBIT is linked to this computer.' : 'Not connected. Make sure ORBIT (or the Companion) is running on it.' });
      if (devices.sockets.has(id)) {
        for (const [cap, params, name] of [['system.status', {}, 'Reads status'], ['notify.show', { title: 'ORBIT', text: 'ORBIT can reach this computer.' }, 'Shows a notification']]) {
          const t0 = performance.now();
          const r = await engine.sendToDevice(d, cap, params);
          steps.push({ name, ok: r.ok, message: r.ok ? `Worked in ${Math.round(performance.now() - t0)} ms.` : r.message });
        }
      }
      const off = Object.entries(CAPABILITIES).filter(([c]) => !d.permissions.includes(c)).map(([, v]) => v.label);
      steps.push({ name: 'Permissions', ok: true, message: off.length ? `Switched off: ${off.join(', ')}. Turn these on under Security if you want ORBIT to do them.` : 'Everything is allowed.' });
      return { ok: steps.every((s) => s.ok), steps };
    },
    'DELETE /api/devices/:id': (b, id) => { audit.write({ kind: 'security', action: 'revoke', deviceId: id }); return { ok: devices.revoke(id) }; },
    'GET /api/automations': () => automations.routines(),
    'POST /api/automations': (b) => automations.upsert(b),
    'DELETE /api/automations/:id': (b, id) => (automations.remove(id), { ok: true }),
    'POST /api/reminders': (b) => automations.addReminder(b),
    'POST /api/reminders/:id/done': (b, id) => automations.completeReminder(id),
    'GET /api/audit': () => audit.tail(100),
    'GET /api/settings': () => settings.data,
    'PATCH /api/settings': (b) => { const allowed = ['userName', 'tone', 'voice', 'wakeWord', 'proactive', 'retentionDays', 'fullControl', 'customInstructions', 'quietHours', 'projectorRoom'];
      if ('fullControl' in b) audit.write({ kind: 'security', action: b.fullControl ? 'full control ON' : 'full control off' }); for (const k of allowed) if (k in b) settings.data[k] = b[k]; settingsStore.save(); return settings.data; },
    'GET /api/ai/providers': () => Object.fromEntries(Object.entries(PROVIDERS).map(([id, p]) => [id, { note: p.note || '', kind: p.kind, extra: p.extra ? { label: p.extra.label, placeholder: p.extra.placeholder } : null, label: p.label, keyHint: p.keyHint, keyOptional: !!p.keyOptional, needsBaseUrl: !!p.needsBaseUrl, askModel: !!p.askModel, baseUrl: p.baseUrl || '', models: p.models, vision: !!p.vision, keysUrl: p.keysUrl || '' }])),
    'GET /api/ai/keys': () => keyring.list(),
    'GET /api/ai/models': () => brain.models(),
    'POST /api/ai/keys': (b) => { const k = keyring.add(b); audit.write({ kind: 'security', action: 'ai key added', provider: k.provider, label: k.label }); brain.warmModels(); return k; },
    'PATCH /api/ai/keys/:id': (b, id) => { const r = keyring.update(id, b); brain.warmModels(); return r; },
    'DELETE /api/ai/keys/:id': (b, id) => { audit.write({ kind: 'security', action: 'ai key removed', id }); return { ok: keyring.remove(id) }; },
    'POST /api/ai/keys/:id/test': async (b, id) => {
      const k = keyring.data.keys.find((x) => x.id === id);
      if (!k) return { ok: false, error: 'Key not found' };
      try {
        if (PROVIDERS[k.provider].kind === 'video') { const t0 = performance.now(); await testVideoKey(k.provider, keyring.secretOf(k)); keyring.markSuccess(k); return { ok: true, ms: Math.round(performance.now() - t0), model: k.model || PROVIDERS[k.provider].models.video }; }
        if (PROVIDERS[k.provider].kind === 'voice') { const t0 = performance.now(); await testVoiceKey(k.provider, keyring.secretOf(k), k.baseUrl); keyring.markSuccess(k); return { ok: true, ms: Math.round(performance.now() - t0), model: 'voices' }; }
        const r = await brain.test(k); keyring.markSuccess(k); return r;
      }
      catch (e) { keyring.markFailure(k, e); return { ok: false, error: friendly(e, k.provider) }; }
    },
    'POST /api/phone/code': () => {
      const code = String(crypto.randomInt(100000, 999999));
      phones.data.codes = phones.data.codes.filter((c) => c.expiresAt > Date.now());
      phones.data.codes.push({ codeHash: hash(code), expiresAt: Date.now() + 10 * 60 * 1000 }); phones.save();
      return { code, expiresAt: Date.now() + 10 * 60 * 1000, urls: phoneAccess.port ? lanUrls(phoneAccess.port) : [], phoneAccess: !!phoneAccess.port };
    },
    'POST /api/phone/access': async (b) => { const r = await setPhoneAccess(!!b.on); settings.data.phoneAccess = !!b.on; settingsStore.save(); return r; },
    'GET /api/phone/access': () => ({ on: !!phoneAccess.port, port: phoneAccess.port, urls: phoneAccess.port ? lanUrls(phoneAccess.port) : [] }),
    'GET /api/network': () => ({ urls: cfg.host === '127.0.0.1' ? [] : lanUrls(cfg.port) }),
    'GET /api/phones': () => phones.data.phones.map(({ id, name, createdAt, lastSeen }) => ({ id, name, createdAt, lastSeen })),
    'DELETE /api/phones/:id': (b, id) => { phones.data.phones = phones.data.phones.filter((p) => p.id !== id); phones.flush(); audit.write({ kind: 'security', action: 'phone removed', id }); return { ok: true }; },
    'PATCH /api/ai/routes': (b) => (keyring.setRoutes(b), brain.status()),
    'POST /api/location': async (b) => { const loc = await geocode(String(b.name || '')); if (!loc) throw new Error(`Couldn't find ${b.name}.`); settings.data.location = loc; settingsStore.save(); return loc; },
    'GET /api/ambient': async () => {
      const now = new Date();
      const next = automations.reminders().filter((r) => !r.done && r.at && new Date(r.at) > now).sort((a, z) => new Date(a.at) - new Date(z.at))[0] || null;
      const w = settings.data.location ? await weather(settings.data.location).catch(() => null) : null;
      return { weather: w && { temp: w.now.temp, text: w.now.text, place: w.place.split(',')[0] }, next: next && { text: next.text, at: next.at }, quiet: engine.quiet() };
    },
    'GET /api/spotify': () => ({ ...spotify.status(), redirect: SPOTIFY_REDIRECT }),
    'POST /api/spotify/start': (b) => spotify.start(b.clientId),
    'POST /api/spotify/finish': (b) => spotify.finish(b.url),
    'DELETE /api/spotify': () => (spotify.disconnect(), spotify.status()),
    'POST /api/video': (b) => {
      const prompt = String(b.prompt || '').trim().slice(0, 1000);
      if (!prompt) throw new Error('Describe the video you want.');
      if (!video.available) throw new Error('Add a video key first (Hugging Face, fal.ai or Replicate) under AI configuration.');
      video.make(prompt).then((v) => broadcast('video', { ...v, prompt })).catch((e) => broadcast('notify', { level: 'warn', text: `The video didn't work: ${e.message}` }));
      return { ok: true, started: true };
    },
    // What's going on with this machine (the Pi): services, health and recent logs, to copy and send for help.
    'GET /api/diagnostics': async () => {
      const { execFile } = await import('node:child_process');
      const sh = (cmd, args) => new Promise((r) => execFile(cmd, args, { timeout: 5000, maxBuffer: 2e6 }, (e, out, err) => r(String(out || err || e?.message || '').trim())));
      const units = ['orbit', 'orbit-kiosk', 'orbit-companion', 'orbit-hotkey'];
      const states = await Promise.all(units.map(async (u) => `${u}: ${await sh('systemctl', ['is-active', u])}`));
      const logs = await sh('journalctl', ['--no-pager', '-o', 'short-iso', '-n', '150', ...units.flatMap((u) => ['-u', u])]);
      const h = await hostHealth().catch(() => null);
      const redact = (t) => t.replace(/token=[\w-]+/g, 'token=•••').replace(/(sk|gsk|hf|r8|xai)[-_][\w-]{8,}/g, '$1-•••');
      return { at: new Date().toISOString(), version: VERSION, services: states, health: h, brain: brain.status().provider, speech: phoneSpeech.available(), logs: redact(logs || 'No logs available (not running under systemd).') };
    },
    // ORBIT OS on a Raspberry Pi: update and console password from the dashboard (no terminal needed).
    // A root helper (orbit-root-tasks) picks up the request file.
    'GET /api/system': () => {
      const log = path.join(cfg.dataDir, 'root-task.log');
      return { piOs: fs.existsSync('/usr/local/bin/orbit-root-tasks'), last: fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').slice(-12).join('\n') : '' };
    },
    'POST /api/system/update': () => {
      if (!fs.existsSync('/usr/local/bin/orbit-root-tasks')) throw new Error('Only available on ORBIT OS for Raspberry Pi.');
      fs.writeFileSync(path.join(cfg.dataDir, 'root-task'), 'update\n');
      audit.write({ kind: 'security', action: 'update requested' });
      return { ok: true };
    },
    'POST /api/system/password': async (b) => {
      if (!fs.existsSync('/usr/local/bin/orbit-root-tasks')) throw new Error('Only available on ORBIT OS for Raspberry Pi.');
      const pw = String(b.password || '');
      if (pw.length < 4 || pw.length > 64 || /[\r\n]/.test(pw)) throw new Error('Use 4 to 64 characters.');
      const { execFile } = await import('node:child_process');
      const hashed = await new Promise((res, rej) => { const c = execFile('openssl', ['passwd', '-6', '-stdin'], (e, out) => (e ? rej(e) : res(String(out).trim()))); c.stdin.end(pw); });
      fs.writeFileSync(path.join(cfg.dataDir, 'root-task'), `password\n${hashed}\n`, { mode: 0o600 });
      audit.write({ kind: 'security', action: 'console password changed' });
      return { ok: true };
    },
    // ORBIT Internet: mobile data and hotspot.
    'GET /api/internet': () => network.status(),
    'POST /api/internet/mobile': async (b) => { const r = await network.setMobile(!!b.on); audit.write({ kind: 'network', action: `mobile data ${b.on ? 'on' : 'off'}` }); return { ...r, status: await network.status() }; },
    'POST /api/internet/hotspot': async (b) => { const r = await network.setHotspot({ on: !!b.on, ssid: b.ssid, password: b.password }); audit.write({ kind: 'network', action: `hotspot ${b.on ? 'on' : 'off'}` }); return { ...r, status: await network.status() }; },
    'GET /api/voiceid': () => voiceId.status(),
    'DELETE /api/voiceid': () => { voiceId.reset(); audit.write({ kind: 'security', action: 'voice ID removed' }); return voiceId.status(); },
    'PATCH /api/voiceid': (b) => { if (b.threshold >= 0.3 && b.threshold <= 0.8) { voiceId.store.data.threshold = +b.threshold; voiceId.store.save(); } return voiceId.status(); },
  };

  const handleRequest = async (req, res) => {
    const url = new URL(req.url, 'http://x');
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');
    try {
      if ((url.pathname === '/api/pair' || url.pathname === '/api/phone/pair') && req.method === 'POST' && limited(req)) {
        audit.write({ kind: 'security', action: 'pairing rate-limited', ip: ipOf(req) });
        return json(res, 429, { error: 'Too many wrong codes. Wait 15 minutes and make a new code.' });
      }
      if (url.pathname === '/api/pair' && req.method === 'POST') {
        const r = devices.pair(await readBody(req));
        if (!r) failed(req);
        audit.write({ kind: 'security', action: 'pair', ok: !!r, device: r?.device.name });
        if (r) broadcast('devices', { devices: devices.list() });
        return json(res, r ? 200 : 401, r || { error: 'Invalid or expired pairing code' });
      }
      if (url.pathname === '/api/health') return json(res, 200, { ok: true });
      // Opened from Home Assistant's sidebar (ingress): Home Assistant has signed the user in already.
      if (url.pathname === '/api/ingress-session') return fromIngress(req) ? json(res, 200, { token: cfg.adminToken }) : json(res, 404, { error: 'Not found' });
      if (url.pathname === '/spotify' && req.method === 'GET') {
        let msg = 'Spotify is connected. You can close this page.';
        try { if (!url.searchParams.get('state') || url.searchParams.get('state') !== spotify.data.state) throw new Error('This sign-in link is old. Start again from ORBIT.'); await spotify.finish(`http://x${req.url}`); }
        catch (e) { msg = e.message; }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(`<!doctype html><meta name=viewport content="width=device-width"><title>ORBIT</title><body style="font:16px system-ui;background:#0b0b0f;color:#eee;padding:32px"><p>${msg.replace(/[<>&]/g, '')}</p>`);
      }
      if (url.pathname === '/api/phone/pair' && req.method === 'POST') {
        const b = await readBody(req);
        const i = phones.data.codes.findIndex((c) => c.expiresAt > Date.now() && safeEq(c.codeHash, hash(String(b.code || ''))));
        if (i < 0) { failed(req); audit.write({ kind: 'security', action: 'phone pairing refused' }); return json(res, 401, { error: 'That code is wrong or has expired. Make a new one on your PC.' }); }
        phones.data.codes.splice(i, 1);
        const token = crypto.randomBytes(32).toString('base64url');
        const phone = { id: crypto.randomUUID(), name: String(b.name || 'Phone').slice(0, 40), tokenHash: hash(token), createdAt: new Date().toISOString(), lastSeen: null };
        phones.data.phones.push(phone); phones.flush();
        audit.write({ kind: 'security', action: 'phone paired', name: phone.name });
        return json(res, 200, { token, name: phone.name });
      }
      if (url.pathname.startsWith('/api/')) {
        if (!isAdmin(req, url)) return json(res, 401, { error: 'Unauthorized' });
        const media = url.pathname.match(/^\/api\/media\/([a-f0-9]{16})$/);
        if (media && req.method === 'GET') {
          const f = video.file(media[1]);
          if (!f || !fs.existsSync(f)) return json(res, 404, { error: 'Not found' });
          const size = fs.statSync(f).size, range = (req.headers.range || '').match(/bytes=(\d*)-(\d*)/);
          if (range) { // browsers stream video in pieces
            const start = range[1] ? +range[1] : 0, end = range[2] ? Math.min(+range[2], size - 1) : size - 1;
            res.writeHead(206, { 'content-type': 'video/mp4', 'content-range': `bytes ${start}-${end}/${size}`, 'accept-ranges': 'bytes', 'content-length': end - start + 1, 'cache-control': 'private, max-age=86400' });
            return fs.createReadStream(f, { start, end }).pipe(res);
          }
          res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': size, 'accept-ranges': 'bytes', 'cache-control': 'private, max-age=86400' });
          return fs.createReadStream(f).pipe(res);
        }
        let fn = routes[`${req.method} ${url.pathname}`], id = null;
        if (!fn) for (const [pattern, handler] of Object.entries(routes)) {
          const [method, p] = pattern.split(' ');
          if (method !== req.method || !p.includes(':id')) continue;
          const m = url.pathname.match(new RegExp(`^${p.replace(':id', '([\\w-]+)')}$`));
          if (m) { fn = handler; id = m[1]; break; }
        }
        if (!fn) return json(res, 404, { error: 'Not found' });
        const body = ['POST', 'PATCH', 'PUT'].includes(req.method) ? await readBody(req) : {};
        try { return json(res, 200, (await fn(body, id)) ?? { ok: false }); }
        catch (e) { return json(res, e.code === 'SENSITIVE' ? 409 : 400, { error: e.message, code: e.code }); }
      }
      // Static dashboard
      const file = path.normalize(path.join(webRoot, url.pathname === '/' ? 'index.html' : url.pathname));
      if (!file.startsWith(webRoot) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end('Not found'); }
      // Always revalidate the dashboard's files, and stamp script/style addresses with the version,
      // so browsers and CDNs (e.g. Cloudflare) never keep running an old version after an update.
      const ext = path.extname(file);
      const etag = `"${VERSION}"`;
      const headers = { 'content-type': MIME[ext] || 'application/octet-stream', 'cache-control': 'no-cache, must-revalidate', etag, 'content-security-policy': "default-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data: blob:; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com" };
      if (req.headers['if-none-match'] === etag) { res.writeHead(304, headers); return res.end(); }
      if (ext === '.html' || ext === '.js') { res.writeHead(200, headers); return res.end(stamp(fs.readFileSync(file, 'utf8'), ext)); }
      res.writeHead(200, headers);
      fs.createReadStream(file).pipe(res);
    } catch (e) { json(res, 500, { error: 'Server error' }); }
  };
  const server = http.createServer(handleRequest);

  // ---- realtime ------------------------------------------------------------
  const wss = new WebSocketServer({ noServer: true, maxPayload: 12 * 1024 * 1024 });
  const handleUpgrade = (req, socket, head) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/ws/ui') {
      if (!isAdmin(req, url)) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); return socket.destroy(); }
      return wss.handleUpgrade(req, socket, head, (ws) => onUi(ws));
    }
    if (url.pathname === '/ws/device') {
      const token = (req.headers.authorization || '').replace(/^Bearer /, '');
      const device = devices.authenticate(token);
      if (!device) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); return socket.destroy(); }
      return wss.handleUpgrade(req, socket, head, (ws) => onDevice(ws, device));
    }
    socket.destroy();
  };
  server.on('upgrade', handleUpgrade);

  // Phone access: a second entrance on the home network, only while switched on.
  const phoneAccess = { server: null, port: 0 };
  async function setPhoneAccess(on, port = 7790) {
    if (phoneAccess.server) { phoneAccess.server.close(); phoneAccess.server = null; phoneAccess.port = 0; }
    if (!on) return { on: false };
    const srv = http.createServer(handleRequest); srv.on('upgrade', handleUpgrade);
    const tryListen = (p) => new Promise((resolve, reject) => { srv.once('error', reject); srv.listen(p, '0.0.0.0', () => resolve(srv.address().port)); });
    phoneAccess.port = await tryListen(port).catch(() => tryListen(0));
    phoneAccess.server = srv;
    audit.write({ kind: 'security', action: 'phone access on', port: phoneAccess.port });
    return { on: true, port: phoneAccess.port, urls: lanUrls(phoneAccess.port) };
  }

  // Several screens/phones may hear the same sentence. Within a short window only the one that heard
  // it loudest (closest to you) answers; the others go quiet.
  const arb = { items: [], timer: null };
  const similar = (a, b) => { const A = new Set(a.toLowerCase().match(/\w+/g) || []), B = b.toLowerCase().match(/\w+/g) || []; if (!A.size || !B.length) return true; return B.filter((w) => A.has(w)).length / Math.max(A.size, B.length) >= 0.5; };
  function arbitrate(ws, msg, heard, emit) {
    const listeners = [...uiClients].filter((c) => c.meta?.voice && c.readyState === 1).length;
    if (listeners < 2) return Promise.resolve(true);
    return new Promise((resolve) => {
      arb.items.push({ ws, text: msg.text, level: heard?.level ?? 0, resolve, emit });
      if (arb.timer) return;
      arb.timer = setTimeout(() => {
        const items = arb.items; arb.items = []; arb.timer = null;
        const winner = items.reduce((a, b) => (b.level > a.level ? b : a));
        for (const it of items) {
          if (it === winner || !similar(winner.text, it.text)) { it.resolve(true); continue; }
          it.emit('done', { text: '', ok: true, interrupted: true, answeredElsewhere: true }); it.emit('state', { state: 'idle' });
          it.resolve(false);
        }
      }, 450);
    });
  }

  function onUi(ws) {
    uiClients.add(ws);
    const sessionId = crypto.randomUUID();
    const speech = phoneSpeech.attach(ws);
    ws.sessionId = sessionId; ws.meta = {};
    ws.send(JSON.stringify({ type: 'hello', sessionId, overview: overview() }));
    ws.on('message', async (raw, isBinary) => {
      if (isBinary) return speech.onAudio(raw);
      let msg; try { msg = JSON.parse(raw); } catch { return; }
      if (msg.type?.startsWith('speech-')) return speech.onMessage(msg);
      const emit = (type, data) => { if (ws.readyState === 1) ws.send(JSON.stringify({ type, ...data })); };
      if (msg.type === 'client-info') { ws.meta = { room: String(msg.room || '').slice(0, 30), voice: !!msg.voice }; return; }
      if (msg.type === 'approve') {
        // A spoken "approve" counts only from the owner's voice once voice ID is set up.
        if (msg.ok && msg.spoken && engine.voiceVerdict?.get(sessionId) === false) { emit('notify', { text: "I don't recognise your voice, so I won't approve that.", speak: true }); return; }
        engine.agent.resolveApproval(msg.id, msg, sessionId);
      }
      if (msg.type === 'new-session') engine.agent.reset(sessionId);
      if (msg.type === 'utterance') {
        const heard = msg.source === 'voice' ? speech.lastHeard() : null;
        // Voice ID setup: the next few spoken sentences teach ORBIT this voice.
        if (voiceId.isEnrolling(sessionId) && msg.source === 'voice') {
          const r = voiceId.addSample(sessionId, heard?.print);
          const text = r.error ? "I couldn't get a clear sample. Say it again, a bit longer." : r.done ? "Done. I'll recognise your voice now, and only you can confirm risky commands by voice." : `Got it. ${r.left} more.`;
          if (r.done) audit.write({ kind: 'security', action: 'voice ID set up' });
          emit('done', { text, ok: !r.error }); emit('state', { state: 'idle' });
          return;
        }
        if (msg.source === 'voice' && !(await arbitrate(ws, msg, heard, emit))) return;
        await engine.handle({ text: msg.text, sessionId, source: msg.source, emit, mode: msg.mode === 'code' ? 'code' : 'chat', voice: heard });
        broadcast('recent', { recent: engine.recent.slice(0, 12) });
      }
      if (msg.type === 'interrupt') engine.cancel(sessionId);
      if (msg.type === 'state') broadcast('core', { state: msg.state }); // listening/idle from the voice engine
    });
    ws.on('close', () => { uiClients.delete(ws); engine.cancel(sessionId); speech.close(); });
  }

  function onDevice(ws, device) {
    const old = devices.sockets.get(device.id); if (old) old.close(4000, 'replaced');
    devices.sockets.set(device.id, ws);
    devices.touch(device.id);
    audit.write({ kind: 'device', device: device.name, action: 'connected' });
    ws.send(JSON.stringify({ type: 'welcome', device: devices.public(device) }));
    broadcast('devices', { devices: devices.list() });
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('message', (raw) => {
      let msg; try { msg = JSON.parse(raw); } catch { return; }
      if (msg.type === 'result') engine.onDeviceResult(msg);
      if (msg.type === 'status') {
        devices.touch(device.id, msg.status); broadcast('devices', { devices: devices.list() });
        // Heat warning (e.g. a Raspberry Pi without enough cooling), at most once an hour per device.
        const st = msg.status || {};
        if ((st.temperature >= 80 || st.overheating || st.throttled || st.underVoltage) && Date.now() - (heatWarned.get(device.id) || 0) > 3600e3) {
          heatWarned.set(device.id, Date.now());
          broadcast('notify', { level: 'warn', text: st.underVoltage ? `${device.name}'s power supply is too weak. Use the official 5V 3A power supply.` : `${device.name} is too hot${st.temperature ? ` (${st.temperature} °C)` : ''} and is slowing itself down. It needs better cooling.` });
        }
      }
    });
    ws.on('close', () => {
      if (devices.sockets.get(device.id) === ws) devices.sockets.delete(device.id);
      broadcast('devices', { devices: devices.list() });
      if (settings.data.proactive.deviceAlerts) broadcast('notify', { level: 'warn', text: `${device.name} went offline.` });
    });
  }

  const heartbeat = setInterval(() => {
    for (const ws of devices.sockets.values()) { if (!ws.isAlive) ws.terminate(); else { ws.isAlive = false; ws.ping(); } }
  }, 20000);
  const reminderTimer = setInterval(() => {
    if (!settings.data.proactive.reminders) return;
    for (const r of automations.due()) { r.fired = true; automations.store.save(); broadcast('notify', { level: 'info', text: `Reminder: ${r.text}`, speak: true, reminderId: r.id }); }
  }, 15000);

  // Warn before ORBIT's own machine (the Pi) gets hot enough to slow down (it throttles at 80 °C).
  let hostWarnAt = 0;
  const hostTimer = setInterval(async () => {
    if (!settings.data.proactive.deviceAlerts) return;
    const h = await hostHealth().catch(() => null);
    if (!h || Date.now() - hostWarnAt < 30 * 60e3) return;
    const hot = h.temperature >= 75 || h.overheating || h.throttled;
    if (!hot && !h.underVoltage) return;
    hostWarnAt = Date.now();
    broadcast('notify', { level: 'warn', speak: !engine.quiet(), text: h.underVoltage ? `${h.name}'s power supply is too weak. Use the official 5V 3A supply.` : `${h.name} is getting hot (${h.temperature} °C). Check the fan and give it some air before it slows down.` });
  }, 120e3);
  hostTimer.unref?.();

  if (settings.data.phoneAccess) setPhoneAccess(true).catch(() => {});
  return {
    setPhoneAccess, server, engine, devices, memory, automations, brain, keyring,
    listen: (port = cfg.port, host = cfg.host) => new Promise((r) => server.listen(port, host, () => r(server.address()))),
    close: () => { if (phoneAccess.server) phoneAccess.server.close(); clearInterval(heartbeat); clearInterval(reminderTimer); clearInterval(hostTimer); clearInterval(netTimer); for (const c of wss.clients) c.terminate(); return new Promise((r) => server.close(r)); },
  };
}

if (process.argv[1] && import.meta.url === (await import('node:url')).pathToFileURL(process.argv[1]).href) {
  const orbit = createOrbit();
  const addr = await orbit.listen();
  console.log(`\n  ORBIT is online at http://${addr.address}:${addr.port}`);
  console.log(`  AI provider: ${orbit.brain.status().provider}`);
  console.log(`  Dashboard token: ${config.adminToken}\n  (stored in data/admin-token)\n`);
}

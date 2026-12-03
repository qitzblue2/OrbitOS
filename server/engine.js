// The ORBIT execution engine:
// transcribe -> understand -> local or AI -> resolve target -> check permission -> execute -> verify -> confirm.
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import { parseIntent, stripWake } from './intents.js';
import { CAPABILITIES } from './devices.js';
import { weather, weatherSentence, weatherCard, geocode, hostHealth, healthSentence, healthCard, isQuiet } from './features.js';

const AGENTY = /\b(create|build|make me|make a|write (?:me )?(?:a|an|the|some)|set up|setup|install|scaffold|generate|code|program|script|website|web ?site|web ?page|app\b|project|refactor|debug|fix (?:my|the|this)|organi[sz]e (?:my )?files|rename (?:my )?files)\b/i;
const ACTIONY = /\b(open|launch|start|run|close|quit|exit|turn|switch|set|put|play|pause|resume|skip|next|mute|unmute|lock|shut|restart|search|google|look up|screenshot|dim|brighten|raise|lower|increase|decrease|louder|quieter|volume|lights?|music|song|playlist|text|message|activate|fire up|bring up|need)\b/i;
const YES = /^(yes|yeah|yep|confirm|confirmed|do it|go ahead|proceed|sure|affirmative)\b/i;
const NO = /^(no|nope|cancel|stop|don't|abort|never ?mind)\b/i;

export class Engine {
  constructor({ brain, memory, devices, home, automations, audit, settings }) {
    Object.assign(this, { brain, memory, devices, home, automations, audit, settings });
    this.pending = new Map();   // requestId -> resolver for device acks
    this.confirms = new Map();  // sessionId -> { intent, expiresAt }
    this.active = new Map();    // sessionId -> AbortController for the current AI stream
    this.recent = [];           // recent commands for the dashboard
  }

  persona() { return { userName: this.settings.data.userName, tone: this.settings.data.tone, customInstructions: this.settings.data.customInstructions, quiet: this.quiet(), globalNotes: this.globalMemory?.text() || '' }; }
  quiet(now = new Date()) { return isQuiet(this.settings.data.quietHours, now); }
  // Optional extras wired in by the server: spotify, voiceId, rooms() -> [names], announce(room, text, from), project(md, seconds)
  get x() { return this.extras || {}; }
  // Online device allowed to do `capability`: the one named, else the Raspberry Pi, else any.
  pickDevice(capability, hint) {
    const all = this.devices.store.data.devices.filter((d) => !d.revoked && this.devices.sockets.has(d.id));
    const ok = all.filter((d) => d.permissions.includes(capability));
    const h = hint?.toLowerCase();
    return (h && all.find((d) => d.name.toLowerCase().includes(h))) || ok.find((d) => /\bpi\b|raspberry/i.test(d.name)) || ok[0] || all.find((d) => /\bpi\b|raspberry/i.test(d.name)) || null;
  }

  // ---- device transport ----------------------------------------------------
  sendToDevice(device, capability, params, timeoutMs) {
    const ws = this.devices.sockets.get(device.id);
    if (!ws) return Promise.resolve({ ok: false, message: `${device.name} is offline.` });
    const id = crypto.randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.pending.delete(id); resolve({ ok: false, message: `${device.name} didn't confirm in time, so I can't say it worked.` }); }, timeoutMs || this.settings.ackTimeoutMs);
      this.pending.set(id, (r) => { clearTimeout(timer); resolve(r); });
      ws.send(JSON.stringify({ type: 'command', id, capability, params }));
    });
  }
  onDeviceResult(msg) {
    const done = this.pending.get(msg.id);
    if (done) { this.pending.delete(msg.id); done({ ok: !!msg.ok, message: msg.message, data: msg.data }); }
  }

  // ---- public entry --------------------------------------------------------
  // emit(event, payload) streams state to the UI: state | text | delta | done | action | confirm | error
  async handle({ text, sessionId = 'default', source = 'text', emit: rawEmit = () => {}, mode = 'chat', voice = null }) {
    // At night (quiet hours) replies are marked quiet so screens and phones speak softly.
    const quiet = this.quiet();
    const emit = quiet ? (type, data) => rawEmit(type, type === 'done' ? { ...data, quiet: true } : data) : rawEmit;
    // Voice ID: true = the owner's voice, false = someone else, null = can't tell (typed, or not set up).
    const voiceOk = source === 'voice' && this.x.voiceId ? this.x.voiceId.matches(voice?.print) : null;
    const started = performance.now();
    const said = String(text || '').trim();
    if (!said) return;
    this.cancel(sessionId); // barge-in: a new utterance interrupts the previous answer
    emit('state', { state: 'processing' });

    // Pending confirmation for a sensitive action
    const conf = this.confirms.get(sessionId);
    if (conf && conf.expiresAt > Date.now()) {
      const bare = stripWake(said);
      if (YES.test(bare)) { this.confirms.delete(sessionId); return this.finish(emit, await this.execute(conf.intent, { sessionId, emit, confirmed: true, voiceOk: conf.voiceOk }), started, said, undefined, sessionId); }
      if (NO.test(bare)) { this.confirms.delete(sessionId); return this.finish(emit, { ok: true, say: 'Cancelled.' }, started, said, undefined, sessionId); }
    }
    this.confirms.delete(sessionId);

    // Coding sessions, and multi-step tasks ("create me a website"), go to the agent with tools.
    this.voiceVerdict = this.voiceVerdict || new Map(); this.voiceVerdict.set(sessionId, voiceOk);
    if (this.agent && (mode === 'code' || AGENTY.test(said)) && this.brain.status().provider !== 'offline') return this.runAgent({ said, sessionId, emit, started, mode });

    const intent = parseIntent(said);
    if (intent) {
      const res = await this.execute(intent, { sessionId, emit, utterance: said, voiceOk });
      if (res?.handled) return;
      if (res) return this.finish(emit, res, started, said, intent, sessionId);
    }
    // Sounds like an action but wasn't phrased as one: let the fast model map it to a command.
    if (ACTIONY.test(said)) {
      const routed = await this.brain.route(stripWake(said), { routines: this.automations.routines().map((r) => r.name) });
      const second = routed && parseIntent(routed);
      if (second && second.type !== 'greeting') {
        emit('routed', { from: said, to: routed });
        const res = await this.execute(second, { sessionId, emit, utterance: said, voiceOk });
        if (res?.handled) return;
        if (res) return this.finish(emit, res, started, said, second, sessionId);
      }
    }
    // Connected to Home Assistant: the AI answers with its Home Assistant tools, so it can act on anything in the home.
    if (this.agent?.ha && this.brain.status().provider !== 'offline') {
      // Everyday home commands and questions use the fast model; bigger jobs keep the deep one.
      const tier = AGENTY.test(said) || said.length > 220 ? 'reasoning' : 'fast';
      try { return await this.runAgent({ said, sessionId, emit, started, mode: 'chat', fallbackOnError: true, tier }); }
      catch { /* model without tool support: plain answer below */ }
    }
    return this.think({ text: stripWake(said) || said, sessionId, emit, started, spoken: source === 'voice' });
  }

  async runAgent({ said, sessionId, emit, started, mode, fallbackOnError = false, tier = 'reasoning' }) {
    const ctrl = new AbortController();
    this.active.set(sessionId, ctrl);
    try {
      const text = await this.agent.run({ text: stripWake(said) || said, sessionId, emit, mode, signal: ctrl.signal, tier });
      emit('delta', { text });
      const ms = Math.round(performance.now() - started);
      this.recent.unshift({ at: new Date().toISOString(), said, reply: text.slice(0, 200), ok: true, ms, kind: mode === 'code' ? 'code' : 'agent' });
      this.recent.length = Math.min(this.recent.length, 30);
      this.globalMemory?.add(stripWake(said) || said, text);
      emit('done', { text, ok: true, ms, route: mode === 'code' ? 'code' : 'agent' });
      emit('state', { state: 'idle' });
    } catch (e) {
      if (ctrl.signal.aborted) { emit('done', { text: 'Stopped.', ok: true, interrupted: true }); return; }
      if (fallbackOnError) throw e;
      emit('error', { message: e.message });
      emit('done', { text: e.message, ok: false });
      emit('state', { state: 'error' });
    } finally { if (this.active.get(sessionId) === ctrl) this.active.delete(sessionId); }
  }

  cancel(sessionId) { const c = this.active.get(sessionId); if (c) { c.abort(); this.active.delete(sessionId); } }

  // Instant local answers are part of the conversation too, so follow-ups ("and times 2?") make sense.
  remember(sessionId, said, reply) {
    if (!sessionId || !reply) return;
    this.globalMemory?.add(said, reply);
    try { this.memory.pushTurn(sessionId, 'user', said); this.memory.pushTurn(sessionId, 'assistant', reply); } catch {}
    const h = this.agent?.sessions; if (!h) return;
    const list = h.get(sessionId) || [];
    list.push({ role: 'user', content: said }, { role: 'assistant', content: reply, toolCalls: [] });
    h.set(sessionId, list.slice(-80));
  }

  finish(emit, res, started, said, intent, sessionId) {
    if (res.say) this.remember(sessionId, stripWake(said) || said, res.say);
    const ms = Math.round(performance.now() - started);
    const entry = { at: new Date().toISOString(), said, reply: res.say, ok: res.ok !== false, ms, kind: intent?.type || 'ai' };
    this.recent.unshift(entry); this.recent.length = Math.min(this.recent.length, 30);
    if (res.confirm) emit('confirm', { prompt: res.say, capability: res.capability });
    emit('done', { text: res.say, ok: res.ok !== false, ms, route: 'local', data: res.data });
    emit('state', { state: res.ok === false ? 'error' : 'idle' });
    return entry;
  }

  // ---- local execution -----------------------------------------------------
  async execute(intent, ctx) {
    const { emit } = ctx;
    switch (intent.type) {
      case 'greeting': return { ok: true, say: this.greeting() };
      case 'stop': this.cancel(ctx.sessionId); return { ok: true, say: '' };
      case 'mic.off': emit('mic', { enabled: false }); return { ok: true, say: 'Listening is off.' };
      case 'local': return { ok: true, say: intent.answer };
      case 'briefing': return { ok: true, say: this.briefing() };
      case 'model.which': { const b = this.brain.status(); return { ok: true, say: b.provider === 'offline' ? "I don't have an AI key yet." : `I'm using ${b.fastModel} for quick answers and ${b.reasoningModel} for harder ones.` }; }
      case 'model.switch': {
        const hit = await this.brain.findModel(intent.name);
        if (!hit) return { ok: false, say: `I couldn't find a model called ${intent.name} among your providers.` };
        this.brain.keyring.setRoutes({ fast: { provider: hit.provider, model: hit.model }, reasoning: { provider: hit.provider, model: hit.model } });
        emit('model', this.brain.status());
        return { ok: true, say: `Switched to ${hit.model}.` };
      }
      case 'memory.add': {
        try { this.memory.add({ text: intent.text, kind: 'fact', source: 'voice' }); emit('memory', {}); return { ok: true, say: "Noted. I'll remember that." }; }
        catch (e) { return { ok: false, say: e.code === 'SENSITIVE' ? "That looks sensitive, so I haven't saved it. You can add it yourself from the Memory screen." : e.message }; }
      }
      case 'memory.forget': {
        const hits = this.memory.recall(intent.text, 3);
        if (!hits.length) return { ok: false, say: "I don't have anything like that stored." };
        this.memory.remove(hits[0].id); emit('memory', {});
        return { ok: true, say: `Forgotten: ${hits[0].text}` };
      }
      case 'routine': return this.runRoutine(intent.name, ctx);
      case 'chain': {
        for (const step of intent.steps) { const r = await this.execute(step, ctx); if (!r.ok) return r; }
        return { ok: true, say: intent.speak };
      }
      case 'home.lights': case 'home.temperature': case 'home.thermostat': return this.homeAction(intent, emit);
      case 'wake.device': return this.wakeOnLan(intent.hint);
      case 'action':
        if (intent.capability === 'media.control' && !intent.hint && this.x.spotify?.connected) {
          try { return await this.x.spotify.control(intent.params.action); } catch { /* fall back to the computer's media keys */ }
        }
        return this.deviceAction(intent, ctx);
      case 'weather': case 'location.set': return this.weatherAction(intent);
      case 'reminders.show': {
        const list = this.automations.reminders().filter((r) => !r.done);
        if (!list.length) return { ok: true, say: 'Your to-do list is empty.' };
        const md = ['# To do', ...list.map((r) => `- ${r.text}${r.at ? ` (${new Date(r.at).toLocaleString('en', { weekday: 'short', hour: 'numeric', minute: '2-digit' })})` : ''}`)].join('\n');
        this.x.project?.(md, 60);
        return { ok: true, say: `You have ${list.length} thing${list.length > 1 ? 's' : ''} on your list. ${this.x.project ? "It's on the screen." : list.slice(0, 3).map((r) => r.text).join(', ')}` };
      }
      case 'project.clear': this.x.project?.('', 0); return { ok: true, say: 'Done.' };
      case 'health': {
        const h = await hostHealth();
        if (intent.show || this.x.project) this.x.project?.(healthCard(h), 45);
        return { ok: true, say: healthSentence(h), data: h };
      }
      case 'camera.look': {
        const device = this.pickDevice('camera.capture', intent.hint);
        if (!device) return { ok: false, say: 'No camera is connected. Plug a camera into the Pi, then turn on "Use the camera" for it under Security.' };
        return this.deviceAction({ type: 'action', capability: 'camera.capture', params: { analyze: true }, hint: device.name, analyzeQuestion: `${intent.question}? Answer from the photo taken just now by the camera.` }, ctx);
      }
      case 'intercom': {
        const rooms = this.x.rooms?.() || [];
        if (intent.room) {
          const r = intent.room.toLowerCase();
          const room = rooms.find((x) => x.toLowerCase() === r || x.toLowerCase().includes(r) || r.includes(x.toLowerCase()));
          if (!room) return null; // not a room name: let the AI handle "tell the story of..."
          const n = this.x.announce(room, intent.message, ctx.sessionId);
          return n ? { ok: true, say: `Told the ${room.toLowerCase()}.` } : { ok: false, say: `Nothing is listening in the ${room.toLowerCase()} right now.` };
        }
        const n = this.x.announce?.(null, intent.message, ctx.sessionId) || 0;
        return n ? { ok: true, say: `Announced on ${n} device${n > 1 ? 's' : ''}.` } : { ok: false, say: 'No other devices are listening right now.' };
      }
      case 'bt': {
        const cap = { pair: 'bt.pair', connect: 'bt.connect', disconnect: 'bt.disconnect' }[intent.action];
        const device = this.pickDevice(cap, intent.hint);
        if (!device) return { ok: false, say: "The Pi's companion isn't connected, so I can't reach Bluetooth." };
        if (intent.action === 'pair') ctx.emit('notify', { text: 'Looking for speakers in pairing mode for 15 seconds…' });
        return this.deviceAction({ type: 'action', capability: cap, params: { name: intent.name }, hint: device.name }, ctx);
      }
      case 'spotify': {
        const sp = this.x.spotify;
        if (!sp?.connected) return { ok: false, say: 'Spotify isn\'t connected yet. Connect it under Settings on the dashboard.' };
        try {
          if (intent.action === 'liked') return await sp.liked(intent);
          if (intent.action === 'now') return await sp.now();
          return await sp.play(intent);
        } catch (e) { return { ok: false, say: e.message }; }
      }
      case 'video': {
        const vm = this.x.video;
        if (!vm?.available) return { ok: false, say: 'To make videos, add a video key first: Hugging Face, fal.ai or Replicate, under AI configuration.' };
        // Takes a minute or more: answer now, show the video on every screen when it is ready.
        vm.make(intent.prompt).then((v) => {
          this.x.broadcast?.('video', { ...v, prompt: intent.prompt });
          this.x.broadcast?.('notify', { text: 'Your video is ready.', speak: true });
        }).catch((e) => this.x.broadcast?.('notify', { level: 'warn', text: `The video didn't work: ${e.message}`, speak: true }));
        return { ok: true, say: "I'm making that video. It usually takes one to three minutes; I'll show it when it's ready." };
      }
      case 'net.mobile': case 'net.hotspot': case 'net.usage': {
        const n = this.x.network; if (!n) return { ok: false, say: 'Internet controls are not available here.' };
        try {
          if (intent.type === 'net.usage') { const s = await n.status(); return { ok: true, say: `You've used ${s.usage.gb} gigabytes of mobile data this month.` }; }
          const r = intent.type === 'net.mobile' ? await n.setMobile(intent.on) : await n.setHotspot({ on: intent.on });
          return { ok: true, say: r.note };
        } catch (e) { return { ok: false, say: e.message }; }
      }
      case 'voiceid.enroll':
        if (!this.x.voiceId) return { ok: false, say: 'Voice ID isn\'t available here.' };
        this.x.voiceId.startEnroll(ctx.sessionId);
        return { ok: true, say: 'Okay. Say "Hey Orbit" and then any sentence, three times. For example: Hey Orbit, this is my voice.' };
      default: return null;
    }
  }

  async weatherAction(intent) {
    if (intent.type === 'location.set') {
      const loc = await geocode(intent.name).catch(() => null);
      if (!loc) return { ok: false, say: `I couldn't find ${intent.name}.` };
      this.settings.data.location = loc; this.settingsSave?.();
      return { ok: true, say: `Got it, you're in ${loc.name}.` };
    }
    const loc = this.settings.data.location;
    if (!loc?.lat) return { ok: false, say: 'Tell me where you live first, for example: set my location to Amsterdam.' };
    try {
      const w = await weather(loc);
      if (intent.show) { this.x.project?.(weatherCard(w), 60); return { ok: true, say: `${weatherSentence(w)}${this.x.project ? ' The week is on the screen.' : ''}` }; }
      return { ok: true, say: weatherSentence(w) };
    } catch { return { ok: false, say: "I couldn't get the weather right now." }; }
  }

  async homeAction(intent, emit) {
    emit('state', { state: 'executing' });
    const tag = this.home.simulated ? ' (simulated)' : '';
    try {
      if (intent.type === 'home.lights') {
        const r = await this.home.lights(intent);
        this.audit.write({ kind: 'home', action: 'lights', params: intent, ok: r.ok, via: this.home.name });
        if (!r.ok) return { ok: false, say: r.message };
        const where = intent.area ? `${intent.area} lights` : 'lights';
        return { ok: true, say: intent.on ? (intent.brightness != null ? `${cap(where)} at ${intent.brightness} percent${tag}.` : `${cap(where)} on${tag}.`) : `${cap(where)} off${tag}.` };
      }
      if (intent.type === 'home.temperature') {
        const r = await this.home.temperature(intent);
        return r.ok ? { ok: true, say: `It's ${r.value}${r.unit.replace('°', ' degrees ').replace(/ C$/, '')} in the ${(r.name || 'room').toLowerCase()}${tag}.` } : { ok: false, say: r.message };
      }
      const r = await this.home.thermostat(intent);
      this.audit.write({ kind: 'home', action: 'thermostat', params: intent, ok: r.ok, via: this.home.name });
      return r.ok ? { ok: true, say: `Thermostat set to ${intent.value} degrees${tag}.` } : { ok: false, say: r.message };
    } catch (e) {
      return { ok: false, say: `${this.home.name} isn't responding.` };
    }
  }

  async deviceAction(intent, ctx) {
    const { emit } = ctx;
    const device = this.devices.resolve(intent.hint);
    if (!device) return { ok: false, say: this.devices.list().length ? 'None of your devices are online right now.' : 'No devices are connected yet. Pair one from the Devices screen.' };
    const capDef = CAPABILITIES[intent.capability];
    if (!device.permissions.includes(intent.capability)) {
      this.audit.write({ kind: 'device', device: device.name, capability: intent.capability, ok: false, reason: 'not permitted' });
      return { ok: false, say: `${device.name} isn't allowed to ${capDef.label.toLowerCase()}. You can grant that in Security.` };
    }
    if (capDef.sensitive && ctx.voiceOk === false) {
      this.audit.write({ kind: 'security', action: 'voice not recognised', capability: intent.capability, device: device.name });
      return { ok: false, say: "I don't recognise your voice, so I won't do that." };
    }
    if (capDef.sensitive && !ctx.confirmed) {
      this.confirms.set(ctx.sessionId, { intent, expiresAt: Date.now() + 30000, voiceOk: ctx.voiceOk });
      const what = intent.capability === 'message.send' ? `send "${intent.params.body}" to ${intent.params.to}` : `${capDef.label.toLowerCase()} on ${device.name}`;
      return { ok: true, confirm: true, capability: intent.capability, say: `Shall I ${what}? Say yes to confirm.` };
    }
    emit('state', { state: 'executing' });
    emit('action', { device: device.name, capability: intent.capability, params: intent.params, status: 'sent' });
    const r = await this.sendToDevice(device, intent.capability, intent.params);
    this.audit.write({ kind: 'device', device: device.name, deviceId: device.id, capability: intent.capability, params: redact(intent.params), ok: r.ok, message: r.message, confirmed: !!ctx.confirmed });
    emit('action', { device: device.name, capability: intent.capability, status: r.ok ? 'ok' : 'failed', message: r.message });
    if (!r.ok) return { ok: false, say: r.message || `${device.name} reported a failure.` };

    if ((intent.capability === 'screen.capture' || intent.capability === 'camera.capture') && intent.params.analyze && r.data?.image) {
      await this.think({ text: intent.analyzeQuestion || 'What is on my screen? If there is an error, explain how to fix it.', sessionId: ctx.sessionId, emit, image: { data: r.data.image, mediaType: r.data.mediaType }, started: performance.now() });
      return { ok: true, say: null, handled: true };
    }
    if (intent.capability === 'system.status' && r.data) return { ok: true, say: describeStatus(device.name, r.data), data: r.data };
    return { ok: true, say: r.message && !intent.speak ? r.message : (intent.speak || 'Done.'), data: r.data };
  }

  async runRoutine(name, ctx) {
    const routine = this.automations.find(name);
    if (!routine) return { ok: false, say: `I don't have a ${name} routine. You can create one in Automations.` };
    ctx.emit('state', { state: 'executing' });
    const failed = [];
    for (const step of routine.steps) {
      const intent = parseIntent(step);
      const r = intent ? await this.execute(intent, { ...ctx, confirmed: false }) : { ok: false, say: `I don't know how to "${step}".` };
      if (!r.ok || r.confirm) failed.push(step);
      ctx.emit('action', { routine: routine.label, step, status: r.ok && !r.confirm ? 'ok' : 'failed', message: r.say });
    }
    this.audit.write({ kind: 'routine', routine: routine.label, ok: !failed.length, failed });
    if (!failed.length) return { ok: true, say: `${routine.label} is ready.` };
    if (failed.length === routine.steps.length) return { ok: false, say: `${routine.label} didn't run. ${failed.length} steps failed.` };
    return { ok: false, say: `${routine.label} is partly ready. ${failed.length} of ${routine.steps.length} steps didn't complete.` };
  }

  wakeOnLan(hint) {
    const all = this.devices.store.data.devices.filter((d) => !d.revoked && d.status?.mac);
    const d = (hint && all.find((x) => x.name.toLowerCase().includes(hint.toLowerCase()))) || all[0];
    if (!d) return Promise.resolve({ ok: false, say: "I don't know a network address for that computer yet. Connect its Companion once so I can learn it." });
    const mac = Buffer.from(d.status.mac.replace(/[^0-9a-f]/gi, ''), 'hex');
    const packet = Buffer.concat([Buffer.alloc(6, 0xff), ...Array(16).fill(mac)]);
    return new Promise((resolve) => {
      const s = dgram.createSocket('udp4');
      s.bind(() => { s.setBroadcast(true); s.send(packet, 9, '255.255.255.255', () => { s.close(); this.audit.write({ kind: 'device', device: d.name, capability: 'wake', ok: true }); resolve({ ok: true, say: `Wake signal sent to ${d.name}. I'll tell you when it's online.` }); }); });
    });
  }

  // ---- AI reasoning --------------------------------------------------------
  async think({ text, sessionId, emit, image = null, started, spoken = false }) {
    const ctrl = new AbortController();
    this.active.set(sessionId, ctrl);
    const memories = this.memory.recall(text);
    if (memories.length) emit('memory', { recalled: memories.map((m) => m.id) });
    let full = '', meta = null, thinkingSent = false;
    try {
      for await (const part of this.brain.answer({ text, image, history: this.memory.context(sessionId), memories, devices: this.devices.list(), persona: { ...this.persona(), spoken }, signal: ctrl.signal })) {
        if (part.thinking) { if (!thinkingSent) { thinkingSent = true; emit('thinking', {}); } continue; }
        if (part.meta) { meta = part.meta; emit('state', { state: 'speaking', ...meta }); continue; }
        full += part.delta;
        emit('delta', { text: part.delta });
      }
      this.memory.pushTurn(sessionId, 'user', text);
      this.memory.pushTurn(sessionId, 'assistant', full);
      const ms = Math.round(performance.now() - started);
      this.recent.unshift({ at: new Date().toISOString(), said: text, reply: full.slice(0, 200), ok: true, ms, kind: `ai:${meta?.tier}` });
      this.recent.length = Math.min(this.recent.length, 30);
      this.globalMemory?.add(text, full);
      emit('done', { text: full, ok: true, ms, route: meta?.tier, model: meta?.model });
      emit('state', { state: 'idle' });
    } catch (e) {
      if (ctrl.signal.aborted) { emit('done', { text: full, ok: true, interrupted: true }); return; }
      emit('error', { message: e.message });
      emit('done', { text: "I couldn't reach my reasoning engine. Local commands still work.", ok: false });
      emit('state', { state: 'error' });
    } finally { if (this.active.get(sessionId) === ctrl) this.active.delete(sessionId); }
  }

  // ---- proactive -----------------------------------------------------------
  greeting(now = new Date()) {
    const h = now.getHours();
    const part = h < 5 ? 'evening' : h < 12 ? 'morning' : h < 18 ? 'afternoon' : 'evening';
    return `Good ${part}. I'm here. What can I do for you?`;
  }
  briefing(now = new Date()) {
    const today = this.automations.reminders().filter((r) => !r.done && new Date(r.at).toDateString() === now.toDateString());
    const overdue = this.automations.reminders().filter((r) => !r.done && new Date(r.at) < now);
    const online = this.devices.list().filter((d) => d.online).length;
    const bits = [this.greeting(now).split('.')[0] + '.'];
    bits.push(today.length ? `You have ${today.length} reminder${today.length > 1 ? 's' : ''} today${today[0] ? `, starting with ${today[0].text}` : ''}.` : 'Nothing is scheduled today.');
    if (overdue.length) bits.push(`${overdue.length} reminder${overdue.length > 1 ? 's are' : ' is'} overdue.`);
    bits.push(`${online} device${online === 1 ? ' is' : 's are'} online.`);
    return bits.join(' ');
  }
}

const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const redact = (p = {}) => ({ ...p, ...(p.body ? { body: '[redacted]' } : {}) });
function describeStatus(name, s) {
  const parts = [`${name}`];
  if (s.battery != null) parts.push(`battery at ${s.battery} percent${s.charging ? ', charging' : ''}`);
  if (s.cpu != null) parts.push(`CPU ${s.cpu} percent`);
  if (s.memoryUsed != null) parts.push(`memory ${s.memoryUsed} percent used`);
  if (s.uptimeHours != null) parts.push(`up ${s.uptimeHours} hours`);
  if (s.temperature != null) parts.push(`${s.temperature} degrees${s.temperature >= 80 ? ', too hot' : s.temperature >= 70 ? ', running warm' : ''}`);
  if (s.overheating || s.throttled) parts.push('slowing itself down to cool off; it needs better cooling');
  if (s.underVoltage) parts.push('its power supply is too weak');
  return parts.length > 1 ? `${parts[0]}: ${parts.slice(1).join(', ')}.` : `${name} is online.`;
}

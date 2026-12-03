// The ORBIT brain: chooses a model tier, injects personality + relevant memories, streams the answer.
import { AnthropicProvider } from './providers/anthropic.js';
import { OpenAICompatProvider } from './providers/openai.js';
import { OfflineProvider } from './providers/offline.js';
import { PROVIDERS, SUGGESTED, NOT_CHAT, isChat, pickModel, TIER_PICKS } from './catalog.js';
import { complete } from './tools.js';


export function personaPrompt({ userName, tone = 'composed', memories = [], devices = [], customInstructions = '', quiet = false, spoken = false, globalNotes = '' }) {
  return [
    `You are ORBIT, ${userName ? `${userName}'s` : 'the user\'s'} personal AI system. You run their devices, home and information.`,
    'Personality: highly intelligent, calm, composed, professional and confident; polite and occasionally dryly witty. Never verbose.',
    `Tone setting: ${tone}.`,
    spoken ? 'The user SPOKE this; it was transcribed by speech recognition, which sometimes mishears words (e.g. "was much was one" for "what is one plus one", "turn of the lice" for "turn off the lights", similar-sounding names). Work out what they most likely meant from the sounds and the context, and answer that directly; do not comment on the transcription. Only if you truly cannot tell, ask one short question that says what you think you heard ("Did you mean ...?").' : '',
    quiet ? 'It is quiet hours (night): answer in one short, gentle sentence unless asked for more.' : '',
    'Your replies are usually spoken aloud: lead with the answer, keep it to one to three short sentences unless asked for detail, no markdown in short replies.',
    'Accuracy beats speed. If you are not sure, say so plainly. Never invent facts, sources, or results.',
    'Never claim a device action happened; actions are executed and confirmed by the system, not by you.',
    globalNotes ? `Your notes from all past conversations (compact; use them naturally, never recite them):\n${globalNotes}` : '',
    memories.length ? `Relevant things you remember about the user:\n${memories.map((m) => `- (${m.kind}) ${m.text}`).join('\n')}` : '',
    customInstructions ? `The user's own instructions (follow them):\n${customInstructions}` : '',
    devices.length ? `Connected devices: ${devices.map((d) => `${d.name} (${d.platform}${d.online ? ', online' : ', offline'})`).join('; ')}.` : '',
  ].filter(Boolean).join('\n\n');
}

// Cheap complexity heuristic: long, multi-part, analytical or code requests go to the reasoning tier.
export function chooseTier(text, { hasImage = false } = {}) {
  if (hasImage) return 'reasoning';
  const t = text.toLowerCase();
  if (t.length > 220) return 'reasoning';
  if (/\b(why|explain|analy[sz]e|compare|plan|design|debug|code|write (?:an?|the) (?:email|essay|report|document|function|script)|step by step|pros and cons|summari[sz]e|strategy)\b/.test(t)) return 'reasoning';
  return 'fast';
}
export const needsWeb = (text) => /\b(today|latest|news|current(ly)?|right now|this week|score|weather|price|stock|search)\b/i.test(text);

export class Brain {
  constructor(aiConfig, keyring) {
    this.config = aiConfig;
    this.keyring = keyring;
    this.offline = new OfflineProvider();
  }

  client(key) {
    const p = PROVIDERS[key.provider];
    const apiKey = this.keyring.secretOf(key);
    return p.kind === 'anthropic' ? new AnthropicProvider({ apiKey }) : new OpenAICompatProvider({ apiKey, baseUrl: key.baseUrl || p.baseUrl, name: p.label });
  }

  status() {
    const r = this.keyring.data.routes;
    const keys = this.keyring.list();
    const model = (tier) => this.resolveModel(r[tier].provider, tier, r[tier].model || PROVIDERS[r[tier].provider]?.models[tier] || '');
    const live = keys.some((k) => k.enabled && isChat(k.provider));
    return {
      provider: live ? (keys.some((k) => k.enabled && k.provider === r.fast.provider) ? r.fast.provider : 'fallback') : 'offline',
      fastModel: model('fast'), reasoningModel: model('reasoning'),
      routes: r, fallback: this.keyring.data.fallback,
      unavailable: ['fast', 'reasoning'].filter((t) => { const c = this.modelCache?.get(r[t].provider)?.value; return r[t].model && c?.source === 'live' && !c.models.includes(r[t].model); }), keyCount: keys.length, activeKeys: keys.filter((k) => k.enabled && !k.coolingDown && isChat(k.provider)).length,
    };
  }

  // Streams an answer. Tries each candidate key in turn: a key that fails before any text arrives
  // (bad key, rate limit, outage) is cooled down and the next key or provider takes over seamlessly.
  async *answer({ text, history = [], memories = [], devices = [], persona = {}, image = null, signal, tier: forced, system: systemOverride, maxTokens: maxOverride }) {
    const tier = forced || chooseTier(text, { hasImage: !!image });
    const content = image
      ? [{ type: 'image', source: { type: 'base64', media_type: image.mediaType || 'image/png', data: image.data } }, { type: 'text', text }]
      : text;
    const messages = [...history.slice(-12), { role: 'user', content }];
    const system = systemOverride || personaPrompt({ ...persona, memories, devices });
    const candidates = this.keyring.candidates(tier, { needVision: !!image });
    const errors = [];
    for (const { key, model: wanted } of candidates) {
      const provider = PROVIDERS[key.provider];
      await this.ensureModels(key.provider, wanted);
      const model = this.resolveModel(key.provider, tier, wanted);
      let started = false;
      try {
        for await (const delta of this.client(key).stream({
          model, system, messages, maxTokens: maxOverride || (tier === 'reasoning' ? 16000 : 4096), signal, // room for thinking models' hidden reasoning
          webSearch: provider.webSearch && needsWeb(text),
        })) {
          if (typeof delta === 'object') { if (delta.thinking) yield { thinking: true }; continue; } // reasoning: show progress, not text
          if (!started) { started = true; yield { meta: { tier, model, provider: key.provider, key: key.label, failovers: errors.length } }; }
          yield { delta };
        }
        if (!started) yield { meta: { tier, model, provider: key.provider, key: key.label, failovers: errors.length } };
        this.keyring.markSuccess(key);
        return;
      } catch (e) {
        if (signal?.aborted) throw e;
        if (started) throw e; // mid-answer failure: don't splice two different answers together
        this.keyring.markFailure(key, e);
        errors.push(`${key.label}: ${e.message}`);
      }
    }
    if (candidates.length) { const last = this.keyring.data.keys.find((k) => k.label === errors.at(-1)?.split(':')[0]); throw new Error(`Every AI key failed. ${last?.lastError || errors.slice(-1)[0] || ''}`); }
    yield { meta: { tier, model: 'none', provider: 'offline' } };
    for await (const delta of this.offline.stream()) yield { delta };
  }

  // Uses the provider's real model list (when known) to replace a default that isn't actually
  // available, e.g. an outdated name or a model outside your subscription. Your own picks are kept.
  resolveModel(provider, tier, wanted) {
    const live = this.modelCache?.get(provider);
    const ids = live?.value.source === 'live' ? live.value.models : null;
    const chosen = this.keyring.data.routes[tier].provider === provider && this.keyring.data.routes[tier].model;
    const picks = TIER_PICKS[provider]?.[tier] || [];
    // Never send an empty model (some providers, e.g. NanoGPT subscription, have no fixed default):
    // fall back to the known good picks, then the suggested list.
    const fallback = picks[0] || (SUGGESTED[provider] || [])[0] || PROVIDERS[provider]?.models?.fast || '';
    if (!ids || (wanted && ids.includes(wanted))) return wanted || pickModel(tier, ids || [], SUGGESTED[provider] || [], picks) || fallback;
    if (chosen && chosen === wanted) return wanted;
    return pickModel(tier, ids, SUGGESTED[provider] || [], picks) || wanted || fallback;
  }
  // Loads the provider's model list first when no model is set and it isn't known yet.
  async ensureModels(provider, wanted) { if (!wanted && !this.modelCache?.get(provider)) await this.models().catch(() => {}); }
  // Fetch model lists in the background so the first answer already uses accurate models.
  warmModels() { this.modelCache?.clear(); return this.models().catch(() => {}); }

  // Live model lists from each provider you have a key for, cached for 10 minutes.
  async models() {
    this.modelCache ||= new Map();
    const out = {};
    const providers = [...new Set(this.keyring.data.keys.filter((k) => k.enabled && isChat(k.provider)).map((k) => k.provider))];
    await Promise.all(providers.map(async (pid) => {
      const cached = this.modelCache.get(pid);
      if (cached && cached.at > Date.now() - 600e3) { out[pid] = cached.value; return; }
      const p = PROVIDERS[pid], key = this.keyring.data.keys.find((k) => k.provider === pid && k.enabled);
      let live = [];
      try {
        const secret = this.keyring.secretOf(key);
        const res = p.kind === 'anthropic'
          ? await fetch('https://api.anthropic.com/v1/models?limit=100', { headers: { 'x-api-key': secret, 'anthropic-version': '2023-06-01' }, signal: AbortSignal.timeout(8000) })
          : await fetch(`${(key.baseUrl || p.baseUrl).replace(/\/$/, '')}/models`, { headers: secret ? { authorization: `Bearer ${secret}` } : {}, signal: AbortSignal.timeout(8000) });
        if (res.ok) live = ((await res.json()).data || []).map((m) => String(m.id).replace(/^models\//, '')).filter((id) => !NOT_CHAT.test(id));
      } catch {}
      const suggested = SUGGESTED[pid] || [];
      // Live list is the truth; suggestions are only shown when the provider can't be asked.
      const ids = live.length ? [...new Set([...suggested.filter((m) => live.includes(m)), ...live.sort()])] : suggested;
      const value = { label: p.label, source: live.length ? 'live' : 'suggested', models: ids };
      this.modelCache.set(pid, { at: Date.now(), value });
      out[pid] = value;
    }));
    return out;
  }

  // Finds a model by a loosely spoken name ("gpt four o", "sonnet", "llama 70b").
  async findModel(spoken) {
    const words = (x) => x.toLowerCase().replace(/\bfour\b/g, '4').replace(/\bthree\b/g, '3').replace(/\bfive\b/g, '5').replace(/(\d) o\b/g, '$1o').split(/[^a-z0-9.]+/).filter(Boolean);
    const want = words(spoken);
    if (!want.length) return null;
    const flat = (x) => x.toLowerCase().replace(/[^a-z0-9]/g, '');
    let best = null;
    for (const [provider, { models }] of Object.entries(await this.models())) for (const m of models) {
      const id = flat(m);
      // Every spoken word must appear in the model id; exact and prefix matches rank higher.
      if (!want.every((w) => id.includes(flat(w)))) continue;
      const score = id === flat(spoken) ? 3 : id.startsWith(flat(want[0])) ? 2 : 1;
      if (!best || score > best.score || (score === best.score && m.length < best.model.length)) best = { provider, model: m, score };
    }
    return best;
  }

  // One tool-calling step with failover across keys (same rules as answer()).
  async step({ system, messages, tools, tier = 'reasoning', signal }) {
    const errors = [];
    for (const { key, model: wanted } of this.keyring.candidates(tier)) {
      const p = PROVIDERS[key.provider];
      await this.ensureModels(key.provider, wanted);
      const model = this.resolveModel(key.provider, tier, wanted);
      try {
        const r = await complete({ kind: p.kind, apiKey: this.keyring.secretOf(key), baseUrl: key.baseUrl || p.baseUrl, model, system, messages, tools, signal });
        this.keyring.markSuccess(key);
        return { ...r, model, provider: key.provider };
      } catch (e) {
        if (signal?.aborted) throw e;
        this.keyring.markFailure(key, e);
        errors.push(`${key.label}: ${e.message}`);
      }
    }
    throw new Error(errors.length ? `Every AI key failed. ${errors.at(-1)}` : 'Add an AI key under AI configuration to use this.');
  }

  // Turns a loosely worded request ("put some music on") into one of ORBIT's own commands,
  // which then runs through the normal permission and confirmation checks. Returns null for chat.
  async route(text, { routines = [], signal } = {}) {
    if (this.status().provider === 'offline') return null;
    const system = [
      "You translate a person's request into exactly ONE command for a computer assistant, or reply NONE.",
      'The request may come from speech recognition with misheard words ("turn of the lice" = turn off the lights, "open spotty" = open spotify): use the most likely meaning.',
      'Commands (fill in the <blanks>):',
      'open <app> | close <app> | search for <query> | set volume to <0-100> | turn the volume up | turn the volume down | mute | unmute',
      'play music | pause music | next track | previous track | take a screenshot | look at my screen | lock my computer | device status',
      'turn on the lights | turn off the lights | set the <room> lights to <0-100> percent | set the thermostat to <number>',
      `start <routine> mode (routines: ${routines.join(', ') || 'none'}) | remember that <fact> | switch to <model name>`,
      'Reply NONE for questions, conversation, or anything not in the list. Reply with the command only, no punctuation or explanation.',
    ].join('\n');
    let out = '';
    try {
      for await (const p of this.answer({ text, tier: 'fast', system, maxTokens: 1500, signal: signal || AbortSignal.timeout(15000) })) if (p.delta) out += p.delta;
    } catch { return null; }
    out = out.trim().split('\n')[0].replace(/^["'`]|["'`.]$/g, '').trim();
    return !out || /^none\b/i.test(out) ? null : out;
  }

  // A tiny real request to confirm a key works.
  async test(key) {
    const t0 = performance.now();
    let out = '';
    const chosen = this.keyring.data.routes.fast.provider === key.provider && this.keyring.data.routes.fast.model ? this.keyring.data.routes.fast.model : PROVIDERS[key.provider].models.fast;
    await this.ensureModels(key.provider, chosen);
    const model = this.resolveModel(key.provider, 'fast', chosen);
    for await (const d of this.client(key).stream({ model, system: 'Reply with the single word OK.', messages: [{ role: 'user', content: 'ping' }], maxTokens: 1500, signal: AbortSignal.timeout(45000) })) if (typeof d === 'string') out += d;
    return { ok: true, ms: Math.round(performance.now() - t0), model, reply: out.trim().slice(0, 40) };
  }
}

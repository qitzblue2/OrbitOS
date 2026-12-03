// The ORBIT agent: the AI works through a task with tools on the user's computer
// (terminal, files, apps, browser), one step at a time, until it is done.
// Commands and file edits ask the user first unless they've allowed them for the session or turned on Full control.
import crypto from 'node:crypto';
import { CAPABILITIES } from './devices.js';

export const TOOLS = [
  { name: 'run_command', capability: 'shell.run', approve: true,
    description: 'Run a terminal command on the user\'s computer (PowerShell on Windows, the login shell on macOS/Linux) and get its output and exit code. Use for installing packages, running scripts, git, building projects, starting dev servers (start long-running servers in the background).',
    parameters: { type: 'object', properties: { command: { type: 'string' }, cwd: { type: 'string', description: 'Folder to run in. Relative paths are inside the ORBIT Workspace.' } }, required: ['command'] } },
  { name: 'write_file', capability: 'files.write', approve: true,
    description: 'Create or overwrite a text file with the full content. Relative paths are inside the ORBIT Workspace; folders are created automatically.',
    parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } },
  { name: 'read_file', capability: 'files.read',
    description: 'Read a text file (or list a folder).', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
  { name: 'list_directory', capability: 'files.read', device: 'files.listdir',
    description: 'List the files in a folder. Defaults to the ORBIT Workspace.', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
  { name: 'open', capability: 'app.open',
    description: 'Open something on the user\'s screen: an app by name (e.g. "Spotify"), a website URL (https://… or http://localhost:…), or a file/folder path (e.g. a generated index.html).',
    parameters: { type: 'object', properties: { target: { type: 'string' } }, required: ['target'] } },
  { name: 'set_volume', capability: 'volume.set', description: 'Set the system volume (0-100).', parameters: { type: 'object', properties: { level: { type: 'number' } }, required: ['level'] } },
  { name: 'media', capability: 'media.control', description: 'Control media playback.', parameters: { type: 'object', properties: { action: { type: 'string', enum: ['play', 'pause', 'next', 'previous'] } }, required: ['action'] } },
  { name: 'device_status', capability: 'system.status', description: 'Read CPU, memory, battery and uptime.', parameters: { type: 'object', properties: {} } },
  { name: 'show_on_display', local: true,
    description: 'Put something on the user\'s screen or projector: text, a list, a short table or code (markdown). Use when the user asks to show, display or project something, or when an answer is easier to read than to hear.',
    parameters: { type: 'object', properties: { content: { type: 'string', description: 'Markdown to display' }, seconds: { type: 'number', description: 'How long to show it (default 60)' } }, required: ['content'] } },
  { name: 'remember', description: 'Save a lasting fact about the user to ORBIT\'s memory.', parameters: { type: 'object', properties: { fact: { type: 'string' } }, required: ['fact'] } },
];

// Home Assistant tools: the AI does useful things in the home through Home Assistant.
// Available whenever ORBIT is connected to Home Assistant (always, when ORBIT runs as a Home Assistant App).
export const HA_TOOLS = [
  { name: 'ha_find', ha: true,
    description: 'Find Home Assistant entities (lights, switches, sensors, media players, climate, covers, locks, scenes, scripts, automations…). Filter by words in the name/id and/or a domain. Returns entity_id, name, state and area.',
    parameters: { type: 'object', properties: { query: { type: 'string', description: 'words to match, e.g. "kitchen light"' }, domain: { type: 'string', description: 'e.g. light, media_player, sensor' } } } },
  { name: 'ha_state', ha: true, description: 'Get the full current state and attributes of one entity.',
    parameters: { type: 'object', properties: { entity_id: { type: 'string' } }, required: ['entity_id'] } },
  { name: 'ha_services', ha: true, description: 'List the services (actions) Home Assistant offers, optionally for one domain, with their fields.',
    parameters: { type: 'object', properties: { domain: { type: 'string' } } } },
  { name: 'ha_call', ha: true,
    description: 'Call a Home Assistant service (do something): e.g. light.turn_on {entity_id, brightness_pct, color_name}, media_player.volume_set, climate.set_temperature, cover.open_cover, scene.turn_on, script.turn_on, notify.*, tts.speak. Use ha_find first to get entity ids.',
    parameters: { type: 'object', properties: { domain: { type: 'string' }, service: { type: 'string' }, data: { type: 'object', description: 'service data, including entity_id' } }, required: ['domain', 'service'] } },
  { name: 'ha_play_music', ha: true,
    description: 'Play music through Music Assistant (Spotify, radio, local files…) on a Home Assistant media player. query: artist, song, album, playlist or radio station. player: a media_player entity_id or a room name.',
    parameters: { type: 'object', properties: { query: { type: 'string' }, player: { type: 'string' }, media_type: { type: 'string', enum: ['track', 'album', 'artist', 'playlist', 'radio'] }, enqueue: { type: 'string', enum: ['play', 'replace', 'next', 'add'] } }, required: ['query'] } },
  { name: 'ha_history', ha: true, description: 'Recent history of an entity (e.g. temperature over the last day, when a door opened).',
    parameters: { type: 'object', properties: { entity_id: { type: 'string' }, hours: { type: 'number' } }, required: ['entity_id'] } },
  { name: 'ha_template', ha: true, description: 'Evaluate a Home Assistant Jinja template to answer questions across many entities, e.g. "{{ states.light | selectattr(\'state\',\'eq\',\'on\') | map(attribute=\'name\') | list }}".',
    parameters: { type: 'object', properties: { template: { type: 'string' } }, required: ['template'] } },
  { name: 'ha_create_automation', ha: true, approve: true,
    description: 'Create a Home Assistant automation (asks the user first). Give alias, description, and triggers/conditions/actions in Home Assistant automation format (lists of objects).',
    parameters: { type: 'object', properties: { alias: { type: 'string' }, description: { type: 'string' }, triggers: { type: 'array', items: { type: 'object' } }, conditions: { type: 'array', items: { type: 'object' } }, actions: { type: 'array', items: { type: 'object' } }, mode: { type: 'string' } }, required: ['alias', 'triggers', 'actions'] } },
];
// Services that need the user's OK before the AI uses them.
const RISKY_SERVICE = /^(lock\.(unlock|open)|alarm_control_panel\.alarm_disarm|homeassistant\.(restart|stop)|hassio\.|recorder\.purge|automation\.(turn_off)|cover\.open_cover.*garage)/;

const summary = (name, a) => ({
  ha_find: `Look up ${a.query || a.domain || 'devices'}`, ha_state: `Check ${a.entity_id}`, ha_services: `List actions${a.domain ? ` for ${a.domain}` : ''}`,
  ha_call: `${a.domain}.${a.service}${a.data?.entity_id ? ` → ${[].concat(a.data.entity_id).join(', ')}` : ''}`,
  ha_play_music: `Play ${a.query}${a.player ? ` on ${a.player}` : ''}`, ha_history: `History of ${a.entity_id}`, ha_template: 'Ask Home Assistant', ha_create_automation: `Create automation "${a.alias}"`,
  run_command: `Run: ${a.command}${a.cwd ? `  (in ${a.cwd})` : ''}`,
  write_file: `Write ${a.path} (${String(a.content || '').split('\n').length} lines)`,
  read_file: `Read ${a.path}`, list_directory: `List ${a.path || 'ORBIT Workspace'}`, open: `Open ${a.target}`,
  show_on_display: 'Show on the display', set_volume: `Volume ${a.level}%`, media: `Media: ${a.action}`, device_status: 'Read device status', remember: `Remember: ${a.fact}`,
}[name] || name);

export class Agent {
  constructor({ engine, brain, memory, devices, audit, settings }) {
    Object.assign(this, { engine, brain, memory, devices, audit, settings });
    this.sessions = new Map();   // sessionId -> neutral message history
    this.approvals = new Map();  // approval id -> resolver
    this.allowed = new Map();    // sessionId -> Set of tool names allowed for the session
  }

  reset(sessionId) { this.sessions.delete(sessionId); this.allowed.delete(sessionId); }
  resolveApproval(id, { ok, session }, sessionId) {
    const r = this.approvals.get(id); if (!r) return;
    this.approvals.delete(id);
    if (ok && session) { if (!this.allowed.has(sessionId)) this.allowed.set(sessionId, new Set()); this.allowed.get(sessionId).add(r.tool); }
    r.resolve(!!ok);
  }

  system({ mode, platform }) {
    const s = this.settings.data;
    return [
      `You are ORBIT, ${s.userName ? `${s.userName}'s` : "the user's"} personal AI with direct access to their computer through tools. Calm, capable, concise.`,
      mode === 'code' ? 'This is a coding session. Act like a senior engineer: plan briefly, then build. Write complete, working files (never placeholders), run and test what you build, read errors and fix them. When finished, summarise what you made, where it is, and how to run it, with short code excerpts only where useful.' : '',
      this.ha ? 'You are connected to Home Assistant, which runs the home: lights, climate, speakers, music (Music Assistant), sensors, cameras, scenes, scripts and automations. To do something in the home, use the ha_ tools: find the right entities with ha_find, then act with ha_call (or ha_play_music for music), and confirm from the result. You can also answer questions about the home (ha_state, ha_history, ha_template) and create automations. Do it, then reply in one or two short spoken-style sentences.' : '',
      platform ? `Computer: ${platform}. New projects go in the ORBIT Workspace folder (relative paths land there) unless the user names another place.` : 'No computer is connected for files and commands; use Home Assistant tools for the home.',
      'Do the work with tools instead of telling the user to do it. Prefer several small verified steps. After creating a web page, open it for the user.',
      s.fullControl ? 'The user has given you full control of this computer: you may use any folder.' : 'You may use the ORBIT Workspace, Documents and Desktop folders.',
      'Tool results are real; never claim something worked unless a tool result shows it did. If a tool is refused or not permitted, tell the user plainly what to enable.',
      s.customInstructions ? `The user's own instructions (follow them):\n${s.customInstructions}` : '',
    ].filter(Boolean).join('\n\n');
  }

  get ha() { const h = this.engine.home; return h && h.name === 'Home Assistant' && typeof h.callService === 'function' ? h : null; }
  tools() { return this.ha ? [...HA_TOOLS, ...TOOLS] : TOOLS; }

  async haExec(tool, a, { sessionId, emit }) {
    const ha = this.ha;
    const ask = async (what, detail) => {
      if (this.settings.data.fullControl || this.allowed.get(sessionId)?.has(tool.name)) return true;
      const id = crypto.randomUUID();
      return new Promise((resolve) => {
        const timer = setTimeout(() => { if (this.approvals.delete(id)) resolve(false); }, 10 * 60 * 1000);
        this.approvals.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, tool: tool.name });
        emit('approve', { id, tool: tool.name, summary: what, detail });
      });
    };
    const brief = (s) => ({ entity_id: s.entity_id, name: s.attributes?.friendly_name, state: s.state, ...(s.attributes?.unit_of_measurement ? { unit: s.attributes.unit_of_measurement } : {}) });
    switch (tool.name) {
      case 'ha_find': {
        const words = String(a.query || '').toLowerCase().split(/\s+/).filter(Boolean);
        const hit = (await ha.states()).filter((s) => (!a.domain || s.entity_id.startsWith(`${a.domain}.`)) && words.every((w) => `${s.entity_id} ${s.attributes?.friendly_name || ''}`.toLowerCase().includes(w)));
        return hit.length ? JSON.stringify(hit.slice(0, 80).map(brief)) + (hit.length > 80 ? `\n…and ${hit.length - 80} more; narrow the search.` : '') : 'No matching entities.';
      }
      case 'ha_state': return JSON.stringify(await ha.state(a.entity_id));
      case 'ha_services': {
        const all = await ha.services();
        const list = a.domain ? all.filter((d) => d.domain === a.domain) : all;
        return JSON.stringify(a.domain ? list : list.map((d) => ({ domain: d.domain, services: Object.keys(d.services) })) ).slice(0, 12000);
      }
      case 'ha_call': {
        const svc = `${a.domain}.${a.service}`;
        if (RISKY_SERVICE.test(svc) && !(await ask(`Home Assistant: ${svc}`, JSON.stringify(a.data || {})))) return 'The user declined this action.';
        const r = await ha.callService(a.domain, a.service, a.data || {});
        this.audit.write({ kind: 'home', action: svc, params: a.data, ok: true, via: 'agent' });
        const changed = Array.isArray(r) ? r.map(brief) : [];
        return `Done: ${svc}.${changed.length ? ` Now: ${JSON.stringify(changed.slice(0, 20))}` : ''}`;
      }
      case 'ha_play_music': {
        const players = (await ha.states()).filter((s) => s.entity_id.startsWith('media_player.'));
        const want = String(a.player || '').toLowerCase();
        const p = players.find((s) => s.entity_id === a.player) || (want && players.find((s) => `${s.entity_id} ${s.attributes?.friendly_name || ''}`.toLowerCase().includes(want)))
          || players.find((s) => s.state === 'playing') || players.find((s) => s.attributes?.mass_player_type || /music_assistant|mass/.test(s.attributes?.app_id || '')) || players[0];
        if (!p) return 'Failed: Home Assistant has no media players. Add speakers in Music Assistant first.';
        const data = { entity_id: p.entity_id, media_id: a.query, ...(a.media_type ? { media_type: a.media_type } : {}), ...(a.enqueue ? { enqueue: a.enqueue } : {}) };
        try { await ha.callService('music_assistant', 'play_media', data); }
        catch { await ha.callService('media_player', 'play_media', { entity_id: p.entity_id, media_content_id: a.query, media_content_type: a.media_type || 'music' }); }
        return `Playing "${a.query}" on ${p.attributes?.friendly_name || p.entity_id}.`;
      }
      case 'ha_history': {
        const h = await ha.history(a.entity_id, Math.min(168, Number(a.hours) || 24));
        const rows = (h?.[0] || []).map((x) => `${x.last_changed}: ${x.state}`);
        return rows.length ? rows.slice(-200).join('\n') : 'No history.';
      }
      case 'ha_template': return String(await ha.template(a.template)).slice(0, 12000);
      case 'ha_create_automation': {
        const cfg = { alias: a.alias, description: a.description || 'Made by ORBIT', triggers: a.triggers, conditions: a.conditions || [], actions: a.actions, mode: a.mode || 'single' };
        if (!(await ask(`Create automation "${a.alias}"`, JSON.stringify(cfg, null, 2)))) return 'The user declined this action.';
        const id = await ha.createAutomation(cfg);
        this.audit.write({ kind: 'home', action: 'automation created', alias: a.alias, id });
        return `Automation "${a.alias}" created (id ${id}).`;
      }
    }
    return `Unknown tool ${tool.name}.`;
  }

  async exec(tool, args, { device, sessionId, emit }) {
    if (tool.ha) { if (!this.ha) return 'Failed: ORBIT is not connected to Home Assistant.'; return this.haExec(tool, args, { sessionId, emit }); }
    if (tool.name === 'show_on_display') { this.broadcast?.('project', { content: String(args.content || '').slice(0, 20000), seconds: Math.min(600, Number(args.seconds) || 60) }); return 'Shown on the display.'; }
    if (tool.name === 'remember') { this.memory.add({ text: String(args.fact || ''), kind: 'fact', source: 'agent', allowSensitive: false }); emit('memory', {}); return 'Saved to memory.'; }
    if (!device) return 'No computer is connected to ORBIT, so this could not be done.';
    if (!device.permissions.includes(tool.capability)) return `Not permitted: "${CAPABILITIES[tool.capability].label}" is switched off for ${device.name}. The user can enable it in Security.`;
    const needsOk = tool.approve && !this.settings.data.fullControl && !this.allowed.get(sessionId)?.has(tool.name);
    if (needsOk) {
      const id = crypto.randomUUID();
      const ok = await new Promise((resolve) => {
        // Unanswered requests are declined after 10 minutes; the timer is cleared as soon as you answer.
        const timer = setTimeout(() => { if (this.approvals.delete(id)) resolve(false); }, 10 * 60 * 1000);
        this.approvals.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, tool: tool.name });
        emit('approve', { id, tool: tool.name, summary: summary(tool.name, args), detail: tool.name === 'write_file' ? String(args.content || '').slice(0, 4000) : args.command || '' });
      });
      if (!ok) return 'The user declined this action. Ask what they would like instead, or continue without it.';
    }
    // Map the tool to the device capability and parameters.
    let cap = tool.device || tool.capability, params = { ...args, anyPath: !!this.settings.data.fullControl };
    if (tool.name === 'open') {
      const t = String(args.target || '');
      if (/^https?:\/\//i.test(t)) { cap = 'browser.open'; params = { url: t }; }
      else if (/[\\/]|\.\w{1,5}$/.test(t)) { cap = 'files.open'; params = { path: t, anyPath: params.anyPath }; }
      else { cap = 'app.open'; params = { app: t }; }
    }
    const r = await this.engine.sendToDevice(device, cap, params, 10 * 60 * 1000);
    this.audit.write({ kind: 'agent', device: device.name, tool: tool.name, summary: summary(tool.name, args), ok: r.ok });
    if (!r.ok) return `Failed: ${r.message}`;
    const d = r.data || {};
    if (tool.name === 'run_command') return `Exit code ${d.exitCode}.\n${d.output || '(no output)'}`;
    if (tool.name === 'read_file') return d.content ?? (d.items ? d.items.join('\n') : r.message);
    if (tool.name === 'list_directory') return `${d.path}\n${(d.items || []).join('\n') || '(empty)'}`;
    if (tool.name === 'device_status') return JSON.stringify(d);
    return r.message || 'Done.';
  }

  async run({ text, sessionId, emit, mode = 'chat', signal, tier = 'reasoning' }) {
    const device = this.devices.resolve(null);
    const dev = device && this.devices.get(device.id);
    const history = this.sessions.get(sessionId) || [];
    history.push({ role: 'user', content: text });
    // Long-term memory: facts ORBIT saved about the user that relate to this request (and always the most recent few).
    let mem = [];
    try { mem = [...new Map([...this.memory.recall(text, 8), ...(this.memory.list?.() || []).slice(0, 6)].map((m) => [m.id, m])).values()]; } catch {}
    const sys = [this.system({ mode, platform: dev?.platform }), mem.length ? `What you remember about the user (use it naturally):\n${mem.map((m) => `- ${m.text}`).join('\n')}` : '',
      this.engine.globalMemory?.text() ? `Your notes from all past conversations (compact; use them naturally, never recite them):\n${this.engine.globalMemory.text()}` : ''].filter(Boolean).join('\n\n');
    let final = '';
    for (let step = 0; step < 30; step++) {
      if (signal?.aborted) break;
      emit('state', { state: 'processing' });
      const toolset = this.tools();
      const r = await this.brain.step({ system: sys, messages: history.slice(-60), tools: toolset.map(({ name, description, parameters }) => ({ name, description, parameters })), tier, signal });
      history.push({ role: 'assistant', content: r.text, toolCalls: r.toolCalls });
      if (r.text && r.toolCalls.length) emit('agent-note', { text: r.text });
      if (!r.toolCalls.length) { final = r.text || 'Done.'; break; }
      emit('state', { state: 'executing' });
      for (const call of r.toolCalls) {
        const tool = toolset.find((t) => t.name === call.name);
        const callId = crypto.randomUUID();
        emit('tool', { callId, name: call.name, summary: tool ? summary(call.name, call.args) : call.name, status: 'running' });
        let out;
        try { out = tool ? await this.exec(tool, call.args || {}, { device: dev, sessionId, emit }) : `Unknown tool ${call.name}.`; }
        catch (e) { out = `Failed: ${e.message}`; }
        const failed = /^(Failed|Not permitted|No computer|The user declined)/.test(out);
        emit('tool', { callId, name: call.name, status: failed ? 'failed' : 'ok', output: out.slice(0, 4000) });
        history.push({ role: 'tool', id: call.id, name: call.name, content: out.length > 12000 ? `${out.slice(0, 12000)}\n…(truncated)` : out });
      }
      if (step === 29) final = 'I stopped after 30 steps. Say "continue" to keep going.';
    }
    this.sessions.set(sessionId, history.slice(-80));
    return final;
  }
}

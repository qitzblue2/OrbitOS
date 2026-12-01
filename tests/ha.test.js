import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Agent, HA_TOOLS } from '../server/agent.js';

// A pretend Home Assistant.
function fakeHa() {
  const calls = [];
  const states = [
    { entity_id: 'light.kitchen', state: 'off', attributes: { friendly_name: 'Kitchen Light' } },
    { entity_id: 'light.bedroom', state: 'on', attributes: { friendly_name: 'Bedroom Light' } },
    { entity_id: 'media_player.living_room', state: 'idle', attributes: { friendly_name: 'Living Room Speaker', mass_player_type: 'player' } },
    { entity_id: 'lock.front_door', state: 'locked', attributes: { friendly_name: 'Front Door' } },
  ];
  return {
    name: 'Home Assistant', calls,
    states: async () => states,
    state: async (id) => states.find((s) => s.entity_id === id),
    services: async () => [{ domain: 'light', services: { turn_on: {}, turn_off: {} } }],
    callService: async (domain, service, data) => { calls.push(`${domain}.${service} ${JSON.stringify(data)}`); return [{ ...states[0], state: 'on' }]; },
    template: async () => '["Bedroom Light"]',
    history: async () => [[{ last_changed: '2026-11-30T10:00:00Z', state: '20.5' }]],
    createAutomation: async () => 'orbit_x',
  };
}
// A pretend AI that asks for the given tool calls, one step each, then answers.
function scriptedBrain(steps) {
  let i = 0; const seen = [];
  return { seen, step: async ({ tools }) => { seen.push(tools.map((t) => t.name)); const s = steps[i++]; return s ? { text: '', toolCalls: s } : { text: 'Done, the kitchen light is on.', toolCalls: [] }; } };
}
const make = (ha, brain, settings = { data: {} }) => {
  const emitted = [];
  const agent = new Agent({ engine: { home: ha }, brain, memory: { add() {} }, devices: { resolve: () => null, get: () => null }, audit: { write() {} }, settings });
  return { agent, emitted, emit: (type, data) => emitted.push({ type, ...data }) };
};

test('with Home Assistant, the AI gets ha_ tools and uses them to act', async () => {
  const ha = fakeHa();
  const brain = scriptedBrain([
    [{ id: '1', name: 'ha_find', args: { query: 'kitchen', domain: 'light' } }],
    [{ id: '2', name: 'ha_call', args: { domain: 'light', service: 'turn_on', data: { entity_id: 'light.kitchen', brightness_pct: 60 } } }],
  ]);
  const { agent, emit, emitted } = make(ha, brain);
  const reply = await agent.run({ text: 'turn on the kitchen light at 60 percent', sessionId: 's', emit });
  assert.equal(reply, 'Done, the kitchen light is on.');
  assert.ok(brain.seen[0].includes('ha_call') && brain.seen[0].includes('run_command'));
  assert.deepEqual(ha.calls, ['light.turn_on {"entity_id":"light.kitchen","brightness_pct":60}']);
  const found = emitted.find((e) => e.type === 'tool' && e.status === 'ok' && e.name === 'ha_find');
  assert.match(found.output, /light\.kitchen/);
  assert.doesNotMatch(found.output, /bedroom/i, 'only matching entities');
});

test('music goes through Music Assistant on the named speaker', async () => {
  const ha = fakeHa();
  const { agent, emit } = make(ha, scriptedBrain([[{ id: '1', name: 'ha_play_music', args: { query: 'Daft Punk', player: 'living room', media_type: 'artist' } }]]));
  await agent.run({ text: 'play daft punk in the living room', sessionId: 's', emit });
  assert.deepEqual(ha.calls, ['music_assistant.play_media {"entity_id":"media_player.living_room","media_id":"Daft Punk","media_type":"artist"}']);
});

test('unlocking a door asks first; declining does nothing', async () => {
  const ha = fakeHa();
  const { agent, emit, emitted } = make(ha, scriptedBrain([[{ id: '1', name: 'ha_call', args: { domain: 'lock', service: 'unlock', data: { entity_id: 'lock.front_door' } } }]]));
  const run = agent.run({ text: 'unlock the front door', sessionId: 's', emit });
  await new Promise((r) => setTimeout(r, 20));
  const ask = emitted.find((e) => e.type === 'approve');
  assert.match(ask.summary, /lock\.unlock/);
  agent.resolveApproval(ask.id, { ok: false }, 's');
  await run;
  assert.deepEqual(ha.calls, [], 'nothing was unlocked');
});

test('without Home Assistant there are no ha_ tools', async () => {
  const brain = scriptedBrain([]);
  const { agent, emit } = make(null, brain);
  await agent.run({ text: 'hi', sessionId: 's', emit });
  assert.ok(!brain.seen[0].some((n) => n.startsWith('ha_')));
  assert.equal(HA_TOOLS.length, 8);
});

test('the Home Assistant App files are complete', () => {
  for (const f of ['repository.yaml', 'orbit/config.yaml', 'orbit/build.yaml', 'orbit/Dockerfile', 'orbit/run.sh', 'homeassistant/custom_components/orbit/manifest.json', 'homeassistant/custom_components/orbit/conversation.py', 'homeassistant/custom_components/orbit/config_flow.py']) assert.ok(fs.existsSync(f), f);
  const cfg = fs.readFileSync('orbit/config.yaml', 'utf8');
  assert.match(cfg, /ingress: true/); assert.match(cfg, /ingress_port: 7777/); assert.match(cfg, /homeassistant_api: true/);
  assert.equal(JSON.parse(fs.readFileSync('homeassistant/custom_components/orbit/manifest.json', 'utf8')).domain, 'orbit');
  if (process.platform !== 'win32') assert.ok(fs.statSync('orbit/run.sh').mode & 0o111, 'run.sh is executable'); // Windows has no such permission
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GlobalMemory, COMPACT_PROMPT } from '../server/globalmemory.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gmem-'));

test('exchanges are collected, merged into short notes by the AI, and kept across restarts', async () => {
  const dir = tmp(); const seen = [];
  const g = new GlobalMemory(dir, { summarize: async (system, text) => { seen.push({ system, text }); return '- Name: Sam\n- Likes jazz\nchatter that is not a note'; } });
  g.add('my name is Sam', 'Nice to meet you, Sam.');
  g.add('hi', 'Hello!');                                  // trivial: not kept
  g.add('my bank password is hunter2', 'Noted.');         // sensitive: not kept
  g.add('play some jazz', 'Playing jazz in the living room.');
  assert.equal(g.data.inbox.length, 2);
  assert.match(g.text(), /\(recent\) U: my name is Sam/);
  await g.compact();
  assert.equal(seen[0].system, COMPACT_PROMPT);
  assert.match(seen[0].text, /NEW:\nU: my name is Sam/);
  assert.equal(g.data.notes, '- Name: Sam\n- Likes jazz', 'only "- " lines are kept');
  assert.equal(g.data.inbox.length, 0);
  assert.equal(new GlobalMemory(dir).data.notes, '- Name: Sam\n- Likes jazz', 'saved to disk');
});

test('without an AI, notes still stay small', async () => {
  const g = new GlobalMemory(tmp());
  for (let i = 0; i < 30; i++) g.add(`fact number ${i} about the house and the garden and the car`, 'Okay, noted.');
  await g.busy; await g.compact();             // the automatic merge, then the rest
  assert.ok(g.data.notes.length <= 1500);
  assert.match(g.data.notes, /fact number 29/);
  assert.ok(g.data.notes.split('\n').every((l) => l.startsWith('- U: fact number')), 'whole lines only');
});

test('it merges automatically when the inbox gets big', async () => {
  let calls = 0;
  const g = new GlobalMemory(tmp(), { summarize: async () => { calls++; return '- merged'; } });
  for (let i = 0; i < 24; i++) g.add(`remember detail ${i}`, 'Noted.');
  await g.busy;
  assert.equal(calls, 1); assert.equal(g.data.notes, '- merged');
});

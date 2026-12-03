// Global memory: one compact set of notes shared by every conversation (Home Assistant, phones,
// voice, the dashboard). Each exchange lands in a small inbox; when the inbox grows, the fast AI
// merges it into the notes in as few words as possible. The notes go with every question.
import { JsonStore } from './store.js';
import { looksSensitive } from './memory.js';

const NOTES_MAX = 1500;      // characters kept in the notes
const INBOX_CHARS = 2500;    // compact when the inbox is this big…
const INBOX_ITEMS = 24;      // …or has this many exchanges
// Keeps whole lines, newest last, within the limit.
const fit = (text, max) => { const out = []; let len = 0; for (const l of String(text).split('\n').reverse()) { if (len + l.length + 1 > max) break; out.unshift(l); len += l.length + 1; } return out.join('\n'); };
const clip = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };
// Exchanges with nothing worth keeping.
const TRIVIAL = /^(hi|hey|hello|thanks|thank you|ok|okay|yes|no|stop|cancel|what time is it|what('?s| is) the (time|date))\b/i;

export const COMPACT_PROMPT = [
  'You keep the long-term memory of a personal AI assistant as very short notes.',
  'Merge the NEW exchanges into the CURRENT NOTES and output only the updated notes.',
  'Rules: one fact per line starting with "- "; as few words as possible (fragments and common abbreviations are fine);',
  'keep durable things: who the user is, people, places, home/devices, preferences, habits, plans, open tasks, decisions, things they asked to remember;',
  'update or remove notes that changed or are done; drop greetings, chit-chat and one-off answers (sums, time, weather);',
  `never store passwords, keys or card numbers; stay under ${NOTES_MAX - 300} characters.`,
].join(' ');

export class GlobalMemory {
  constructor(dir, { summarize = null } = {}) {
    this.store = new JsonStore(dir, 'global-memory', { notes: '', inbox: [], updatedAt: null, compactedAt: null });
    this.summarize = summarize; // async (system, text) => string, using the fast model
    this.busy = null;
  }
  get data() { return this.store.data; }

  add(user, reply) {
    user = clip(user, 220); reply = clip(reply, 220);
    if (!user || TRIVIAL.test(user) || looksSensitive(`${user} ${reply}`)) return;
    this.data.inbox.push(`U: ${user} | A: ${reply}`);
    this.data.updatedAt = new Date().toISOString();
    this.store.save();
    if (this.data.inbox.join('\n').length > INBOX_CHARS || this.data.inbox.length >= INBOX_ITEMS) this.compact().catch(() => {});
  }

  // Merge the inbox into the notes (one at a time; new exchanges keep arriving meanwhile).
  compact() {
    if (this.busy) return this.busy;
    const taken = this.data.inbox.length;
    if (!taken) return Promise.resolve(this.data.notes);
    const run = async () => {
      const inbox = this.data.inbox.slice(0, taken);
      let notes = null;
      if (this.summarize) {
        try { notes = await this.summarize(COMPACT_PROMPT, `CURRENT NOTES:\n${this.data.notes || '(none)'}\n\nNEW:\n${inbox.join('\n')}`); } catch { notes = null; }
      }
      if (notes) notes = notes.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('- ') && !looksSensitive(l)).join('\n');
      // No AI available: keep the newest raw lines, trimmed to fit.
      if (!notes) notes = [this.data.notes, ...inbox.map((l) => `- ${l}`)].filter(Boolean).join('\n');
      this.data.notes = fit(notes, NOTES_MAX);
      this.data.inbox = this.data.inbox.slice(taken);
      this.data.compactedAt = new Date().toISOString();
      this.store.flush();
      return this.data.notes;
    };
    this.busy = run().finally(() => { this.busy = null; });
    return this.busy;
  }

  // What goes into the AI's instructions: the notes plus the latest few exchanges not yet merged.
  text() {
    const recent = this.data.inbox.slice(-4).map((l) => `- (recent) ${l}`);
    return [this.data.notes, ...recent].filter(Boolean).join('\n').slice(0, NOTES_MAX + 900);
  }
  clear() { Object.assign(this.data, { notes: '', inbox: [], updatedAt: new Date().toISOString() }); this.store.flush(); }
  setNotes(notes) { this.data.notes = fit(notes || '', NOTES_MAX); this.store.flush(); return this.data.notes; }
}

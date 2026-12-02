// Small per-conversation state on disk (bots can't read message history from Chatwoot).
// /data/conversations/<id>.json  { history: [{role, text, at}], mutedUntil, introduced, handedOffAt }

import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

const dir = path.join(config.dataDir, 'conversations');
fs.mkdirSync(dir, { recursive: true });

const MAX_HISTORY = 30;
const file = (id) => path.join(dir, `${Number(id)}.json`);

export function load(id) {
  try {
    return JSON.parse(fs.readFileSync(file(id), 'utf8'));
  } catch {
    return { history: [], mutedUntil: 0, introduced: false, handedOffAt: 0 };
  }
}

export function save(id, state) {
  state.history = state.history.slice(-MAX_HISTORY);
  fs.writeFileSync(file(id), JSON.stringify(state));
}

export function append(id, role, text) {
  const s = load(id);
  const last = s.history[s.history.length - 1];
  // Merge consecutive messages from the same side (but not across a long pause)
  if (last && last.role === role && Date.now() - (last.lastAt || last.at || 0) < 3600 * 1000) {
    last.text += `\n${text}`;
    last.lastAt = Date.now();
  }
  else s.history.push({ role, text, at: Date.now() });
  if (role === 'user') s.lastUserAt = Date.now();
  save(id, s);
  return s;
}

export function update(id, patch) {
  const s = { ...load(id), ...patch };
  save(id, s);
  return s;
}

// Chatwoot opened two conversations for one burst of messages: fold `fromId`'s state into `toId`.
export function mergeInto(fromId, toId) {
  const a = load(fromId);
  const b = load(toId);
  const history = [...a.history, ...b.history].sort((x, y) => (x.at || 0) - (y.at || 0));
  const merged = [];
  for (const h of history) {
    const last = merged[merged.length - 1];
    if (last && last.role === h.role) {
      last.text += `\n${h.text}`;
      last.lastAt = Math.max(last.lastAt || last.at || 0, h.lastAt || h.at || 0);
    } else merged.push({ ...h });
  }
  const newer = (x, y) => ((x?.at || 0) >= (y?.at || 0) ? x : y);
  save(toId, {
    ...a,
    ...b,
    history: merged,
    introduced: Boolean(a.introduced || b.introduced),
    mutedUntil: Math.max(a.mutedUntil || 0, b.mutedUntil || 0),
    lastUserAt: Math.max(a.lastUserAt || 0, b.lastUserAt || 0),
    lastReplyAt: Math.max(a.lastReplyAt || 0, b.lastReplyAt || 0),
    recentImages: newer(a.recentImages, b.recentImages),
  });
  save(fromId, { ...a, mergedInto: Number(toId) });
}

// Remove conversation files untouched for 60 days
export function cleanup() {
  const cutoff = Date.now() - 60 * 24 * 3600 * 1000;
  for (const f of fs.readdirSync(dir)) {
    const p = path.join(dir, f);
    try {
      if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p);
    } catch {}
  }
}

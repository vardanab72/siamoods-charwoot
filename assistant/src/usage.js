// Monthly AI spend estimate (per model), kept on disk, so the stronger model can be capped.
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { log } from './log.js';

// USD per million tokens [input, output]; cache read ≈ 10% of input, cache write ≈ 125%.
const PRICES = { opus: [4, 20], sonnet: [2, 10], haiku: [1, 5] };
const file = path.join(config.dataDir, 'usage.json');
const month = () => new Date().toISOString().slice(0, 7);

function load() {
  try {
    const d = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (d.month === month()) return d;
  } catch {}
  return { month: month(), byModel: {} };
}

function price(model) {
  const key = Object.keys(PRICES).find((k) => String(model).includes(k));
  return PRICES[key || 'opus'];
}

export function add(model, usage) {
  if (!usage) return;
  const [pin, pout] = price(model);
  const cost =
    ((usage.input_tokens || 0) * pin +
      (usage.cache_read_input_tokens || 0) * pin * 0.1 +
      (usage.cache_creation_input_tokens || 0) * pin * 1.25 +
      (usage.output_tokens || 0) * pout) /
    1e6;
  const d = load();
  const m = (d.byModel[model] ||= { usd: 0, calls: 0 });
  m.usd += cost;
  m.calls += 1;
  try {
    fs.writeFileSync(file, JSON.stringify(d));
  } catch (err) {
    log.warn('usage save failed', { err: String(err) });
  }
}

export function spent(model) {
  return load().byModel[model]?.usd || 0;
}

export function summary() {
  return load();
}

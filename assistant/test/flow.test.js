// End-to-end flow with a mocked network: webhook -> Claude (tool use) -> catalog -> Chatwoot.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sma-'));
Object.assign(process.env, {
  CHATWOOT_WEBHOOK_SECRET: 'testsecret',
  ANTHROPIC_API_KEY: 'test-key',
  CHATWOOT_BOT_TOKEN: 'bot-token',
  DATA_DIR: tmp,
  DEBOUNCE_MS: '50',
  PORT: '0',
  IG_CAPTION_URL: 'https://n8n.example/webhook/ig-caption',
});

const calls = [];
let claudeRound = 0;
let convStatus = 'pending';

const product = {
  available: 12, discount: false, discount_price: null, haysell_id: 797630,
  images: [{ image: 'https://siamoods.com/storage/p.webp', ogg_image: 'https://siamoods.com/storage/p.jpg' }],
  price: 10600, slug: 'artsathya-matani-sr181', title: 'Արծաթյա մատանի SR181',
  variations: [{ available: 4, title: '16' }, { available: 0, title: '18' }],
};

globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  const body = opts.body ? (typeof opts.body === 'string' ? JSON.parse(opts.body) : null) : null;
  calls.push({ url: u, method: opts.method || 'GET', body });
  const json = (obj, status = 200) =>
    new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });

  if (u.startsWith('https://n8n.example/webhook/ig-caption')) return json({ caption: 'Արծաթյա վզնոց SN286 ✨ 29.500 ֏', id: new URL(u).searchParams.get('id') });
  if (u.includes('/store-data')) {
    return json({ types: [{ id: 27456, name: 'Մատանիներ' }], stones: [{ id: 27471, name: 'Ցիրկոն' }], collections: [] });
  }
  if (u.includes('/api/products')) return json({ data: [product], meta: { total: 1 } });
  if (u.includes('api.anthropic.com')) {
    claudeRound++;
    if (claudeRound === 1) {
      return json({
        id: 'm1', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', stop_reason: 'tool_use',
        content: [{ type: 'tool_use', id: 't1', name: 'search_products',
          input: { type_ids: [27456], stone_ids: [27471], max_price: 15000, lang: 'hy' } }],
        usage: { input_tokens: 10, output_tokens: 10 },
      });
    }
    if (claudeRound === 2) {
      return json({
        id: 'm2', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', stop_reason: 'tool_use',
        content: [
          { type: 'tool_use', id: 't2', name: 'show_products', input: { urls: ['https://siamoods.com/product/artsathya-matani-sr181'] } },
          { type: 'tool_use', id: 't3', name: 'add_labels', input: { labels: ['gift', 'not-a-label'] } },
        ],
        usage: { input_tokens: 10, output_tokens: 10 },
      });
    }
    return json({
      id: 'm3', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'Ողջույն 😊 Ահա մի գեղեցիկ տարբերակ՝ SR181, 10.600 ֏։' }],
      usage: { input_tokens: 10, output_tokens: 10 },
    });
  }
  if (u.includes('chat.siamoods.com')) {
    if (u.endsWith('/conversations/55') && (opts.method || 'GET') === 'GET') return json({ id: 55, status: convStatus });
    if (u.endsWith('/labels') && (opts.method || 'GET') === 'GET') return json({ payload: [] });
    return json({ id: 1 });
  }
  return json({ error: 'unexpected ' + u }, 500);
};

const { humansOnline } = await import('../src/agent.js');
await import('../src/server.js');
const store = await import('../src/store.js');

const http = await import('node:http');
// find the listening port
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
await wait(50);

async function post(server, payload, unsigned = false) {
  const { port } = server.address();
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload);
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = 'sha256=' + crypto.createHmac('sha256', 'testsecret').update(`${ts}.${body}`).digest('hex');
    const req = http.request({ host: '127.0.0.1', port, path: '/webhook', method: 'POST',
      headers: { 'content-type': 'application/json', 'x-chatwoot-timestamp': ts, 'x-chatwoot-signature': unsigned ? 'sha256=bad' : sig } },
      (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject);
    req.end(body);
  });
}

test('business hours', () => {
  // Monday 2026-10-19 12:00 Yerevan = 08:00 UTC
  assert.equal(humansOnline(new Date('2026-10-19T08:00:00Z')), true);
  // Monday 23:00 Yerevan
  assert.equal(humansOnline(new Date('2026-10-19T19:00:00Z')), false);
  // Sunday noon
  assert.equal(humansOnline(new Date('2026-10-18T08:00:00Z')), false);
});

test('customer message -> search -> text + cards + labels', async () => {
  const servers = process._getActiveHandles().filter((h) => h.constructor?.name === 'Server');
  const server = servers.find((s) => s.address && s.address());
  const msg = {
    event: 'message_created', id: 1001, message_type: 'incoming', private: false,
    content: 'Ուզում եմ մատանի ցիրկոնով մինչև 15000', sender: { type: 'contact', name: 'Anna Petrosyan' },
    conversation: { id: 55, status: 'pending', channel: 'Channel::WebWidget', inbox_id: 3 }, account: { id: 2 },
  };
  await post(server, msg);
  await post(server, msg); // duplicate delivery is ignored
  await wait(600);

  const sent = calls.filter((c) => c.url.endsWith('/conversations/55/messages') && c.method === 'POST');
  assert.equal(sent.length, 2, 'one text + one cards message');
  assert.match(sent[0].body.content, /SR181/);
  assert.equal(sent[1].body.content_type, 'cards');
  assert.equal(sent[1].body.content_attributes.items[0].actions[0].uri, 'https://siamoods.com/product/artsathya-matani-sr181');
  assert.equal(sent[1].body.content_attributes.items[0].description, '10.600 ֏');

  const labels = calls.find((c) => c.url.endsWith('/conversations/55/labels') && c.method === 'POST');
  assert.deepEqual(labels.body.labels, ['gift']);

  const search = calls.find((c) => c.url.includes('/api/products'));
  assert.match(search.url, /max_price=15000/);
  assert.match(search.url, /balance=1/);

  const st = store.load(55);
  assert.equal(st.introduced, true);
  assert.equal(st.history.at(-1).role, 'assistant');
  assert.equal(claudeRound, 3);
});

test('unsigned webhook is rejected', async () => {
  const servers = process._getActiveHandles().filter((h) => h.constructor?.name === 'Server');
  const server = servers.find((s) => s.address && s.address());
  const status = await post(server, { event: 'message_created', id: 9999 }, true);
  assert.equal(status, 401);
});

test('consultant reply mutes the bot', async () => {
  const servers = process._getActiveHandles().filter((h) => h.constructor?.name === 'Server');
  const server = servers.find((s) => s.address && s.address());
  await post(server, {
    event: 'message_created', id: 2001, message_type: 'outgoing', private: false, content: 'Բարև, ես Վարդանն եմ',
    sender: { type: 'user', name: 'Vardan' }, conversation: { id: 55, status: 'pending', channel: 'Channel::WebWidget', inbox_id: 3 },
    account: { id: 2 },
  });
  const before = claudeRound;
  await post(server, {
    event: 'message_created', id: 2002, message_type: 'incoming', private: false, content: 'Շնորհակալություն',
    sender: { type: 'contact' }, conversation: { id: 55, status: 'pending', channel: 'Channel::WebWidget', inbox_id: 3 },
    account: { id: 2 },
  });
  await wait(300);
  assert.equal(claudeRound, before, 'no AI call while muted');
});

test('conversation always ends with the customer turn', async () => {
  const { toAnthropicMessages } = await import('../src/agent.js');
  const m = toAnthropicMessages([
    { role: 'assistant', text: 'greeting' },
    { role: 'user', text: 'barev' },
    { role: 'assistant', text: 'away message' },
  ]);
  assert.equal(m.length, 1);
  assert.equal(m[0].role, 'user');
  assert.match(m[0].content, /away message/);
});

test('n8n echo keeps the bot active, a phone reply mutes it', async () => {
  const servers = process._getActiveHandles().filter((h) => h.constructor?.name === 'Server');
  const server = servers.find((s) => s.address && s.address());
  const store = await import('../src/store.js');
  const base = { event: 'message_created', private: false, conversation: { id: 77, status: 'pending', channel: 'Channel::Instagram', inbox_id: 2 }, account: { id: 2 } };
  await post(server, { ...base, id: 3001, message_type: 'outgoing', content: 'մանրամասների և պատվիրելու համար https://siamoods.com/product/x', content_attributes: { external_echo: true }, sender: null });
  assert.ok(!(store.load(77).mutedUntil > Date.now()), 'n8n DM must not mute');
  await post(server, { ...base, id: 3002, message_type: 'outgoing', content: 'Ողջույն, այո ունենք', content_attributes: { external_echo: true }, sender: null });
  assert.ok(store.load(77).mutedUntil > Date.now(), 'phone reply mutes');
});

test('n8n out-of-stock DM is automatic', async () => {
  const { isAutomatedEcho } = await import('../src/server.js');
  assert.equal(isAutomatedEcho('Այս մոդելը այս պահին առկա չէ, կարող եք նայել նմանատիպ մոդելները կայքում https://siamoods.com/store'), true);
  assert.equal(isAutomatedEcho('Ողջույն, այո ունենք'), false);
});

test('a lone «։» gets no AI reply', async () => {
  const servers = process._getActiveHandles().filter((h) => h.constructor?.name === 'Server');
  const server = servers.find((s) => s.address && s.address());
  const before = claudeRound;
  await post(server, {
    event: 'message_created', id: 4001, message_type: 'incoming', private: false, content: '։',
    sender: { type: 'contact' }, conversation: { id: 88, status: 'pending', channel: 'Channel::Instagram', inbox_id: 2 },
    account: { id: 2 },
  });
  await wait(300);
  assert.equal(claudeRound, before);
});

test('shared Instagram post: caption is looked up and kept', async () => {
  const servers = process._getActiveHandles().filter((h) => h.constructor?.name === 'Server');
  const server = servers.find((s) => s.address && s.address());
  await post(server, {
    event: 'message_created', id: 5001, message_type: 'incoming', private: false, content: null,
    attachments: [{ file_type: 'ig_post', content_type: 'image/jpeg', data_url: 'https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=17999756918938883&signature=x' }],
    sender: { type: 'contact' }, conversation: { id: 99, status: 'open', channel: 'Channel::Instagram', inbox_id: 2 },
    account: { id: 2 },
  });
  await wait(200);
  const st = store.load(99);
  assert.match(st.history.at(-1).text, /Instagram post .*SN286/);
  assert.ok(calls.some((c) => c.url.includes('ig-caption?id=17999756918938883')));
  assert.equal(st.recentImages.urls.length, 1);

  await post(server, {
    event: 'message_created', id: 5002, message_type: 'incoming', private: false, content: 'arjeqy?',
    attachments: [{ file_type: 'ig_reel', content_type: 'text/html', data_url: 'https://www.instagram.com/reel/DfKb_nJMX_H/' }],
    sender: { type: 'contact' }, conversation: { id: 99, status: 'open', channel: 'Channel::Instagram', inbox_id: 2 },
    account: { id: 2 },
  });
  await wait(200);
  assert.match(store.load(99).history.at(-1).text, /Instagram reel; caption of that reel: .*SN286/);
  assert.ok(calls.some((c) => c.url.includes('ig-caption?url=https%3A%2F%2Fwww.instagram.com%2Freel%2FDfKb_nJMX_H%2F')));

  // Messenger: a shared post of our Facebook page arrives as a "fallback" link
  await post(server, {
    event: 'message_created', id: 5003, message_type: 'incoming', private: false, content: null,
    attachments: [{ file_type: 'fallback', fallback_title: 'SiaMoods added a new photo.', data_url: 'https://www.facebook.com/photo.php?fbid=1399792989013636&set=a.544347161224894&type=3' }],
    sender: { type: 'contact' }, conversation: { id: 98, status: 'open', channel: 'Channel::FacebookPage', inbox_id: 1 },
    account: { id: 2 },
  });
  await wait(200);
  assert.match(store.load(98).history.at(-1).text, /shared a Facebook post of ours .*SN286/);
  assert.ok(calls.some((c) => c.url.includes('ig-caption?fbid=1399792989013636')));

  // Messenger: reply to our Facebook story (patched Chatwoot passes story_url)
  await post(server, {
    event: 'message_created', id: 5004, message_type: 'incoming', private: false, content: 'Արժեքը',
    content_attributes: { story_url: 'https://lookaside.fbsbx.com/story/123.jpg', story_id: '123' },
    sender: { type: 'contact' }, conversation: { id: 97, status: 'open', channel: 'Channel::FacebookPage', inbox_id: 1 },
    account: { id: 2 },
  });
  await wait(200);
  const st97 = store.load(97);
  assert.match(st97.history.at(-1).text, /replied to our Facebook story[\s\S]*Արժեքը/);
  assert.deepEqual(st97.recentImages.urls, ['https://lookaside.fbsbx.com/story/123.jpg']);
});

test('questions from an earlier day are background only', async () => {
  const { toAnthropicMessages } = await import('../src/agent.js');
  const day = 24 * 3600 * 1000;
  const now = Date.now();
  const m = toAnthropicMessages([
    { role: 'user', text: 'azat hastiq uneq?', at: now - 7 * day },
    { role: 'assistant', text: 'handed off', at: now - 7 * day },
    { role: 'user', text: 'gin@ kaseq?', at: now },
  ]);
  assert.equal(m.length, 1);
  assert.match(m[0].content, /do NOT answer those questions again[\s\S]*azat hastiq[\s\S]*\]\n\ngin@ kaseq\?$/);
});

test('story mention gets no AI reply', async () => {
  const servers = process._getActiveHandles().filter((h) => h.constructor?.name === 'Server');
  const server = servers.find((s) => s.address && s.address());
  const before = claudeRound;
  await post(server, {
    event: 'message_created', id: 6001, message_type: 'incoming', private: false, content: null,
    attachments: [{ file_type: 'story_mention', content_type: 'image/jpeg', data_url: 'https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=1&signature=x' }],
    content_attributes: { image_type: 'story_mention' },
    sender: { type: 'contact' }, conversation: { id: 101, status: 'pending', channel: 'Channel::Instagram', inbox_id: 2 },
    account: { id: 2 },
  });
  await wait(300);
  assert.equal(claudeRound, before);
  assert.match(store.load(101).history.at(-1).text, /tagged @siamoods/);
});


test('duplicate conversations from one burst are merged into the newer one', async () => {
  const servers = process._getActiveHandles().filter((h) => h.constructor?.name === 'Server');
  const server = servers.find((s) => s.address && s.address());
  const base = { message_type: 'incoming', private: false, sender: { type: 'contact', id: 4884 }, account: { id: 2 } };
  // Chatwoot opened #301 for the shared post and #302 for the text, 2 s apart (events may arrive in any order)
  await post(server, { ...base, event: 'message_created', id: 7001, content: 'Բարև ձեզ։ Կասե՞ք արժեքը',
    conversation: { id: 302, status: 'pending', channel: 'Channel::Instagram', inbox_id: 2 } });
  await post(server, { ...base, event: 'message_created', id: 7002, content: 'Shared post',
    attachments: [{ file_type: 'ig_post', content_type: 'image/jpeg', data_url: 'https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=17999756918938883&signature=x' }],
    conversation: { id: 301, status: 'pending', channel: 'Channel::Instagram', inbox_id: 2 } });
  await wait(300);
  const kept = store.load(302);
  assert.match(kept.history.map((h) => h.text).join('\n'), /Կասե՞ք արժեքը[\s\S]*Instagram post/);
  assert.equal(store.load(301).mergedInto, 302);
  assert.ok(calls.some((c) => c.url.includes('/conversations/301/toggle_status') && c.body?.status === 'resolved'));
  assert.ok(calls.some((c) => c.url.includes('/conversations/301/messages') && c.body?.private === true && /#302/.test(c.body.content)));
  // a later event on the duplicate is routed to the kept conversation
  await post(server, { ...base, event: 'message_created', id: 7003, content: 'Բարի',
    conversation: { id: 301, status: 'resolved', channel: 'Channel::Instagram', inbox_id: 2 } });
  await wait(100);
  assert.match(store.load(302).history.map((h) => h.text).join('\n'), /Բարի/);
});

test('duplicate merge still works when the first chat\'s caption lookup is slow', async () => {
  const servers = process._getActiveHandles().filter((h) => h.constructor?.name === 'Server');
  const server = servers.find((s) => s.address && s.address());
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes('ig-caption')) await wait(250); // n8n paging back through posts
    return realFetch(url, opts);
  };
  try {
    const base = { message_type: 'incoming', private: false, sender: { type: 'contact', id: 5325 }, account: { id: 2 } };
    await post(server, { ...base, event: 'message_created', id: 7101, content: '',
      attachments: [{ file_type: 'ig_reel', content_type: 'text/html', data_url: 'https://www.instagram.com/reel/DfKb_nJMX_H/' }],
      conversation: { id: 401, status: 'pending', channel: 'Channel::Instagram', inbox_id: 2 } });
    await wait(30);
    await post(server, { ...base, event: 'message_created', id: 7102, content: 'Բարև ձեզ կասեք արժեքը՞',
      conversation: { id: 402, status: 'pending', channel: 'Channel::Instagram', inbox_id: 2 } });
    await wait(500);
    const text = store.load(402).history.map((h) => h.text).join('\n');
    assert.match(text, /կասեք արժեքը/);
    assert.match(text, /shared an Instagram reel/);
    assert.equal(store.load(401).history.length, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a lone «.» after our question is treated as waiting, otherwise ignored', async () => {
  const servers = process._getActiveHandles().filter((h) => h.constructor?.name === 'Server');
  const server = servers.find((s) => s.address && s.address());
  store.append(501, 'user', 'Arcatya mex ox uneq?');
  store.append(501, 'assistant', 'Մեծ օղեր նկատի ունե՞ք, թե՞ մեխիկով ականջօղեր։');
  await post(server, { event: 'message_created', id: 7201, message_type: 'incoming', private: false, content: '.',
    sender: { type: 'contact', id: 5457 }, conversation: { id: 501, status: 'pending', channel: 'Channel::Instagram', inbox_id: 2 }, account: { id: 2 } });
  await wait(100);
  assert.match(store.load(501).history.at(-1).text, /waiting for an answer/);
  store.append(502, 'assistant', 'Խնդրեմ 🤍');
  await post(server, { event: 'message_created', id: 7202, message_type: 'incoming', private: false, content: '։',
    sender: { type: 'contact', id: 5458 }, conversation: { id: 502, status: 'pending', channel: 'Channel::Instagram', inbox_id: 2 }, account: { id: 2 } });
  await wait(100);
  assert.equal(store.load(502).history.at(-1).text, '։');
});

test('exit', () => { setTimeout(() => process.exit(0), 50); });

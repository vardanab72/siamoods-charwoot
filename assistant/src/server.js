// HTTP entry point: receives Chatwoot Agent Bot webhooks.
//   POST /webhook   (the bot's outgoing URL; requests are verified with X-Chatwoot-Signature)
//   GET  /health

import http from 'node:http';
import crypto from 'node:crypto';
import { config } from './config.js';
import { log } from './log.js';
import * as store from './store.js';
import { respond, deliver, handOff } from './agent.js';
import { chatwoot } from './chatwoot.js';
import * as usage from './usage.js';

const SHARED_MEDIA = new Set(['ig_post', 'ig_reel', 'ig_story', 'share']);

// Caption of one of our Instagram posts/reels shared in DM: looked up by media id (asset_id in
// the CDN image link) or by the post/reel link (instagram.com/reel/<code>/).
async function instagramCaption(dataUrl) {
  if (!config.igCaptionUrl) return {};
  try {
    const u = new URL(dataUrl);
    const id = u.searchParams.get('asset_id');
    let query = '';
    const fbid = /(^|\.)facebook\.com$/.test(u.hostname) ? u.searchParams.get('fbid') : null;
    if (/^\d+$/.test(fbid || '')) query = `fbid=${fbid}`;
    else if (/^\d+$/.test(id || '')) query = `id=${id}`;
    else if (/(^|\.)instagram\.com$/.test(u.hostname)) query = `url=${encodeURIComponent(u.origin + u.pathname)}`;
    if (!query) return {};
    // Older posts/reels are found by paging back through our posts, which can take ~10–20 s.
    const res = await fetch(`${config.igCaptionUrl}${config.igCaptionUrl.includes('?') ? '&' : '?'}${query}`, {
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) return {};
    const data = await res.json();
    const d = (Array.isArray(data) ? data[0] : data) || {};
    return { caption: String(d.caption || '').trim(), image: /^https:\/\//.test(d.image || '') ? d.image : '' };
  } catch (err) {
    log.warn('caption lookup failed', { err: String(err) });
    return {};
  }
}

const HUMAN_MUTE_MS = 12 * 3600 * 1000; // after a consultant writes, stay quiet for 12h

const seen = new Set();
function firstTime(id) {
  if (!id || seen.has(id)) return false;
  seen.add(id);
  if (seen.size > 5000) seen.delete(seen.values().next().value);
  return true;
}

const timers = new Map(); // conversationId -> { timer, images, meta }

// Chatwoot sometimes opens TWO conversations when a new customer sends a burst of messages
// (parallel jobs both find no open conversation). Instagram/Facebook inboxes are "one conversation
// per contact": Chatwoot routes later messages to the NEWEST one, so we keep the newer conversation,
// fold the older one into it and resolve the older one.
const DUP_WINDOW_MS = 90 * 1000;
const freshByContact = new Map(); // `${inbox}:${contact}` -> { id, at }
const redirects = new Map(); // duplicate conversationId -> kept conversationId

function mergeDuplicate(dupId, keepId) {
  redirects.set(dupId, keepId);
  if (redirects.size > 2000) redirects.delete(redirects.keys().next().value);
  const pending = timers.get(dupId);
  if (pending) {
    clearTimeout(pending.timer);
    timers.delete(dupId);
  }
  store.mergeInto(dupId, keepId);
  log.info('duplicate conversation merged', { dupId, keepId });
  (async () => {
    await chatwoot.sendPrivateNote(dupId, `🤖 Կրկնօրինակ զրույց․ Chatwoot-ը միաժամանակ բացել էր երկու զրույց նույն հաճախորդի համար։ Շարունակությունը՝ #${keepId}`);
    await chatwoot.resolve(dupId);
    await chatwoot.sendPrivateNote(keepId, `🤖 Հաճախորդի հաղորդագրությունների մի մասը եկել էր #${dupId} զրույցում (կրկնօրինակ, փակված է)։ AI օգնականը պատասխանում է այստեղ՝ բոլորը հաշվի առնելով։`);
  })().catch((err) => log.warn('duplicate cleanup failed', { err: String(err) }));
  return pending?.images || [];
}
const running = new Set();

function schedule(conversationId, meta, images) {
  const prev = timers.get(conversationId);
  if (prev) clearTimeout(prev.timer);
  const entry = { meta, images: [...(prev?.images || []), ...images] };
  entry.timer = setTimeout(() => run(conversationId, entry), config.debounceMs);
  timers.set(conversationId, entry);
}

async function run(conversationId, entry) {
  timers.delete(conversationId);
  if (running.has(conversationId)) {
    // A reply is being written; try again shortly so nothing is lost.
    return schedule(conversationId, entry.meta, entry.images);
  }
  running.add(conversationId);
  const started = Date.now();
  try {
    // Re-check: a human may have taken over meanwhile.
    const conv = await chatwoot.getConversation(conversationId).catch(() => null);
    if (conv && conv.status !== 'pending') return log.info('skip: not pending', { conversationId, status: conv.status });
    if (store.load(conversationId).mutedUntil > Date.now()) return log.info('skip: muted', { conversationId });
    // Already answered (e.g. photo + text arrived while the previous reply was being written).
    const st = store.load(conversationId);
    if (st.lastReplyAt && (st.lastUserAt || 0) <= st.lastReplyAt) return log.info('skip: already answered', { conversationId });

    await chatwoot.typing(conversationId, true);
    const outcome = await respond({ conversationId, ...entry.meta, images: entry.images });
    await chatwoot.typing(conversationId, false);

    // The customer wrote again while we were thinking: drop this draft, the next run answers all of it.
    if ((store.load(conversationId).lastUserAt || 0) > started && timers.has(conversationId)) {
      return log.info('draft dropped: customer wrote meanwhile', { conversationId });
    }
    // Don't post if a consultant replied while we were thinking
    if (store.load(conversationId).mutedUntil > Date.now()) return log.info('skip: human replied meanwhile', { conversationId });

    await deliver(conversationId, outcome);
    // Messages that arrived after we started thinking still get their own answer.
    store.update(conversationId, { lastReplyAt: started });
    log.info('replied', {
      conversationId,
      ms: Date.now() - started,
      cards: outcome.cards?.length || 0,
      labels: outcome.labels,
      handoff: outcome.handoff?.reason || null,
    });
  } catch (err) {
    log.error('turn failed', { conversationId, err: String(err?.message || err) });
    await chatwoot.typing(conversationId, false);
    // Fail safe: give the conversation to humans silently.
    await handOff(conversationId, 'AI օգնականը չկարողացավ պատասխանել (տեխնիկական սխալ)։ Խնդրում ենք պատասխանել։', 'error').catch(() => {});
  } finally {
    running.delete(conversationId);
  }
}

async function handleEvent(ev) {
  log.info('event', {
    event: ev.event,
    messageId: ev.id,
    type: ev.message_type,
    sender: ev.sender?.type,
    conversationId: ev.conversation?.id,
    status: ev.conversation?.status,
    inbox: ev.conversation?.inbox_id || ev.inbox?.id,
  });
  if (ev.event !== 'message_created') return;
  if (ev.account?.id && Number(ev.account.id) !== config.chatwootAccountId) return;
  if (!firstTime(ev.id)) return;

  const conv = ev.conversation || {};
  let conversationId = conv.id;
  if (!conversationId) return;
  // Events of a conversation we folded into another one belong to the kept conversation.
  const redirected = redirects.has(conversationId);
  if (redirected) conversationId = redirects.get(conversationId);

  const inboxId = Number(conv.inbox_id || ev.inbox?.id);
  if (config.allowedInboxIds.length && !config.allowedInboxIds.includes(inboxId)) return;
  if (ev.private) return;

  const senderType = ev.sender?.type;

  // A consultant wrote in this conversation → the bot steps back.
  if (ev.message_type === 'outgoing' && senderType === 'user') {
    store.update(conversationId, { mutedUntil: Date.now() + HUMAN_MUTE_MS });
    store.append(conversationId, 'assistant', ev.content || '');
    return;
  }
  // Replies sent outside Chatwoot (Instagram app, Meta Business Suite) arrive as "echo" messages.
  // Automated ones (n8n comment→DM, Meta FAQ answers) are kept as context; anything else
  // means a person answered from the phone → the bot steps back.
  if (ev.message_type === 'outgoing' && ev.content_attributes?.external_echo && senderType !== 'agent_bot') {
    store.append(conversationId, 'assistant', ev.content || '[shop sent an attachment]');
    if (isAutomatedEcho(ev.content)) return log.info('echo: automated', { conversationId });
    store.update(conversationId, { mutedUntil: Date.now() + HUMAN_MUTE_MS });
    return log.info('echo: human replied from phone → muted', { conversationId });
  }
  // Other outgoing/template messages (greeting, away message): keep for context.
  // Chatwoot's email-collect box is UI only, not worth remembering.
  if (ev.message_type === 'outgoing' || ev.message_type === 'template') {
    if (ev.content_type === 'input_email') return;
    if (senderType !== 'agent_bot' && ev.content) store.append(conversationId, 'assistant', ev.content);
    return;
  }
  if (ev.message_type !== 'incoming') return;
  // "This message was deleted" — nothing to answer.
  if (ev.content_attributes?.deleted || /^This message was deleted$/i.test((ev.content || '').trim())) {
    return log.info('skip: deleted message', { conversationId });
  }

  // Test mode: only answer the listed contacts; everyone else goes straight to humans.
  const contactId = Number(ev.sender?.id || conv.meta?.sender?.id || conv.contact_inbox?.contact_id);
  const isMeta = conv.channel === 'Channel::FacebookPage' || conv.channel === 'Channel::Instagram';
  if (isMeta && config.testContactIds.length && !config.testContactIds.includes(contactId)) {
    if (conv.status === 'pending') {
      chatwoot.openForHumans(conversationId).catch((err) => log.warn('open failed', { err: String(err) }));
    }
    return log.info('skip: not a test contact', { conversationId, contactId });
  }

  // Duplicate conversation for the same burst of messages → keep the newer one.
  let movedImages = [];
  let merged = redirected;
  if (isMeta && contactId && !redirected) {
    const key = `${inboxId}:${contactId}`;
    const prev = freshByContact.get(key);
    const fresh = store.load(conversationId).history.length === 0;
    if (fresh && prev && prev.id !== conversationId && Date.now() - prev.at < DUP_WINDOW_MS) {
      const keepId = Math.max(prev.id, conversationId);
      const dupId = Math.min(prev.id, conversationId);
      movedImages = mergeDuplicate(dupId, keepId);
      conversationId = keepId;
      merged = true;
      freshByContact.delete(key);
    } else if (fresh) {
      freshByContact.set(key, { id: conversationId, at: Date.now() });
      if (freshByContact.size > 2000) freshByContact.delete(freshByContact.keys().next().value);
    }
  }

  const attachments = ev.attachments || [];
  // Someone (a partner mall, a customer…) tagged @siamoods in their Instagram story: the team
  // reviews these and may repost them — no reply from the assistant.
  if (attachments.some((a) => a.file_type === 'story_mention') || ev.content_attributes?.image_type === 'story_mention') {
    store.append(conversationId, 'user', '[tagged @siamoods in their Instagram story]');
    return log.info('skip: story mention', { conversationId });
  }
  // Photos, and Instagram posts/reels/stories shared in DM (posts arrive with the post's image,
  // reels only with their link).
  const isPicture = (a) =>
    a.data_url && (a.file_type === 'image' || (SHARED_MEDIA.has(a.file_type) && /^image\//.test(a.content_type || 'image/')));
  const pictures = attachments.filter(isPicture);
  const images = pictures.map((a) => a.data_url);
  const photos = pictures.filter((a) => a.file_type === 'image').length;
  const isFbPost = (a) => a.file_type === 'fallback' && /^https:\/\/(www\.|m\.)?facebook\.com\//.test(a.data_url || '');
  const shared = attachments.filter((a) => a.data_url && (SHARED_MEDIA.has(a.file_type) || isFbPost(a)));
  const other = attachments.filter((a) => !isPicture(a) && !shared.includes(a)).map((a) => a.file_type);
  // Reply to our Facebook story (Messenger): the patched Chatwoot passes the story's media link.
  const storyUrl = /^https:\/\//.test(ev.content_attributes?.story_url || '') ? ev.content_attributes.story_url : '';
  if (storyUrl) images.push(storyUrl);
  let text = (ev.content || '').trim();
  if (storyUrl) text = `[customer replied to our Facebook story — the story's picture is attached if it is a photo; if no picture comes with this message it was a video you cannot watch]${text ? '\n' + text : ''}`;
  if (photos) text += `${text ? '\n' : ''}[customer sent ${photos} photo(s)]`;
  for (const a of shared) {
    const kind = isFbPost(a)
      ? `Facebook post${/siamoods/i.test(a.fallback_title || '') ? ' of ours (SiaMoods page)' : ''}`
      : a.file_type.replace(/^ig_/, '');
    const { caption, image } = await instagramCaption(a.data_url);
    const hasImage = isPicture(a) || Boolean(image);
    if (!isPicture(a) && image) images.push(image);
    text +=
      `${text ? '\n' : ''}[customer shared ${isFbPost(a) ? 'a' : 'an Instagram'} ${kind}${hasImage ? ' (its image is attached)' : ''}` +
      (caption
        ? `; caption of that ${kind}: "${caption.slice(0, 600)}"`
        : `; its caption could not be read${hasImage ? '' : ' and you cannot watch it'}`) +
      ']';
  }
  if (other.length) text += `${text ? '\n' : ''}[customer sent: ${other.join(', ')} — you cannot open these]`;
  if (!text) return;

  // The caption lookup above can take several seconds; meanwhile this conversation may have been
  // found to be a duplicate and folded into another one — then this message belongs there.
  if (!merged && redirects.has(conversationId)) {
    const pending = timers.get(conversationId);
    if (pending) {
      clearTimeout(pending.timer);
      timers.delete(conversationId);
      movedImages.push(...pending.images);
    }
    conversationId = redirects.get(conversationId);
    merged = true;
  }

  // A lone «.» / «?» right after OUR question means "well?" — the customer is waiting for an answer.
  const noWords = !attachments.length && !storyUrl && !/[\p{L}\p{N}]/u.test(text);
  const prevMsg = store.load(conversationId).history.at(-1);
  const nudge = noWords && prevMsg?.role === 'assistant' && /[?՞]/.test(prevMsg.text || '');
  if (nudge) text = `${text} [customer sent only this sign after your question — they are waiting for an answer]`;

  store.append(conversationId, 'user', text);
  if (images.length) store.update(conversationId, { recentImages: { urls: images.slice(-3), at: Date.now() } });

  // (After a merge the event's own conversation status is the duplicate's; run() re-checks the kept one.)
  if (!merged && conv.status && conv.status !== 'pending') return log.info('skip: humans own it', { conversationId, status: conv.status });
  if (store.load(conversationId).mutedUntil > Date.now()) return log.info('skip: muted', { conversationId });
  // A lone «։», "." or emoji/reaction needs no answer (it stays in history as context).
  if (noWords && !nudge) return log.info('skip: no words', { conversationId });

  schedule(
    conversationId,
    { channel: conv.channel, customerName: ev.sender?.name || conv.meta?.sender?.name, page: conv.additional_attributes?.referer },
    [...movedImages, ...images],
  );
}

export function isAutomatedEcho(content) {
  const text = String(content || '').trim();
  return config.automatedEchoPatterns.some((re) => re.test(text));
}

// Chatwoot: X-Chatwoot-Signature = "sha256=" + HMAC_SHA256(secret, `${timestamp}.${body}`)
export function validSignature(headers, body, now = Date.now()) {
  const ts = headers['x-chatwoot-timestamp'];
  const sig = headers['x-chatwoot-signature'];
  if (!ts || !sig) return false;
  if (Math.abs(now / 1000 - Number(ts)) > 300) return false;
  const expected = `sha256=${crypto.createHmac('sha256', config.webhookSecret).update(`${ts}.${body}`).digest('hex')}`;
  const a = Buffer.from(String(sig));
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const server = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    const u = usage.summary();
    const spend = Object.fromEntries(Object.entries(u.byModel).map(([m, v]) => [m, { usd: Math.round(v.usd * 100) / 100, calls: v.calls }]));
    return res.end(JSON.stringify({ ok: true, model: config.model, strongModel: config.strongModel, strongBudgetUsd: config.strongMonthlyBudgetUsd, month: u.month, spend }));
  }
  if (req.method === 'POST' && req.url === '/webhook') {
    let body = '';
    req.on('data', (c) => {
      body += c;
      if (body.length > 2_000_000) req.destroy();
    });
    req.on('end', () => {
      if (!validSignature(req.headers, body)) {
        log.warn('rejected webhook: bad signature');
        return res.writeHead(401).end();
      }
      res.writeHead(200).end('ok'); // answer Chatwoot immediately
      let ev;
      try {
        ev = JSON.parse(body);
      } catch (err) {
        return log.warn('bad webhook', { err: String(err) });
      }
      handleEvent(ev).catch((err) => log.warn('event failed', { err: String(err) }));
    });
    return;
  }
  res.writeHead(404).end();
});

server.listen(config.port, () => log.info('assistant listening', { port: config.port, model: config.model }));
setInterval(store.cleanup, 24 * 3600 * 1000).unref();

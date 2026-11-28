// =====================================================
// TELEGRAM BOT – Cloudflare Worker (members-only)
//
// Telegram sends every message here instantly (webhook).
// Group members can send payments; each one is added to the expense sheet:
//
//     11/07 45.50 Groceries
//     Gas bill $82 11/05/2026
//     today 12.99 Netflix
//
// One payment per line – send several lines to add several payments at once.
// Anyone who is not in the group gets "unknown user".
//
// Secrets (set with `npx wrangler secret put <NAME>`):
//   TELEGRAM_BOT_TOKEN  – bot token from @BotFather
//   WEBHOOK_SECRET      – any random string (letters, numbers, _ and -)
//   APPS_SCRIPT_URL     – the Apps Script web app /exec URL (see BotWebhook.gs)
//   APPS_SCRIPT_SECRET  – same value as BOT_WEBHOOK_SECRET in Script Properties
// Settings (in wrangler.toml):
//   GROUP_CHAT_ID, ADMIN_CHAT_ID
// =====================================================

const TIMEZONE = 'America/New_York';
const UNKNOWN_USER_TEXT = '⛔ You are unknown. Please contact the group leader.';
const HELP_TEXT =
  '💸 <b>Add a payment</b>\n' +
  'Send: <code>date amount title</code> – one payment per line.\n\n' +
  '<code>11/07 45.50 Groceries</code>\n' +
  '<code>11/05/2026 $82 Gas bill</code>\n' +
  '<code>today 12.99 Netflix</code>\n\n' +
  'Date: MM/DD, MM/DD/YYYY, today or yesterday (no date = today).\n' +
  'Past or today = Paid "Yes". Future date = Paid "No" (you get a reminder).';

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // One-time setup: open https://<your-worker>/setup?secret=<WEBHOOK_SECRET> in a browser
    if (request.method === 'GET' && url.pathname === '/setup') {
      if (!env.WEBHOOK_SECRET || url.searchParams.get('secret') !== env.WEBHOOK_SECRET) {
        return new Response('forbidden', { status: 403 });
      }
      return Response.json(await setup(env, url.origin));
    }

    if (request.method !== 'POST') return new Response('ok');

    // Only Telegram knows this secret, so other requests are rejected
    if (!env.WEBHOOK_SECRET ||
        request.headers.get('X-Telegram-Bot-Api-Secret-Token') !== env.WEBHOOK_SECRET) {
      return new Response('forbidden', { status: 403 });
    }

    // Answer Telegram "OK" right away, then do the work in the background.
    // A slow or failed answer makes Telegram SEND THE SAME MESSAGE AGAIN
    // (= duplicate replies), so this must stay first.
    const update = await request.json();
    ctx.waitUntil(
      handleUpdate(update, env).catch(err => console.log('Error:', err.stack || err))
    );
    return new Response('ok');
  }
};


// =====================================================
// MESSAGES
// =====================================================

async function handleUpdate(update, env) {
  const msg = update.message;
  if (!msg || !msg.from || msg.from.is_bot) return;

  // The bot only talks in private chats; group messages are ignored
  if (msg.chat.type !== 'private') return;

  if (!(await isGroupMember(msg.from.id, env))) {
    await tg(env, 'sendMessage', { chat_id: msg.chat.id, text: UNKNOWN_USER_TEXT });
    await notifyAdmin(env,
      '⚠️ Unknown user wrote to the bot:\n' +
      'Name: ' + [msg.from.first_name, msg.from.last_name].filter(Boolean).join(' ') + '\n' +
      'Chat ID: ' + msg.from.id + '\n' +
      'Username: ' + (msg.from.username ? '@' + msg.from.username : '-') + '\n' +
      'Text: ' + (msg.text || msg.caption || '[non-text message]'));
    return;
  }

  const text = (msg.text || '').trim();
  if (!text || text.startsWith('/')) {
    await reply(env, msg, HELP_TEXT);
    return;
  }

  // Parse every line
  const today = todayIso();
  const lines = text.split('\n').map(s => s.trim()).filter(Boolean);
  const entries = [];
  const errors = [];
  lines.forEach(line => {
    const p = parsePaymentLine(line, today);
    if (p.error) errors.push('⚠️ <code>' + esc(line) + '</code> – ' + p.error);
    else entries.push(p);
  });

  if (!entries.length) {
    await reply(env, msg, errors.join('\n') + '\n\n' + HELP_TEXT);
    return;
  }

  // Instant answer, then the same message is updated when the sheet is written
  const pending = await reply(env, msg,
    '⏳ Saving ' + plural(entries.length, 'payment') + '…');

  const result = await saveToSheet(env, msg, entries);

  let out;
  if (result.ok) {
    out = '✅ Saved ' + plural(result.added.length, 'payment') + '\n' +
      result.added.map(a =>
        '• ' + usDate(a.date) + ' · <b>' + esc(a.title) + '</b> · ' + usd(a.amount)).join('\n');
    const last = result.added[result.added.length - 1];
    out += '\n📄 <a href="' + esc(last.url) + '">Open ' + esc(last.tab) + '</a>';
  } else {
    out = '❌ Not saved: ' + esc(result.error || 'unknown error') + '\nPlease try again.';
  }
  if (errors.length) out += '\n\n' + errors.join('\n');

  if (pending.ok) {
    await tg(env, 'editMessageText', {
      chat_id: msg.chat.id, message_id: pending.result.message_id,
      text: out, parse_mode: 'HTML', disable_web_page_preview: true
    });
  } else {
    await reply(env, msg, out);
  }
}

async function saveToSheet(env, msg, entries) {
  if (!env.APPS_SCRIPT_URL || !env.APPS_SCRIPT_SECRET) {
    return { ok: false, error: 'bot is not connected to the sheet (APPS_SCRIPT_URL / APPS_SCRIPT_SECRET missing)' };
  }
  try {
    // Apps Script answers with a redirect; fetch follows it to get the JSON
    const response = await fetch(env.APPS_SCRIPT_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({
        secret: env.APPS_SCRIPT_SECRET,
        requestId: msg.chat.id + '_' + msg.message_id,   // same message = same id → never added twice
        entries: entries
      }),
      redirect: 'follow'
    });
    const body = await response.text();
    try {
      return JSON.parse(body);
    } catch (e) {
      console.log('Apps Script answer was not JSON:', response.status, body.slice(0, 300));
      return { ok: false, error: 'Google Sheets answered HTTP ' + response.status };
    }
  } catch (err) {
    return { ok: false, error: 'could not reach Google Sheets' };
  }
}

async function isGroupMember(userId, env) {
  const result = await tg(env, 'getChatMember', { chat_id: env.GROUP_CHAT_ID, user_id: userId });
  if (!result.ok) return false;   // Telegram error or user never seen in the group

  const m = result.result;
  return m.status === 'creator' || m.status === 'administrator' || m.status === 'member' ||
         (m.status === 'restricted' && m.is_member);
}

async function notifyAdmin(env, text) {
  if (env.ADMIN_CHAT_ID) await tg(env, 'sendMessage', { chat_id: env.ADMIN_CHAT_ID, text: text });
}

function reply(env, msg, html) {
  return tg(env, 'sendMessage', {
    chat_id: msg.chat.id, text: html, parse_mode: 'HTML', disable_web_page_preview: true
  });
}


// =====================================================
// PARSING  "11/07 45.50 Groceries"  (any order)
// =====================================================

const DATE_RE = /^(\d{1,2})[\/.-](\d{1,2})(?:[\/.-](\d{4}|\d{2}))?$/;
const AMOUNT_RE = /^\$?((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?)\$?$/;

/** @return {{title, amount, date: 'yyyy-MM-dd', paid}|{error}} */
function parsePaymentLine(line, today) {
  let date = null;
  let amount = null;
  const titleWords = [];

  for (const raw of line.split(/\s+/)) {
    const token = raw.replace(/[,;:]+$/, '');
    const lower = token.toLowerCase();

    if (!date && (lower === 'today' || lower === 'yesterday')) {
      date = lower === 'today' ? today : addDays(today, -1);
      continue;
    }
    const d = !date && token.match(DATE_RE);
    if (d) {
      date = makeDate(d[1], d[2], d[3], today);
      if (!date) return { error: 'date "' + token + '" does not exist' };
      continue;
    }
    const a = amount === null && token.match(AMOUNT_RE);
    if (a) {
      amount = Number(a[1].replace(/,/g, ''));
      continue;
    }
    titleWords.push(raw);
  }

  const title = titleWords.join(' ').replace(/^[\s\-–—|,]+|[\s\-–—|,]+$/g, '');
  if (amount === null) return { error: 'no amount found' };
  if (!title) return { error: 'no title found' };

  date = date || today;
  return { title: title, amount: amount, date: date, paid: date <= today };
}

/** MM, DD, optional YY/YYYY → 'yyyy-MM-dd', or null if that day doesn't exist. */
function makeDate(mm, dd, yy, today) {
  const month = Number(mm);
  const day = Number(dd);
  let year = yy ? Number(yy) : Number(today.slice(0, 4));
  if (yy && yy.length === 2) year += 2000;
  if (month < 1 || month > 12 || day < 1) return null;
  if (day > new Date(Date.UTC(year, month, 0)).getUTCDate()) return null;
  return year + '-' + pad(month) + '-' + pad(day);
}

function todayIso() {
  // en-CA formats as yyyy-MM-dd
  return new Intl.DateTimeFormat('en-CA', { timeZone: TIMEZONE }).format(new Date());
}

function addDays(iso, days) {
  const d = new Date(iso + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function pad(n) { return String(n).padStart(2, '0'); }
function usDate(iso) { const p = iso.split('-'); return p[1] + '/' + p[2] + '/' + p[0]; }
function usd(n) { return '$' + Number(n).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }
function plural(n, word) { return n + ' ' + word + (n === 1 ? '' : 's'); }
function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}


// =====================================================
// TELEGRAM
// =====================================================

async function tg(env, method, payload) {
  const response = await fetch('https://api.telegram.org/bot' + env.TELEGRAM_BOT_TOKEN + '/' + method, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload || {})
  });
  const result = await response.json();
  if (!result.ok) console.log(method + ' failed: ' + result.description);
  return result;
}

/** Points Telegram at this worker and sets the bot's description/commands. */
async function setup(env, workerUrl) {
  return {
    setWebhook: await tg(env, 'setWebhook', {
      url: workerUrl,
      secret_token: env.WEBHOOK_SECRET,
      allowed_updates: ['message'],
      drop_pending_updates: true   // throws away old queued/retried messages
    }),
    setMyDescription: await tg(env, 'setMyDescription', {
      description: '💸 Send "date amount title" (e.g. 11/07 45.50 Groceries) to add a payment to the expense sheet.'
    }),
    setMyCommands: await tg(env, 'setMyCommands', {
      commands: [{ command: 'help', description: 'How to add a payment' }]
    }),
    webhookInfo: await tg(env, 'getWebhookInfo')
  };
}

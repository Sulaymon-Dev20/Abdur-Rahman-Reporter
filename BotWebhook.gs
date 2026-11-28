// =====================================================
// BOT – Telegram sends every bot message and button press straight here.
//
//   /start → menu: [➕ New bill] [📄 Open sheet] [❓ Help]
//   New bill:
//     1. Receipt  – photo or PDF (store, gas, Zelle, check, bill, statement)
//     2. Amount   – "Is it $120.00?"  [✅ Yes] [other amounts]  or type it
//     3. Due date – [📌 on the bill] [Today] [Tomorrow] [In 7 days]…  or type it
//     4. Title    – Gemini's suggestions as buttons  or type it
//     5. Paid?    – [✅ Yes, paid] [⏰ Not yet – remind me]
//     6. People   – [1]…[6] or type it; the group gets each person's share
//     ✔ Summary   – [💾 Save] [✏️ change any field] [⬅️ Back] [✖ Cancel]
//   Every step has ⬅️ Back and ✖ Cancel. Nothing is written until 💾 Save.
//   The receipt is kept in Drive folder "Expense receipts" and the bill title
//   in the sheet links to it.
//
// NEEDS the Drive API service (to read receipts):
//   Editor → Services (+) → "Drive API" → Version v3 → Add
//
// ONE-TIME SETUP:
//   1. Script Properties:
//        BOT_WEBHOOK_SECRET – any long random string (it goes in the webhook URL)
//        BOT_CODE_SUFFIX    – the number after the date in the daily code (e.g. 9284)
//        GEMINI_API_KEY    – optional, free key from https://aistudio.google.com/apikey
//        GEMINI_MODEL       – optional, default 'gemini-flash-latest'
//   2. Deploy → New deployment → Web app
//        Execute as: Me    Who has access: Anyone
//      Copy the /exec URL into Script Property WEB_APP_URL.
//   3. Run setTelegramWebhook() once.
//   After changing this code: Deploy → Manage deployments → Edit (✏️) →
//   Version: New version → Deploy. (Same URL; otherwise the old code keeps running.)
// =====================================================

const BOT_UNKNOWN_USER_TEXT = '⛔ You are unknown. Please contact the group leader.';
const BOT_SEEN_IDS_KEEP = 200;              // recent update IDs remembered (duplicate guard)
const BOT_FLOW_SECONDS = 6 * 60 * 60;       // an unfinished bill is forgotten after 6 hours
const BOT_MAX_FILE_BYTES = 20 * 1024 * 1024; // Telegram bots can download up to 20 MB
const RECEIPT_FOLDER_NAME = 'Expense receipts';

const BOT_STEPS = ['receipt', 'amount', 'date', 'title', 'paid', 'people', 'confirm'];

const BOT_HELP_TEXT =
  '❓ <b>How it works</b>\n\n' +
  'Tap <b>➕ New bill</b> (or send /new), then:\n' +
  '1. Send a <b>photo or PDF</b> of the receipt or bill\n' +
  '2. Confirm the <b>amount</b> I found – or type the right one\n' +
  '3. Pick the <b>due date</b> – or type it (<code>11/20</code>)\n' +
  '4. Pick a <b>title</b> – or type your own\n' +
  '5. Say if it is <b>already paid</b>\n' +
  '6. Pick <b>how many people</b> pay – I split it and tell the group\n' +
  'Then check the summary and tap <b>💾 Save</b>.\n\n' +
  '⬅️ Back fixes the previous step, ✖ Cancel throws the bill away.\n' +
  'Not paid yet = you get a reminder before the due date.\n' +
  'Tip: you can also just send a receipt photo any time to start.';


// =====================================================
// ENTRY POINT
// =====================================================

/** Telegram calls this. Always answers "ok" so Telegram has no reason to resend. */
function doPost(e) {
  const lock = LockService.getScriptLock();
  let locked = false;
  try {
    const secret = PropertiesService.getScriptProperties().getProperty('BOT_WEBHOOK_SECRET');
    if (!secret || !e || !e.parameter || e.parameter.secret !== secret) return okOut_();

    const update = JSON.parse(e.postData.contents);

    locked = lock.tryLock(30000);                           // one update at a time
    if (!locked) return okOut_();
    if (!claimUpdate_(update.update_id)) return okOut_();   // Telegram resent it – already handled

    rememberGroupPeople_(update);                          // for the 10 PM "Bot users" sync

    if (update.callback_query) handleBotButton_(update.callback_query);
    else if (update.message) handleBotMessage_(update.message);
  } catch (err) {
    Logger.log('doPost error: ' + (err.stack || err));
  } finally {
    if (locked) lock.releaseLock();
  }
  return okOut_();
}


// =====================================================
// MESSAGES (text, photos, files)
// =====================================================

function handleBotMessage_(msg) {
  if (!msg.from || msg.from.is_bot || msg.chat.type !== 'private') return;
  const chat = { chatId: String(msg.chat.id) };

  if (!isBotGroupMember_(msg.from.id)) {
    sendTelegramMessage(chat, BOT_UNKNOWN_USER_TEXT);
    return;
  }

  const text = String(msg.text || '').trim();
  const command = text.charAt(0) === '/' ? text.split(/[\s@]/)[0].toLowerCase() : '';
  const file = pickBotFile_(msg);

  // Daily secret code: asked once a day per person, before anything else
  if (!isAuthorizedToday_(msg.from.id)) {
    handleCodeEntry_(chat, msg, text, command, file);
    return;
  }

  let flow = getFlow_(chat.chatId);

  if (command === '/start' || command === '/menu') {
    if (flow) discardFlow_(chat, flow);
    showMenu_(chat, '👋 Hi ' + escapeHtml_(msg.from.first_name || '') + '! What would you like to do?');
    return;
  }
  if (command === '/new') { startFlow_(chat, flow); return; }
  if (command === '/cancel') {
    if (flow) discardFlow_(chat, flow);
    showMenu_(chat, '✖ Cancelled. Nothing was saved.');
    return;
  }
  if (command === '/help') { sendTelegramMessage(chat, BOT_HELP_TEXT, { html: true }); return; }
  if (command === '/owner') { claimOwner_(chat, msg.from.id); return; }
  if (command === '/bills') { showBillsForUser_(chat, msg.from.id); return; }

  // No bill in progress: a receipt starts one, anything else shows the menu
  if (!flow) {
    if (file) {
      flow = newFlow_(chat);
      processReceipt_(chat, flow, file);
    } else {
      showMenu_(chat, 'What would you like to do?');
    }
    return;
  }

  // A bill is in progress: the message answers the current step
  if (file) {
    if (flow.step === 'receipt' || flow.step === 'amount') {
      processReceipt_(chat, flow, file);   // first receipt, or a better photo of it
    } else {
      showStep_(chat, flow, null, '🧾 The receipt is already added. Use ⬅️ Back to change it.');
    }
    return;
  }
  if (!text) {
    showStep_(chat, flow, null, '⚠️ Please answer with text or the buttons.');
    return;
  }
  answerStepWithText_(chat, flow, text);
}

/** Typed answers for each step. */
function answerStepWithText_(chat, flow, text) {
  const b = flow.bill;
  const today = todayIso_();

  switch (flow.step) {
    case 'receipt':
      return showStep_(chat, flow, null, '⚠️ I need the <b>receipt first</b> – send a photo or PDF.');

    case 'amount': {
      const amount = parseAmountInput_(text);
      if (amount === null) {
        return showStep_(chat, flow, null, '⚠️ "' + escapeHtml_(text) + '" is not an amount. Type it like <code>120</code> or <code>119.99</code>.');
      }
      b.amount = amount;
      break;
    }
    case 'date': {
      const date = parseDateInput_(text, today);
      if (!date) {
        return showStep_(chat, flow, null, '⚠️ "' + escapeHtml_(text) + '" is not a date. Type it like <code>11/20</code> or <code>11/20/2026</code>.');
      }
      b.date = date;
      break;
    }
    case 'title': {
      const title = text.replace(/\s+/g, ' ').trim();
      if (title.length < 2 || title.length > 100) {
        return showStep_(chat, flow, null, '⚠️ The title should be 2–100 characters.');
      }
      b.title = title;
      break;
    }
    case 'paid':
      if (/^(y|yes|paid|yep|ha)\b/i.test(text)) b.paid = true;
      else if (/^(n|no|not|nope|yo'?q)\b/i.test(text)) b.paid = false;
      else return showStep_(chat, flow, null, '⚠️ Tap a button, or type <b>yes</b> or <b>no</b>.');
      break;

    case 'people': {
      const n = parseInt(String(text).replace(/\D/g, ''), 10);
      if (!n || n < 1 || n > 50) return showStep_(chat, flow, null, '⚠️ Type how many people pay, like <code>4</code>.');
      b.people = n;
      break;
    }

    case 'confirm':
      if (/^(save|yes|ok|y)$/i.test(text)) return saveBill_(chat, flow, null);
      return showStep_(chat, flow, null, '⚠️ Use the buttons: 💾 Save, ✏️ to change something, or ✖ Cancel.');
  }
  advance_(flow);
  showStep_(chat, flow, null);
}


// =====================================================
// BUTTONS
// =====================================================

/** callback_data: "m|<action>" for the menu, "f|<flowId>|<step>|<action>|<value>" for a bill. */
function handleBotButton_(cq) {
  if (String(cq.data || '').indexOf('g|') === 0) return handleGroupPaidButton_(cq); // paid/unpaid button on a group post
  const msg = cq.message;
  if (!msg || msg.chat.type !== 'private') return answerButton_(cq);
  const chat = { chatId: String(msg.chat.id) };

  if (!isBotGroupMember_(cq.from.id)) return answerButton_(cq, BOT_UNKNOWN_USER_TEXT);
  if (!isAuthorizedToday_(cq.from.id)) {
    answerButton_(cq, '🔐 Enter today\'s secret code first.');
    askForCode_(chat);
    return;
  }

  const parts = String(cq.data || '').split('|');
  let flow = getFlow_(chat.chatId);

  if (parts[0] === 'b') return handleBillsButton_(cq, chat, parts);

  if (parts[0] === 'm') {
    answerButton_(cq);
    removeButtons_(chat, msg.message_id);
    if (parts[1] === 'new') startFlow_(chat, flow);
    else if (parts[1] === 'bills') showBillsForUser_(chat, cq.from.id);
    else if (parts[1] === 'help') sendTelegramMessage(chat, BOT_HELP_TEXT, { html: true });
    return;
  }

  // Old button (another bill, or a step already answered) → ignore it
  if (parts[0] !== 'f' || !flow || parts[1] !== flow.id || parts[2] !== flow.step) {
    removeButtons_(chat, msg.message_id);
    return answerButton_(cq, 'This button is old. Use the newest message or /start.');
  }
  answerButton_(cq);

  const action = parts[3];
  const value = parts.slice(4).join('|');
  const b = flow.bill;
  const editId = msg.message_id;

  switch (action) {
    case 'cancel':
      discardFlow_(chat, flow);
      return editOrSend_(chat, editId, '✖ <b>Cancelled.</b> Nothing was saved.', menuKeyboard_());
    case 'back':
      goBack_(flow);
      return showStep_(chat, flow, editId);
    case 'keep':                       // back at step 1, keep the receipt already sent
      flow.step = 'amount';
      return showStep_(chat, flow, editId);
    case 'edit':
      if (BOT_STEPS.indexOf(value) < 1 || (value === 'paid' && !flow.isOwner)) return;
      flow.step = value;
      flow.editing = true;
      return showStep_(chat, flow, editId);
    case 'save':
      return saveBill_(chat, flow, editId);
    case 'ok':
      if (flow.step === 'amount') b.amount = Number(value);
      else if (flow.step === 'date') b.date = value;
      else if (flow.step === 'title') b.title = flow.titles[Number(value)];
      else if (flow.step === 'paid') b.paid = value === 'y';
      else if (flow.step === 'people') b.people = Number(value);
      advance_(flow);
      return showStep_(chat, flow, editId);
  }
}


// =====================================================
// DAILY SECRET CODE
//   Code = today's date (America/New_York) + BOT_CODE_SUFFIX (Script Property).
//   Only the digits count, so with suffix 9284 on Nov 9, 2026 all of these work:
//     11/09/9284   1109/9284   11 09 9284   11/09/2026/9284   110926 9284
//   Correct code → unlocked until midnight. 5 wrong tries → locked until tomorrow.
// =====================================================

const BOT_CODE_MAX_TRIES = 5;

/** Verified once = allowed until the owner sets Access to "No" in the "Bot users" tab. */
function isAuthorizedToday_(userId) {
  return getBotUserAccess_(userId) === 'yes';
}

// ---------- BOT USERS (sheet tab "Bot users") ----------
const BOT_USERS_TAB = 'Bot users';
const BOT_USERS_HEADERS = ['User ID', 'Name', 'Username', 'Verified on', 'Access'];
const BOT_USERS_CACHE_SECONDS = 60; // a change in the sheet takes effect within a minute

/** The "Bot users" tab – created (with headers and a Yes/No dropdown) the first time it is needed. */
function getBotUsersSheet_() {
  const ss = getMainSpreadsheet_(false);
  if (!ss) throw new Error('Expense spreadsheet not found');
  let sheet = ss.getSheetByName(BOT_USERS_TAB);
  if (sheet) return sheet;
  sheet = ss.insertSheet(BOT_USERS_TAB);
  sheet.getRange(1, 1, 1, BOT_USERS_HEADERS.length).setValues([BOT_USERS_HEADERS])
    .setFontWeight('bold').setBackground('#e8eaed');
  sheet.setFrozenRows(1);
  sheet.getRange('A:A').setNumberFormat('@');                        // IDs as text
  sheet.getRange('E2:E1000').setDataValidation(
    SpreadsheetApp.newDataValidation().requireValueInList(['Yes', 'No'], true).build());
  sheet.setColumnWidths(1, 5, 150);
  sheet.getRange('G1').setValue('Set Access to "No" to take away someone\'s use of the bot (works within a minute). "Yes" gives it back.')
    .setFontColor('#5f6368');
  return sheet;
}

/** { userId: 'yes' | 'no' } read from the sheet (cached briefly). */
function getBotUsersMap_() {
  const cache = CacheService.getScriptCache();
  const hit = cache.get('BOTUSERS_MAP');
  if (hit) return JSON.parse(hit);
  const map = {};
  try {
    const sheet = getBotUsersSheet_();
    const last = sheet.getLastRow();
    if (last >= 2) {
      sheet.getRange(2, 1, last - 1, BOT_USERS_HEADERS.length).getValues().forEach(r => {
        const id = String(r[0]).trim();
        if (id) map[id] = String(r[4]).trim().toLowerCase() === 'yes' ? 'yes' : 'no';
      });
    }
  } catch (e) {
    Logger.log('Bot users read error: ' + (e.stack || e));
  }
  cache.put('BOTUSERS_MAP', JSON.stringify(map), BOT_USERS_CACHE_SECONDS);
  return map;
}

/** 'yes' = allowed, 'no' = access removed by the owner, '' = never verified. */
function getBotUserAccess_(userId) {
  return getBotUsersMap_()[String(userId)] || '';
}

/** Adds (or updates) the person in "Bot users" with Access = Yes. */
function recordBotUser_(from) {
  const sheet = getBotUsersSheet_();
  const id = String(from.id);
  const name = [from.first_name, from.last_name].filter(Boolean).join(' ');
  const values = [id, name, from.username ? '@' + from.username : '', new Date(), 'Yes'];
  const last = sheet.getLastRow();
  const ids = last >= 2 ? sheet.getRange(2, 1, last - 1, 1).getValues().map(r => String(r[0]).trim()) : [];
  const i = ids.indexOf(id);
  const row = i === -1 ? Math.max(last, 1) + 1 : i + 2;
  sheet.getRange(row, 1, 1, values.length).setValues([values]);
  sheet.getRange(row, 4).setNumberFormat('mm/dd/yyyy h:mm am/pm');
  CacheService.getScriptCache().remove('BOTUSERS_MAP');
  Logger.log('Bot user verified: ' + id + ' ' + name);
}

// ---------- NIGHTLY GROUP → "Bot users" SYNC (~10 PM) ----------
//   Telegram does not let a bot download the full member list of a group.
//   So the bot remembers every person it sees in the group (messages, people
//   joining, group admins). Every night it checks each one is still in the
//   group and adds new people to "Bot users" with Access = Yes.
//   People already in the sheet are not changed (a "No" stays "No").

const GROUP_PEOPLE_KEY = 'GROUP_SEEN_PEOPLE';   // Script Property: { id: { name, username } }

/** Called for every update: remembers people seen in the group chat. */
function rememberGroupPeople_(update) {
  try {
    const people = [];
    const msg = update.message;
    if (msg && String(msg.chat.id) === GROUP_CHAT_ID) {
      if (msg.from) people.push(msg.from);
      (msg.new_chat_members || []).forEach(u => people.push(u));
    }
    const cm = update.chat_member;
    if (cm && String(cm.chat.id) === GROUP_CHAT_ID && cm.new_chat_member) people.push(cm.new_chat_member.user);
    if (people.length) saveGroupPeople_(people);
  } catch (e) {
    Logger.log('rememberGroupPeople_ error: ' + (e.stack || e));
  }
}

/** Adds/updates people in the remembered list. Writes only when something changed. */
function saveGroupPeople_(users) {
  const props = PropertiesService.getScriptProperties();
  const seen = JSON.parse(props.getProperty(GROUP_PEOPLE_KEY) || '{}');
  let changed = false;
  users.forEach(u => {
    if (!u || u.is_bot) return;
    const info = { name: [u.first_name, u.last_name].filter(Boolean).join(' '), username: u.username || '' };
    const old = seen[String(u.id)];
    if (!old || old.name !== info.name || old.username !== info.username) {
      seen[String(u.id)] = info;
      changed = true;
    }
  });
  if (changed) props.setProperty(GROUP_PEOPLE_KEY, JSON.stringify(seen));
}

/** Daily trigger (~10 PM): adds every group member who is not yet in "Bot users", with Access = Yes. */
function addGroupMembersToBotUsers() {
  // Group admins can always be listed – add them to the remembered list too
  const admins = telegramRequest_('getChatAdministrators', { chat_id: GROUP_CHAT_ID }, false);
  if (admins.ok) saveGroupPeople_(admins.result.map(m => m.user));
  else Logger.log('getChatAdministrators failed: ' + admins.description);

  const seen = JSON.parse(PropertiesService.getScriptProperties().getProperty(GROUP_PEOPLE_KEY) || '{}');
  CacheService.getScriptCache().remove('BOTUSERS_MAP');
  const fresh = getBotUsersMap_();                       // read the sheet now, not the 1-minute cache

  const now = new Date();
  const rows = [];
  Object.keys(seen).forEach(id => {
    if (fresh[id]) return;                               // already in the sheet – leave it as is
    const r = telegramRequest_('getChatMember', { chat_id: GROUP_CHAT_ID, user_id: id }, false);
    if (!r.ok) return;
    const m = r.result;
    const inGroup = m.status === 'creator' || m.status === 'administrator' || m.status === 'member' ||
                    (m.status === 'restricted' && m.is_member);
    if (!inGroup) return;
    const u = m.user;
    const name = [u.first_name, u.last_name].filter(Boolean).join(' ') || seen[id].name;
    const username = u.username || seen[id].username;
    rows.push([id, name, username ? '@' + username : '', now, 'Yes']);
  });

  if (!rows.length) {
    Logger.log('Group sync: no new people (' + Object.keys(seen).length + ' known in the group)');
    return;
  }
  const sheet = getBotUsersSheet_();
  const start = Math.max(sheet.getLastRow(), 1) + 1;
  sheet.getRange(start, 1, rows.length, rows[0].length).setValues(rows);
  sheet.getRange(start, 4, rows.length, 1).setNumberFormat('mm/dd/yyyy h:mm am/pm');
  CacheService.getScriptCache().remove('BOTUSERS_MAP');
  Logger.log('Group sync: added ' + rows.length + ' → ' + rows.map(r => r[1] + ' (' + r[0] + ')').join(', '));
}

/** Test: logs every person the bot has seen in the group so far. */
function showGroupPeople() {
  const seen = JSON.parse(PropertiesService.getScriptProperties().getProperty(GROUP_PEOPLE_KEY) || '{}');
  const ids = Object.keys(seen);
  Logger.log('People the bot has seen in the group: ' + ids.length);
  ids.forEach(id => Logger.log('  • ' + id + '  ' + seen[id].name + (seen[id].username ? '  @' + seen[id].username : '')));
}

/** Run once: runs addGroupMembersToBotUsers() every evening around 10 PM. */
function installGroupMembersTrigger() {
  deleteTriggersFor_('addGroupMembersToBotUsers');
  ScriptApp.newTrigger('addGroupMembersToBotUsers').timeBased()
    .everyDays(1).atHour(22).nearMinute(0).inTimezone(TIMEZONE).create();
  Logger.log('✅ Group → Bot users trigger installed (every day ~10 PM)');
}

function handleCodeEntry_(chat, msg, text, command, file) {
  const userId = msg.from.id;
  if (getBotUserAccess_(userId) === 'no') {
    sendTelegramMessage(chat, '⛔ Your access to this bot was removed. Please contact the group leader.');
    return;
  }
  const today = todayIso_();
  const cache = CacheService.getScriptCache();
  const failKey = 'BOTCODEFAIL_' + userId + '_' + today;
  const fails = Number(cache.get(failKey) || 0);

  if (fails >= BOT_CODE_MAX_TRIES) {
    sendTelegramMessage(chat, '⛔ Sorry, too many incorrect codes. Try again tomorrow or contact the group leader.');
    return;
  }

  // Not a code attempt (command, photo, empty) → just ask
  if (!text || command || file) {
    askForCode_(chat, file ? 'Your file was not used – send it again after the code.' : '');
    return;
  }

  // Hide the code from the chat history
  telegramRequest_('deleteMessage', { chat_id: chat.chatId, message_id: msg.message_id }, false);

  if (isValidDailyCode_(text, today)) {
    recordBotUser_(msg.from);
    cache.remove(failKey);
    showMenu_(chat, '✅ Code accepted – you are verified. You will not be asked again.');
    return;
  }

  cache.put(failKey, String(fails + 1), 6 * 60 * 60);
  const failUsersKey = 'BOTCODEFAIL_USERS_' + today;          // so resetCodeLockouts() can find them
  const failUsers = (cache.get(failUsersKey) || '').split(',').filter(Boolean);
  if (failUsers.indexOf(String(userId)) === -1) failUsers.push(String(userId));
  cache.put(failUsersKey, failUsers.join(','), 6 * 60 * 60);
  const left = BOT_CODE_MAX_TRIES - fails - 1;
  Logger.log('Wrong code from user ' + userId + ' (' + (fails + 1) + ')');
  if (left <= 0) {
    sendTelegramMessage(chat, '⛔ Sorry, your code is incorrect, and that was the last try. ' +
                              'Try again tomorrow or contact the group leader.');
  } else {
    sendTelegramMessage(chat, '❌ Sorry, your code is incorrect. ' + left + (left === 1 ? ' try' : ' tries') + ' left.\n' +
                              '🔐 Please enter today\'s secret code again:');
  }
}

function askForCode_(chat, note) {
  sendTelegramMessage(chat, (note ? note + '\n\n' : '') + '🔐 Enter today\'s secret code (you only need to do this once):');
}

/** True when the digits typed = today's date digits + the suffix. */
function isValidDailyCode_(text, today) {
  const suffix = String(PropertiesService.getScriptProperties().getProperty('BOT_CODE_SUFFIX') || '').replace(/\D/g, '');
  if (!suffix) {
    Logger.log('BOT_CODE_SUFFIX is not set in Script Properties – nobody can unlock the bot');
    return false;
  }
  const typed = String(text).replace(/\D/g, '');
  const y = today.slice(0, 4), m = today.slice(5, 7), d = today.slice(8, 10);
  const mNoZero = String(Number(m)), dNoZero = String(Number(d));
  const dateForms = [m + d, m + d + y, m + d + y.slice(2), mNoZero + dNoZero, mNoZero + dNoZero + y];
  return dateForms.some(f => typed === f + suffix);
}


// =====================================================
// BILL FLOW
// =====================================================

function newFlow_(chat) {
  return {
    isOwner: isBotOwner_(chat && chat.chatId), // only the owner gets the Paid step
    id: Utilities.getUuid().replace(/-/g, '').slice(0, 8),
    step: 'receipt',
    editing: false,
    bill: { amount: null, date: null, title: null, paid: null, people: null },
    receipt: null,          // { fileId, url }
    amounts: [], titles: [], receiptDate: null, dueDate: null, byAi: false,
    msgId: null             // last message with buttons
  };
}

function startFlow_(chat, oldFlow) {
  if (oldFlow) discardFlow_(chat, oldFlow);
  showStep_(chat, newFlow_(chat), null);
}

/** Next step – or straight back to the summary when a field was being changed. */
function advance_(flow) {
  if (flow.editing) {
    flow.editing = false;
    flow.step = 'confirm';
    return;
  }
  flow.step = BOT_STEPS[Math.min(BOT_STEPS.indexOf(flow.step) + 1, BOT_STEPS.length - 1)];
  if (flow.step === 'paid' && !flow.isOwner) { flow.bill.paid = false; flow.step = 'people'; }
}

function goBack_(flow) {
  if (flow.editing) {
    flow.editing = false;
    flow.step = 'confirm';
    return;
  }
  flow.step = BOT_STEPS[Math.max(BOT_STEPS.indexOf(flow.step) - 1, 0)];
  if (flow.step === 'paid' && !flow.isOwner) flow.step = 'title';
}

/** Reads the receipt, keeps a copy in Drive, and asks for the amount. */
function processReceipt_(chat, flow, file) {
  if (flow.msgId) removeButtons_(chat, flow.msgId);
  flow.msgId = null;
  const pending = telegramRequest_('sendMessage',
    { chat_id: chat.chatId, text: '🔎 Reading the receipt… (a few seconds)' }, false);
  const pendingId = pending.ok ? pending.result.message_id : null;

  let saved, text;
  try {
    if (file.size && file.size > BOT_MAX_FILE_BYTES) throw new Error('the file is bigger than 20 MB');
    const blob = downloadTelegramFile_(file);
    saved = getReceiptFolder_().createFile(blob);
    text = ocrImage_(blob);
  } catch (err) {
    Logger.log('Receipt error: ' + (err.stack || err));
    if (saved) trashFile_(saved.getId());
    flow.step = 'receipt';
    return showStep_(chat, flow, pendingId,
      '❌ I could not read that file (' + escapeHtml_(err.message || err) + '). Try a clearer photo.');
  }

  if (flow.receipt) trashFile_(flow.receipt.fileId);   // replaced by the new one
  flow.receipt = { fileId: saved.getId(), url: saved.getUrl() };

  const today = todayIso_();
  const ai = geminiSuggestBill_(text, today);
  const s = ai || guessBillSuggestions_(text, today);
  flow.amounts = s.amounts;
  flow.titles = s.titles;
  flow.receiptDate = s.receiptDate;
  flow.dueDate = s.dueDate;
  flow.byAi = !!ai;
  flow.bill = { amount: null, date: null, title: null, paid: null };
  flow.editing = false;
  flow.step = 'amount';

  showStep_(chat, flow, pendingId, '🧾 <b>Receipt received.</b>' + (ai ? ' 🤖 Gemini read it.' : ''));
}

/** Writes the bill to the sheet (tab of the due date's month). */
function saveBill_(chat, flow, editId) {
  const b = flow.bill;
  if (!flow.isOwner && b.paid === null) b.paid = false; // others never answer Paid
  if (b.amount === null || !b.date || !b.title || b.paid === null || !b.people) {
    flow.step = b.amount === null ? 'amount' : !b.date ? 'date' : !b.title ? 'title' : b.paid === null ? 'paid' : 'people';
    return showStep_(chat, flow, editId, '⚠️ Something is missing.');
  }

  try {
    const ss = getMainSpreadsheet_(false);
    if (!ss) throw new Error('expense spreadsheet not found – run setup()');

    const p = b.date.split('-').map(Number);
    const sheet = getMonthTab_(ss, p[0], p[1] - 1);
    const row = writeExpenseRow_(sheet,
      [b.title, b.amount, new Date(p[0], p[1] - 1, p[2], 12), b.paid ? 'Yes' : 'No']);

    if (flow.receipt) {
      // Bill title links to the receipt; the receipt file gets a readable name
      sheet.getRange(row, COL.NAME).setRichTextValue(
        SpreadsheetApp.newRichTextValue().setText(b.title).setLinkUrl(flow.receipt.url).build());
      try {
        const f = DriveApp.getFileById(flow.receipt.fileId);
        const ext = (f.getName().match(/\.[a-z0-9]+$/i) || [''])[0];
        f.setName(b.date + ' ' + b.title.replace(/[\\\/:*?"<>|]/g, '') + ' ' + b.amount.toFixed(2) + ext);
      } catch (e) { /* renaming is only cosmetic */ }
    }
    SpreadsheetApp.flush();
    Logger.log('Bot saved ' + b.title + ' ' + formatUsd_(b.amount) + ' due ' + b.date + ' → ' + sheet.getName() + ' row ' + row);

    const groupOk = postBillToGroup_(b, sheet, row, chat.chatId); // private chat id = the user who added it
    flow.receipt = null;   // now belongs to the saved row – don't trash it
    clearFlow_(chat.chatId);

    editOrSend_(chat, editId,
      '✅ <b>Saved!</b>\n\n' + billSummary_(b, true) + '\n\n📄 Added to <b>' + sheet.getName() + '</b>.' + (groupOk ? '\n📣 Sent to the group.' : '\n⚠️ Could not post to the group – check the logs.'),
      { inline_keyboard: [
        [btn_('➕ New bill', 'm|new')],
        [{ text: '📄 Open sheet', url: tabUrl_(sheet) }]
      ] });
  } catch (err) {
    Logger.log('Save error: ' + (err.stack || err));
    showStep_(chat, flow, editId, '❌ Not saved: ' + escapeHtml_(err.message || err) + '. Tap 💾 Save to try again.');
  }
}

/** Forgets the bill in progress and trashes its unsaved receipt. */
function discardFlow_(chat, flow) {
  if (flow.receipt) trashFile_(flow.receipt.fileId);
  if (flow.msgId) removeButtons_(chat, flow.msgId);
  clearFlow_(chat.chatId);
}


// =====================================================
// SCREENS (text + buttons for each step)
// =====================================================

/**
 * Shows the current step. editId = the message to replace (button press);
 * otherwise a new message is sent and the old one loses its buttons.
 */
function showStep_(chat, flow, editId, notice) {
  const view = buildStepView_(flow);
  const text = (notice ? notice + '\n\n' : '') + view.text;

  if (!editId && flow.msgId) removeButtons_(chat, flow.msgId);
  flow.msgId = editOrSend_(chat, editId, text, view.keyboard);
  saveFlow_(chat.chatId, flow);
}

function buildStepView_(flow) {
  const b = flow.bill;
  const rows = [];
  const cb = (action, value) => ['f', flow.id, flow.step, action, value === undefined ? '' : value].join('|');
  const nav = [btn_('⬅️ Back', cb('back')), btn_('✖ Cancel', cb('cancel'))];
  let text;

  switch (flow.step) {
    case 'receipt':
      text = '🧾 <b>New bill · step 1 of 6</b>\n' +
             'Send me a <b>photo or PDF of the receipt</b>\n' +
             '(store, gas station, bill, Zelle screenshot, check, bank statement).';
      if (flow.receipt) {
        text += '\n\nOr keep the receipt you already sent.';
        rows.push([btn_('➡️ Keep the same receipt', cb('keep'))]);
      }
      rows.push([btn_('✖ Cancel', cb('cancel'))]);
      break;

    case 'amount': {
      const list = flow.amounts.slice();
      if (b.amount !== null && list.indexOf(b.amount) === -1) list.unshift(b.amount);
      text = '💵 <b>Amount · step 2 of 6</b>\n';
      if (list.length) {
        text += 'Is the amount <b>' + formatUsd_(list[0]) + '</b>?\n';
        if (list.length > 1) text += 'Other amounts on the receipt are below.\n';
        text += '\nTap the right one, or <b>type</b> the correct amount (e.g. <code>120</code> or <code>119.99</code>).';
        rows.push([btn_('✅ Yes, ' + formatUsd_(list[0]), cb('ok', list[0].toFixed(2)))]);
        const others = list.slice(1, 4).map(a => btn_(formatUsd_(a), cb('ok', a.toFixed(2))));
        if (others.length) rows.push(others);
      } else {
        text += 'I could not find the amount on the receipt.\n<b>Type</b> it (e.g. <code>120</code> or <code>119.99</code>).';
      }
      text += '\n\nYou can also send a clearer photo.';
      rows.push(nav);
      break;
    }

    case 'date': {
      const today = todayIso_();
      const options = [];
      const add = (iso, label) => {
        if (iso && !options.some(o => o.iso === iso)) options.push({ iso: iso, label: label });
      };
      add(b.date, '• ' + shortDate_(b.date) + ' (current)');
      add(flow.dueDate, '📌 ' + shortDate_(flow.dueDate) + ' (due date on bill)');
      add(flow.receiptDate, '🧾 ' + shortDate_(flow.receiptDate) + ' (receipt date)');
      add(today, 'Today ' + shortDate_(today));
      add(addDaysIso_(today, 1), 'Tomorrow ' + shortDate_(addDaysIso_(today, 1)));
      add(addDaysIso_(today, 7), 'In 7 days ' + shortDate_(addDaysIso_(today, 7)));
      add(endOfMonthIso_(today), 'End of month ' + shortDate_(endOfMonthIso_(today)));

      text = '📅 <b>Due date · step 3 of 6</b>\n' +
             'When is it due? (Already paid? Pick the day you paid.)\n\n' +
             'Tap a date or <b>type</b> one, e.g. <code>11/20</code> or <code>11/20/2026</code>.';
      for (let i = 0; i < options.length; i += 2) {
        rows.push(options.slice(i, i + 2).map(o => btn_(o.label, cb('ok', o.iso))));
      }
      rows.push(nav);
      break;
    }

    case 'title': {
      if (b.title && flow.titles.indexOf(b.title) === -1) flow.titles.unshift(b.title);
      text = '🏷 <b>Title · step 4 of 6</b>\n';
      if (flow.titles.length) {
        text += 'Suggested: <b>' + escapeHtml_(flow.titles[0]) + '</b>\n\nTap one, or <b>type</b> your own title.';
        flow.titles.slice(0, 4).forEach((t, i) =>
          rows.push([btn_((i === 0 ? '✅ ' : '') + t.slice(0, 50), cb('ok', i))]));
      } else {
        text += '<b>Type</b> a title, e.g. <code>Costco groceries</code>.';
      }
      rows.push(nav);
      break;
    }

    case 'paid':
      text = '💳 <b>Already paid? · step 5 of 6</b>\n' +
             'Not yet = you get a reminder before the due date (' + shortDate_(b.date) + ').';
      rows.push([btn_('✅ Yes, it is paid', cb('ok', 'y'))]);
      rows.push([btn_('⏰ Not yet – remind me', cb('ok', 'n'))]);
      rows.push(nav);
      break;

    case 'people': {
      text = '👥 <b>How many people pay? · step 6 of 6</b>\n' +
        'Total <b>' + formatUsd_(b.amount) + '</b> – I will split it and send each share to the group.\n' +
        'Tap a number or <b>type</b> it.';
      const opt = n => btn_(n + ' → ' + formatUsd_(perPersonAmount_({ amount: b.amount, people: n })), cb('ok', n));
      rows.push([opt(1), opt(2), opt(3)]);
      rows.push([opt(4), opt(5), opt(6)]);
      rows.push(nav);
      break;
    }

    case 'confirm':
      text = '📋 <b>Please check the bill</b>\n\n' + billSummary_(b, !!flow.receipt) +
             '\n\nAll correct? Tap <b>💾 Save</b>.';
      rows.push([btn_('💾 Save', cb('save'))]);
      rows.push([btn_('✏️ Amount', cb('edit', 'amount')), btn_('✏️ Due date', cb('edit', 'date'))]);
      rows.push([btn_('✏️ Title', cb('edit', 'title'))].concat(flow.isOwner ? [btn_('✏️ Paid', cb('edit', 'paid'))] : []));
      rows.push([btn_('👥 People', cb('edit', 'people'))]);
      rows.push([btn_('🧾 Change receipt', cb('edit', 'receipt'))]);
      rows.push(nav);
      break;
  }
  return { text: text, keyboard: { inline_keyboard: rows } };
}

function billSummary_(b, hasReceipt) {
  return '🏷 Title: <b>' + escapeHtml_(b.title) + '</b>\n' +
         '💵 Amount: <b>' + formatUsd_(b.amount) + '</b>\n' +
         '📅 Due date: <b>' + longDate_(b.date) + '</b>\n' +
         '💳 Paid: <b>' + (b.paid ? 'Yes' : 'No – you\'ll get a reminder') + '</b>' +
         (b.people ? '\n👥 Split: <b>' + b.people + (b.people === 1 ? ' person' : ' people') + ' · ' + formatUsd_(perPersonAmount_(b)) + ' each</b>' : '') + (hasReceipt ? '\n🧾 Receipt: attached' : '');
}

/** Each person's share, rounded UP to the cent so the total is always covered. */
function perPersonAmount_(b) {
  return Math.ceil(Math.round(b.amount * 100) / (b.people || 1)) / 100;
}

/** Group message text for a bill (also used when the owner flips paid/unpaid). */
function groupBillText_(b) {
  const people = b.people || 1;
  let text = '🧾 <b>New bill</b> ' + (EXPENSES.hashtag || '') + '\n\n' +
    '🏷 <b>' + escapeHtml_(b.title) + '</b>\n' +
    '💵 Total: <b>' + formatUsd_(b.amount) + '</b>\n' +
    '📅 Due: <b>' + (b.date ? longDate_(b.date) : '—') + '</b>\n' +
    '💳 Paid: <b>' + (b.paid ? '✅ Yes' : '⏳ Not yet') + '</b>\n\n';
  text += people > 1
    ? '👥 Split between <b>' + people + ' people</b>\n💰 You guys need to pay <b>' + formatUsd_(perPersonAmount_(b)) + '</b> each.'
    : '👤 One person pays the full <b>' + formatUsd_(b.amount) + '</b>.';
  return text;
}

/** One button under the group post. Only the person who added the bill (or the bot owner) can use it. */
function groupBillKeyboard_(b, sheetName, row, creatorId) {
  const data = ['g', sheetName, row, b.people || 1, b.paid ? 'n' : 'y', creatorId || ''].join('|');
  return { inline_keyboard: [[btn_(b.paid ? '↩️ Mark unpaid' : '✅ Mark paid', data)]] };
}

/** Posts the saved bill to the group (EXPENSES.destinations) with each person's share. */
function postBillToGroup_(b, sheet, row, creatorId) {
  let ok = true;
  (EXPENSES.destinations || []).forEach(dest => {
    try {
      const r = telegramRequest_('sendMessage', withTopic_(dest, {
        chat_id: String(dest.chatId), text: groupBillText_(b), parse_mode: 'HTML',
        disable_web_page_preview: true, reply_markup: groupBillKeyboard_(b, sheet.getName(), row, creatorId)
      }), false);
      if (!r.ok) { ok = false; Logger.log('Group post failed: ' + r.description); }
      else {
        // Remember the post so sheet edits and /bills can update it later
        PropertiesService.getScriptProperties().setProperty('GPOST_' + sheet.getName() + '_' + row, JSON.stringify({
          chatId: String(dest.chatId), msgId: r.result.message_id, people: b.people || 1, creator: creatorId || ''
        }));
      }
    } catch (e) {
      ok = false;
      Logger.log('Group post error: ' + (e.stack || e));
    }
  });
  return ok;
}

// ---------- OWNER: paid / unpaid ----------

function isBotOwner_(userId) {
  const owner = PropertiesService.getScriptProperties().getProperty('BOT_OWNER_ID');
  return !!owner && userId !== undefined && userId !== null && String(userId) === String(owner);
}

/** /owner – the first person to send it becomes the owner (Script Property BOT_OWNER_ID). */
function claimOwner_(chat, userId) {
  const props = PropertiesService.getScriptProperties();
  const owner = props.getProperty('BOT_OWNER_ID');
  if (!owner) {
    props.setProperty('BOT_OWNER_ID', String(userId));
    sendTelegramMessage(chat, '👑 <b>You are now the owner.</b>\nOnly you answer "Already paid?" and only you can mark bills paid or unpaid.\nSend /bills to see them.', { html: true });
  } else if (String(owner) === String(userId)) {
    sendTelegramMessage(chat, '👑 You are the owner. Send /bills to mark bills paid or unpaid.');
  } else {
    sendTelegramMessage(chat, '🔒 The owner is already set.');
  }
}

/** Writes Yes/No into the Paid column. Returns the bill as it is in the sheet. */
function setBillPaid_(sheetName, row, paid) {
  const ss = getMainSpreadsheet_(false);
  const sheet = ss && ss.getSheetByName(sheetName);
  if (!sheet) throw new Error('Sheet tab ' + sheetName + ' not found');
  const r = sheet.getRange(row, 1, 1, COLUMN_COUNT).getValues()[0];
  const title = String(r[COL.NAME - 1]).trim();
  if (!title) throw new Error('That bill is no longer in the sheet');
  sheet.getRange(row, COL.PAID).setValue(paid ? 'Yes' : 'No');
  SpreadsheetApp.flush();
  const due = r[COL.DUE - 1] instanceof Date ? r[COL.DUE - 1] : null;
  Logger.log('Owner marked ' + title + ' (' + sheetName + ' row ' + row + ') ' + (paid ? 'paid' : 'unpaid'));
  return { title: title, amount: Number(r[COL.AMOUNT - 1]) || 0, due: due, paid: paid };
}

/** Button on a group post: "g|<tab>|<row>|<people>|y/n|<creatorId>". */
function handleGroupPaidButton_(cq) {
  const p = String(cq.data).split('|');
  const fromId = String(cq.from && cq.from.id);
  const isCreator = !p[5] || fromId === p[5]; // posts from before Nov 10 don't know who added them → anyone
  if (!isCreator && !isBotOwner_(fromId)) {
    return answerButton_(cq, '🔒 Only the person who added this bill can mark it paid or unpaid.');
  }
  const paid = p[4] === 'y';
  let r;
  try {
    r = setBillPaid_(p[1], Number(p[2]), paid);
  } catch (e) {
    return answerButton_(cq, '❌ ' + (e.message || e));
  }
  telegramRequest_('answerCallbackQuery',
    { callback_query_id: cq.id, text: paid ? '✅ Marked paid' : '↩️ Marked unpaid' }, false);
  const b = {
    title: r.title, amount: r.amount, paid: paid, people: Number(p[3]) || 1,
    date: r.due ? Utilities.formatDate(r.due, TIMEZONE, 'yyyy-MM-dd') : null
  };
  if (cq.message) {
    telegramRequest_('editMessageText', {
      chat_id: cq.message.chat.id, message_id: cq.message.message_id, text: groupBillText_(b),
      parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: groupBillKeyboard_(b, p[1], p[2], p[5])
    }, false);
  }
}


/** Re-draws the group post of a sheet row from what the sheet says now. Returns true if a post was updated. */
function syncGroupPost_(tabName, row) {
  const raw = PropertiesService.getScriptProperties().getProperty('GPOST_' + tabName + '_' + row);
  if (!raw) return false;                       // no group post known for this row
  const info = JSON.parse(raw);
  const ss = getMainSpreadsheet_(false);
  const sheet = ss && ss.getSheetByName(tabName);
  if (!sheet) return false;
  const r = sheet.getRange(row, 1, 1, COLUMN_COUNT).getValues()[0];
  const title = String(r[COL.NAME - 1]).trim();
  if (!title) return false;
  const due = r[COL.DUE - 1] instanceof Date ? r[COL.DUE - 1] : null;
  const b = {
    title: title, amount: Number(r[COL.AMOUNT - 1]) || 0, people: info.people || 1,
    paid: String(r[COL.PAID - 1]).trim().toLowerCase() === 'yes',
    date: due ? Utilities.formatDate(due, TIMEZONE, 'yyyy-MM-dd') : null
  };
  const res = telegramRequest_('editMessageText', {
    chat_id: info.chatId, message_id: info.msgId, text: groupBillText_(b), parse_mode: 'HTML',
    disable_web_page_preview: true, reply_markup: groupBillKeyboard_(b, tabName, row, info.creator)
  }, false);
  return !!res.ok;
}

/**
 * Spreadsheet edit trigger: when the Paid column is changed by hand in the sheet,
 * the matching group post is updated too. Installed by installSheetSyncTrigger().
 */
function syncPaidFromSheet(e) {
  try {
    if (!e || !e.range) return;
    const range = e.range;
    if (COL.PAID < range.getColumn() || COL.PAID > range.getLastColumn()) return;  // not the Paid column
    const sheet = range.getSheet();
    if (sheet.getName().indexOf(EXPENSES.tabNamePrefix) !== 0) return;          // not a month tab
    for (let row = range.getRow(); row <= range.getLastRow(); row++) {
      if (syncGroupPost_(sheet.getName(), row)) Logger.log('Sheet edit → group post updated: ' + sheet.getName() + ' row ' + row);
    }
  } catch (err) {
    Logger.log('syncPaidFromSheet error: ' + (err.stack || err));
  }
}

/** Run once: makes manual Paid edits in the expense sheet update the group posts. */
function installSheetSyncTrigger() {
  const ss = getMainSpreadsheet_(false);
  if (!ss) throw new Error('Expense spreadsheet not found');
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'syncPaidFromSheet')
    .forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('syncPaidFromSheet').forSpreadsheet(ss).onEdit().create();
  Logger.log('✅ Sheet sync installed for "' + ss.getName() + '"');
}


// ---------- BILLS LIST (button "💳 Bills", /bills, month-end post) ----------

/** Everyone: this month's bills with totals. The owner also gets the paid/unpaid switches. */
function showBillsForUser_(chat, userId) {
  const now = new Date();
  const y = Number(Utilities.formatDate(now, TIMEZONE, 'yyyy'));
  const mo = Number(Utilities.formatDate(now, TIMEZONE, 'MM')) - 1;
  try {
    sendTelegramMessage(chat, buildMonthBillsText_(y, mo, '💳 <b>Bills this month</b>'), { html: true });
  } catch (e) {
    Logger.log('Bills list error: ' + (e.stack || e));
    sendTelegramMessage(chat, '❌ Could not read the bills: ' + (e.message || e));
    return;
  }
  if (isBotOwner_(userId)) showBillsList_(chat, null);
}

/** All bills of one month tab, sorted by due date, with total / paid / unpaid. month: 0–11. */
function buildMonthBillsText_(year, month, heading) {
  const ss = getMainSpreadsheet_(false);
  if (!ss) throw new Error('Expense spreadsheet not found');
  const monthName = Utilities.formatDate(new Date(year, month, 15), TIMEZONE, 'MMMM yyyy');
  const sheet = ss.getSheetByName(monthTabName_(ss, year, month));
  const bills = sheet ? readExpenses_(sheet).filter(e => e.name) : [];
  const head = heading + ' – ' + monthName + ' ' + (EXPENSES.hashtag || '');
  if (!bills.length) return head + '\n\nNo bills yet.';

  bills.sort((a, b) => (a.due ? a.due.getTime() : 0) - (b.due ? b.due.getTime() : 0));
  let total = 0, paid = 0;
  const lines = bills.map(e => {
    const amt = Number(e.amount) || 0;
    total += amt;
    if (e.paid) paid += amt;
    return (e.paid ? '✅ ' : '⏳ ') + (e.due ? Utilities.formatDate(e.due, TIMEZONE, 'MM/dd') + ' · ' : '') +
      escapeHtml_(e.name) + ' · <b>' + formatUsd_(amt) + '</b>';
  });
  const unpaidCount = bills.filter(e => !e.paid).length;
  return head + '\n\n' + lines.join('\n') + '\n\n' +
    '💵 Total: <b>' + formatUsd_(total) + '</b> (' + bills.length + ' bills)\n' +
    '✅ Paid: <b>' + formatUsd_(paid) + '</b>\n' +
    '⏳ Unpaid: <b>' + formatUsd_(total - paid) + '</b> (' + unpaidCount + ')';
}

/**
 * Daily trigger (~11:40 PM). On the last day of the month it posts the whole month's bills to the group.
 * Installed by installMonthEndTrigger().
 */
function sendMonthEndBills() {
  const now = new Date();
  const tomorrow = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  if (Utilities.formatDate(tomorrow, TIMEZONE, 'dd') !== '01') {
    Logger.log('Not the last day of the month – nothing sent');
    return;
  }
  const y = Number(Utilities.formatDate(now, TIMEZONE, 'yyyy'));
  const mo = Number(Utilities.formatDate(now, TIMEZONE, 'MM')) - 1;
  const text = buildMonthBillsText_(y, mo, '🗓 <b>End of month – all bills</b>');
  (EXPENSES.destinations || []).forEach(dest => sendTelegramMessage(dest, text, { html: true }));
  Logger.log('Month-end bills sent');
}

/** Run once: sends the month's bill list to the group every last day of the month, ~11:40 PM. */
function installMonthEndTrigger() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'sendMonthEndBills')
    .forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('sendMonthEndBills').timeBased()
    .everyDays(1).atHour(23).nearMinute(40).inTimezone(TIMEZONE).create();
  Logger.log('✅ Month-end bills trigger installed (every day ~11:40 PM, sends only on the last day)');
}

/** Test: logs this month's bill list (nothing is sent). */
function testMonthEndBills() {
  const now = new Date();
  const text = buildMonthBillsText_(Number(Utilities.formatDate(now, TIMEZONE, 'yyyy')),
    Number(Utilities.formatDate(now, TIMEZONE, 'MM')) - 1, '🗓 <b>End of month – all bills</b>');
  Logger.log(text);
}

/** /bills list buttons in the owner's private chat: "b|<tab>|<row>|y/n" or "b|refresh". */
function handleBillsButton_(cq, chat, parts) {
  if (!isBotOwner_(cq.from && cq.from.id)) return answerButton_(cq, '🔒 Only the owner can change paid/unpaid.');
  if (parts[1] === 'refresh') {
    answerButton_(cq);
    return showBillsList_(chat, cq.message.message_id);
  }
  const paid = parts[3] === 'y';
  let note;
  try {
    const r = setBillPaid_(parts[1], Number(parts[2]), paid);
    syncGroupPost_(parts[1], Number(parts[2]));
    note = (paid ? '✅ <b>' : '⬜ <b>') + escapeHtml_(r.title) + '</b> marked ' + (paid ? 'paid' : 'unpaid') + '.';
  } catch (e) {
    return answerButton_(cq, '❌ ' + (e.message || e));
  }
  answerButton_(cq);
  showBillsList_(chat, cq.message.message_id, note);
}

/** Bills from this month's and last month's tabs – unpaid first. Tap one to flip it. */
function showBillsList_(chat, editId, notice) {
  const ss = getMainSpreadsheet_(false);
  if (!ss) return sendTelegramMessage(chat, '❌ Expense spreadsheet not found.');
  const key = s => { const n = s.getName().slice(EXPENSES.tabNamePrefix.length).split('_'); return Number(n[1]) * 100 + Number(n[0]); };
  const tabs = getMonthTabs_(ss).sort((a, b) => key(b) - key(a)).slice(0, 2);

  const bills = [];
  tabs.forEach(sheet => readExpenses_(sheet).forEach(e => {
    if (e.name) bills.push({ tab: sheet.getName(), row: e.row, name: e.name, amount: Number(e.amount) || 0, due: e.due, paid: e.paid });
  }));
  bills.sort((a, b) => (a.paid - b.paid) || ((a.due ? a.due.getTime() : 0) - (b.due ? b.due.getTime() : 0)));

  const shown = bills.slice(0, 20);
  const rows = shown.map(x => [btn_(
    (x.paid ? '✅ ' : '⬜ ') + x.name.slice(0, 28) + ' · ' + formatUsd_(x.amount) +
      (x.due ? ' · ' + Utilities.formatDate(x.due, TIMEZONE, 'MM/dd') : ''),
    ['b', x.tab, x.row, x.paid ? 'n' : 'y'].join('|'))]);
  rows.push([btn_('🔄 Refresh', 'b|refresh')]);

  const unpaid = bills.filter(x => !x.paid).length;
  const text = (notice ? notice + '\n\n' : '') +
    '💳 <b>Bills – this month and last</b>\n' +
    unpaid + ' unpaid of ' + bills.length + '.\n' +
    'Tap a bill to switch it between ✅ paid and ⬜ unpaid.' +
    (bills.length > shown.length ? '\n(Showing ' + shown.length + ', unpaid first.)' : '');
  editOrSend_(chat, editId, text, { inline_keyboard: rows });
}

function showMenu_(chat, title) {
  sendTelegramMessage(chat, title, { html: true });   // plain greeting
  telegramRequest_('sendMessage', {
    chat_id: chat.chatId, text: 'Choose an option:', reply_markup: menuKeyboard_()
  }, false);
}

function menuKeyboard_() {
  const rows = [[btn_('➕ New bill', 'm|new'), btn_('💳 Bills', 'm|bills')]];
  const second = [btn_('❓ Help', 'm|help')];
  try {
    const ss = getMainSpreadsheet_(false);
    if (ss) second.unshift({ text: '📄 Open sheet', url: ss.getUrl() });
  } catch (e) { /* no sheet yet */ }
  rows.push(second);
  return { inline_keyboard: rows };
}


// =====================================================
// RECEIPT READING – suggestions for amount, title and dates
// =====================================================

/**
 * Gemini reads the OCR text. Returns {amounts, titles, receiptDate, dueDate} or null (no key / failed).
 */
function geminiSuggestBill_(ocrText, today) {
  const props = PropertiesService.getScriptProperties();
  const key = props.getProperty('GEMINI_API_KEY');
  if (!key || !String(ocrText).trim()) return null;
  const model = props.getProperty('GEMINI_MODEL') || 'gemini-flash-latest';

  const prompt =
    'Today is ' + today + '. Below is OCR text from a photo or PDF someone sent to log a bill/expense.\n' +
    'It can be a store or gas station receipt, a utility or other bill, a Zelle transfer, a bank check, or a bank statement.\n' +
    'Return JSON only:\n' +
    '{"amounts": [numbers], "titles": [strings], "receipt_date": "yyyy-MM-dd" or null, "due_date": "yyyy-MM-dd" or null}\n' +
    'Rules:\n' +
    '- amounts: the amount this person pays FIRST. Receipt = final TOTAL paid (not subtotal, tax, savings or change). ' +
    'Bill = amount due / total due. Zelle or check = the amount. Then up to 2 other amounts printed on it ' +
    'that could be the right one (e.g. subtotal, minimum payment). Max 3, US dollars, no duplicates.\n' +
    '- titles: up to 3 short titles (2–4 words), best first, e.g. "Costco groceries", "Shell gas", ' +
    '"Zelle to John Smith", "Duquesne Light electric", "Check #1043 rent".\n' +
    '- receipt_date: the purchase/statement/transfer date printed on it, else null.\n' +
    '- due_date: the payment due date printed on a bill, else null.\n' +
    '\nOCR text:\n"""\n' + String(ocrText).slice(0, 30000) + '\n"""';

  try {
    const response = UrlFetchApp.fetch(
      'https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent', {
        method: 'post',
        contentType: 'application/json',
        headers: { 'x-goog-api-key': key },
        muteHttpExceptions: true,
        payload: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { responseMimeType: 'application/json', temperature: 0 }
        })
      });
    if (response.getResponseCode() !== 200) {
      Logger.log('Gemini HTTP ' + response.getResponseCode() + ': ' + response.getContentText().slice(0, 500));
      return null;
    }
    const a = JSON.parse(JSON.parse(response.getContentText()).candidates[0].content.parts[0].text);
    return {
      amounts: cleanAmounts_(a.amounts),
      titles: cleanTitles_(a.titles),
      receiptDate: cleanIsoDate_(a.receipt_date, today),
      dueDate: cleanIsoDate_(a.due_date, today)
    };
  } catch (err) {
    Logger.log('Gemini failed: ' + (err.stack || err));
    return null;
  }
}

/**
 * Without Gemini: amounts from TOTAL / AMOUNT DUE lines → "Amount" label (Zelle) → biggest $ numbers.
 * Title: Zelle "To" name or the first words (store name). Date: first MM/DD/YY(YY).
 */
function guessBillSuggestions_(text, today) {
  const lines = String(text).split('\n').map(s => s.trim()).filter(Boolean);
  const MONEY = /\$?\s?((?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2})\b/g;
  const moneyIn = s => (String(s).match(MONEY) || []).map(m => Number(m.replace(/[$,\s]/g, '')));

  const found = [];
  lines.forEach((line, i) => {
    const isTotal = /\b(total|amount due|balance due|total due|new balance)\b/i.test(line) &&
                    !/sub\s*-?\s*total|total\s+(savings|saved|items|number|tax)/i.test(line);
    if (isTotal) found.push.apply(found, moneyIn(line).concat(moneyIn(lines[i + 1] || '')).slice(0, 1));
  });
  const labeled = parsePaymentText_(text);   // Ocr.gs: "Amount", "To", "Confirmation"
  if (labeled.amount !== null) found.push(labeled.amount);
  found.sort((x, y) => y - x);               // the grand total is normally the biggest "total"
  const rest = moneyIn(text).sort((x, y) => y - x);

  const titles = [];
  if (labeled.to) titles.push('Zelle to ' + labeled.to);
  const firstWords = lines.find(l => /[a-z]{3,}/i.test(l));
  if (firstWords) titles.push(firstWords.slice(0, 60));

  const dm = String(text).match(/\b(\d{1,2})[\/-](\d{1,2})[\/-](\d{4}|\d{2})\b/);
  return {
    amounts: cleanAmounts_(found.concat(rest)),
    titles: cleanTitles_(titles),
    receiptDate: dm ? makeIsoDate_(dm[1], dm[2], dm[3], today) : null,
    dueDate: null
  };
}

function cleanAmounts_(list) {
  const out = [];
  (Array.isArray(list) ? list : []).forEach(v => {
    const n = Math.round(Number(String(v).replace(/[$,\s]/g, '')) * 100) / 100;
    if (isFinite(n) && n > 0 && n < 10000000 && out.indexOf(n) === -1) out.push(n);
  });
  return out.slice(0, 3);
}

function cleanTitles_(list) {
  const out = [];
  (Array.isArray(list) ? list : []).forEach(t => {
    const s = String(t || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    if (s.length >= 2 && out.indexOf(s) === -1) out.push(s);
  });
  return out.slice(0, 3);
}

function cleanIsoDate_(v, today) {
  const m = String(v || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? makeIsoDate_(m[2], m[3], m[1], today) : null;
}


// =====================================================
// INPUT PARSING
// =====================================================

/** "120", "$1,200.50", "119,99" → number, or null. */
function parseAmountInput_(text) {
  let s = String(text).replace(/[$\s]|usd|dollars?/gi, '');
  if (/^\d+,\d{1,2}$/.test(s)) s = s.replace(',', '.');        // 119,99 → 119.99
  if (!/^(\d{1,3}(,\d{3})+|\d+)(\.\d{1,2})?$/.test(s)) return null;
  const n = Math.round(Number(s.replace(/,/g, '')) * 100) / 100;
  return n > 0 && n < 10000000 ? n : null;
}

/** "today", "tomorrow", "11/20", "11/20/26", "2026-11-20" → 'yyyy-MM-dd', or null. */
function parseDateInput_(text, today) {
  const s = String(text).trim().toLowerCase();
  if (s === 'today') return today;
  if (s === 'tomorrow') return addDaysIso_(today, 1);
  if (s === 'yesterday') return addDaysIso_(today, -1);
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m) return makeIsoDate_(m[2], m[3], m[1], today);
  m = s.match(/^(\d{1,2})[\/.-](\d{1,2})(?:[\/.-](\d{4}|\d{2}))?$/);
  return m ? makeIsoDate_(m[1], m[2], m[3], today) : null;
}

/** MM, DD, optional YY/YYYY → 'yyyy-MM-dd', or null if that day doesn't exist. */
function makeIsoDate_(mm, dd, yy, today) {
  const month = Number(mm);
  const day = Number(dd);
  let year = yy ? Number(yy) : Number(today.slice(0, 4));
  if (yy && String(yy).length === 2) year += 2000;
  if (month < 1 || month > 12 || day < 1 || year < 2000 || year > 2100) return null;
  if (day > new Date(Date.UTC(year, month, 0)).getUTCDate()) return null;
  return year + '-' + String(month).padStart(2, '0') + '-' + String(day).padStart(2, '0');
}

function todayIso_() {
  return formatDate_(new Date(), TIMEZONE, 'yyyy-MM-dd');
}

function addDaysIso_(iso, days) {
  const d = new Date(iso + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function endOfMonthIso_(iso) {
  const p = iso.split('-').map(Number);
  return new Date(Date.UTC(p[0], p[1], 0)).toISOString().slice(0, 10);
}

/** 'yyyy-MM-dd' → "11/20" */
function shortDate_(iso) {
  return iso ? iso.slice(5, 7) + '/' + iso.slice(8, 10) : '';
}

/** 'yyyy-MM-dd' → "Fri 11/20/2026" */
function longDate_(iso) {
  const p = iso.split('-').map(Number);
  return formatDate_(new Date(p[0], p[1] - 1, p[2], 12), TIMEZONE, 'EEE MM/dd/yyyy');
}


// =====================================================
// STATE, FILES, TELEGRAM HELPERS
// =====================================================

function getFlow_(chatId) {
  const raw = CacheService.getScriptCache().get('BOTFLOW_' + chatId);
  return raw ? JSON.parse(raw) : null;
}

function saveFlow_(chatId, flow) {
  CacheService.getScriptCache().put('BOTFLOW_' + chatId, JSON.stringify(flow), BOT_FLOW_SECONDS);
}

function clearFlow_(chatId) {
  CacheService.getScriptCache().remove('BOTFLOW_' + chatId);
}

/** True the first time an update_id is seen. Telegram resends = same id → false. */
function claimUpdate_(updateId) {
  if (updateId === undefined || updateId === null) return true;
  const props = PropertiesService.getScriptProperties();
  let seen = [];
  try { seen = JSON.parse(props.getProperty('BOT_SEEN_UPDATE_IDS') || '[]'); } catch (e) { seen = []; }
  if (seen.indexOf(updateId) !== -1) {
    Logger.log('Duplicate update ' + updateId + ' ignored');
    return false;
  }
  seen.push(updateId);
  props.setProperty('BOT_SEEN_UPDATE_IDS', JSON.stringify(seen.slice(-BOT_SEEN_IDS_KEEP)));
  return true;
}

/** Group member check, remembered for 10 minutes (faster button presses). */
function isBotGroupMember_(userId) {
  const cache = CacheService.getScriptCache();
  const key = 'BOTMEMBER_' + userId;
  if (cache.get(key) === '1') return true;

  const r = telegramRequest_('getChatMember', { chat_id: GROUP_CHAT_ID, user_id: userId }, false);
  if (!r.ok) return false;
  const m = r.result;
  const member = m.status === 'creator' || m.status === 'administrator' || m.status === 'member' ||
                 (m.status === 'restricted' && m.is_member);
  if (member) cache.put(key, '1', 600);
  return member;
}

/** The photo/image/PDF in a message, or null. */
function pickBotFile_(msg) {
  if (msg.photo && msg.photo.length) {
    const biggest = msg.photo[msg.photo.length - 1];
    return { fileId: biggest.file_id, size: biggest.file_size,
             name: 'receipt_' + formatDate_(new Date(), TIMEZONE, 'yyyyMMdd_HHmmss') + '.jpg', mime: 'image/jpeg' };
  }
  const doc = msg.document;
  if (doc && /^(image\/|application\/pdf$)/.test(doc.mime_type || '')) {
    return { fileId: doc.file_id, size: doc.file_size, name: doc.file_name || 'receipt', mime: doc.mime_type };
  }
  return null;
}

/** Downloads a Telegram file as a blob (the URL has the bot token – never log it). */
function downloadTelegramFile_(file) {
  const info = telegramRequest_('getFile', { file_id: file.fileId }, false);
  if (!info.ok) throw new Error('Telegram would not give the file');
  const url = 'https://api.telegram.org/file/bot' + getBotToken_() + '/' + info.result.file_path;
  return UrlFetchApp.fetch(url).getBlob().setName(file.name).setContentType(file.mime);
}

/** Drive folder "Expense receipts" (created once, remembered). */
function getReceiptFolder_() {
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty('RECEIPT_FOLDER_ID');
  if (id) {
    try {
      const folder = DriveApp.getFolderById(id);
      if (!folder.isTrashed()) return folder;
    } catch (e) { /* deleted – make a new one */ }
  }
  const folder = DriveApp.createFolder(RECEIPT_FOLDER_NAME);
  props.setProperty('RECEIPT_FOLDER_ID', folder.getId());
  return folder;
}

function trashFile_(fileId) {
  try { DriveApp.getFileById(fileId).setTrashed(true); } catch (e) { /* already gone */ }
}

function btn_(text, data) {
  return { text: text, callback_data: data };
}

/** Edits message editId (if given and possible), otherwise sends a new one. Returns the message id. */
function editOrSend_(chat, editId, html, keyboard) {
  if (editId) {
    const r = telegramRequest_('editMessageText', {
      chat_id: chat.chatId, message_id: editId, text: html, parse_mode: 'HTML',
      disable_web_page_preview: true, reply_markup: keyboard
    }, false);
    if (r.ok) return editId;
  }
  const s = telegramRequest_('sendMessage', {
    chat_id: chat.chatId, text: html, parse_mode: 'HTML',
    disable_web_page_preview: true, reply_markup: keyboard
  }, false);
  return s.ok ? s.result.message_id : null;
}

function removeButtons_(chat, messageId) {
  telegramRequest_('editMessageReplyMarkup', {
    chat_id: chat.chatId, message_id: messageId, reply_markup: { inline_keyboard: [] }
  }, false);
}

function answerButton_(cq, text) {
  telegramRequest_('answerCallbackQuery',
    text ? { callback_query_id: cq.id, text: text, show_alert: true } : { callback_query_id: cq.id }, false);
}

function okOut_() {
  return HtmlService.createHtmlOutput('ok'); // HtmlService avoids the 302 redirect Telegram rejects
}


// =====================================================
// MANUAL FUNCTIONS (run from the editor)
// =====================================================

/** Run once after deploying: points Telegram at this web app and clears old queued messages. */
function setTelegramWebhook() {
  const props = PropertiesService.getScriptProperties();
  const secret = props.getProperty('BOT_WEBHOOK_SECRET');
  if (!secret) throw new Error('Set BOT_WEBHOOK_SECRET in Script Properties first');
  const webAppUrl = props.getProperty('WEB_APP_URL') || ScriptApp.getService().getUrl();
  if (!webAppUrl || !/\/exec$/.test(webAppUrl)) {
    throw new Error('Put the web app /exec URL in Script Property WEB_APP_URL (Deploy → Manage deployments)');
  }

  const r = telegramRequest_('setWebhook', {
    url: webAppUrl + '?secret=' + encodeURIComponent(secret),
    allowed_updates: ['message', 'callback_query', 'chat_member'], // messages, buttons, people joining the group
    drop_pending_updates: true,                        // throws away old queued/resent messages
    max_connections: 1                                 // one update at a time
  }, false);
  Logger.log('setWebhook: ' + (r.ok ? 'OK' : r.description));

  telegramRequest_('setMyCommands', { commands: [
    { command: 'start', description: 'Menu' },
    { command: 'new', description: 'Add a new bill' },
    { command: 'cancel', description: 'Cancel the bill in progress' },
    { command: 'help', description: 'How it works' }
  ] }, false);
  telegramRequest_('setMyDescription', {
    description: '🧾 Send a receipt, confirm the amount, due date and title – the bill goes into the expense sheet.'
  }, false);
  checkTelegramWebhook();
}

/** Logs today's secret code (New York date) and checks the code setup. */
function showTodaysCode() {
  const props = PropertiesService.getScriptProperties();
  const suffix = String(props.getProperty('BOT_CODE_SUFFIX') || '').replace(/\D/g, '');
  const today = todayIso_();
  const usDate = today.slice(5, 7) + '/' + today.slice(8, 10);
  Logger.log('Today (New York): ' + today);
  if (!suffix) {
    Logger.log('❌ BOT_CODE_SUFFIX is NOT set in Script Properties – every code is rejected.');
    return;
  }
  Logger.log('✅ Today\'s code: ' + usDate + '/' + suffix +
             '   (also works: ' + usDate + '/' + today.slice(0, 4) + '/' + suffix + ')');
  Logger.log('Check "' + usDate + '/' + suffix + '": ' + (isValidDailyCode_(usDate + '/' + suffix, today) ? 'accepted' : 'REJECTED'));

  // Wrong tries today
  const cache = CacheService.getScriptCache();
  const failUsers = (cache.get('BOTCODEFAIL_USERS_' + today) || '').split(',').filter(Boolean);
  if (!failUsers.length) Logger.log('Wrong tries today: none');
  failUsers.forEach(id => {
    const n = Number(cache.get('BOTCODEFAIL_' + id + '_' + today) || 0);
    Logger.log('User ' + id + ': ' + n + ' wrong ' + (n >= BOT_CODE_MAX_TRIES ? '→ LOCKED (run resetCodeLockouts)' : ''));
  });
}

/** Clears today's wrong-code tries/lockouts for everyone. */
function resetCodeLockouts() {
  const today = todayIso_();
  const cache = CacheService.getScriptCache();
  const failUsers = (cache.get('BOTCODEFAIL_USERS_' + today) || '').split(',').filter(Boolean);
  failUsers.forEach(id => cache.remove('BOTCODEFAIL_' + id + '_' + today));
  cache.remove('BOTCODEFAIL_USERS_' + today);
  Logger.log('Cleared wrong tries for ' + failUsers.length + ' user(s).');
}

/** Logs where Telegram sends messages, how many are waiting, and the last error. */
function checkTelegramWebhook() {
  const info = telegramRequest_('getWebhookInfo', {}, false).result || {};
  Logger.log('URL:        ' + String(info.url || '(none)').replace(/secret=[^&]+/, 'secret=***'));
  Logger.log('Updates:    ' + JSON.stringify(info.allowed_updates || 'all'));
  Logger.log('Waiting:    ' + info.pending_update_count);
  Logger.log('Last error: ' + (info.last_error_message
    ? info.last_error_message + ' at ' + new Date(info.last_error_date * 1000)
    : 'none'));
}

/** Reads the test Zelle image from Ocr.gs and logs the suggestions (nothing is sent or saved). */
function testReceiptSuggestions() {
  const blob = UrlFetchApp.fetch(OCR_TEST_IMAGE_URL).getBlob().setName('zelle-test.png');
  const text = ocrImage_(blob);
  const today = todayIso_();
  Logger.log('----- OCR text -----\n' + text);
  Logger.log('Gemini:  ' + JSON.stringify(geminiSuggestBill_(text, today)));
  Logger.log('No-AI:   ' + JSON.stringify(guessBillSuggestions_(text, today)));
}

/** Logs the Gemini models your key can use (to pick GEMINI_MODEL). */
function listGeminiModels() {
  const key = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');
  if (!key) throw new Error('Set GEMINI_API_KEY in Script Properties first');
  const r = JSON.parse(UrlFetchApp.fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=200',
    { headers: { 'x-goog-api-key': key } }).getContentText());
  (r.models || []).filter(m => (m.supportedGenerationMethods || []).indexOf('generateContent') !== -1)
    .forEach(m => Logger.log(m.name.replace('models/', '')));
}

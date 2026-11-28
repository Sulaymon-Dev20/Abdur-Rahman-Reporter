// =====================================================
// TELEGRAM – sending messages and photos.
// Every function returns true when Telegram accepted everything.
// =====================================================

const TELEGRAM_TEXT_LIMIT = 4000;   // Telegram max is 4096
const TELEGRAM_ALBUM_LIMIT = 10;    // max photos per album


/**
 * Sends a text message.
 * @param {{chatId: string, topicId: ?number}} dest
 * @param {string} text
 * @param {{html: boolean}=} options  html: true to allow <b>, <a href> etc.
 */
function sendTelegramMessage(dest, text, options) {
  if (!dest || !text) {
    throw new Error('sendTelegramMessage cannot be run by itself – it needs a destination and text. ' +
                    'Run testHello() to test Telegram instead.');
  }
  const html = options && options.html;
  let ok = true;

  splitText_(text, TELEGRAM_TEXT_LIMIT).forEach(part => {
    const payload = withTopic_(dest, { chat_id: String(dest.chatId), text: part });
    if (html) payload.parse_mode = 'HTML';
    payload.disable_web_page_preview = true;

    ok = telegramCall_('sendMessage', payload, false) && ok;
  });

  return ok;
}


/**
 * Sends photos as albums (max 10 per album). Only the first album gets the caption.
 * A single leftover photo is sent with sendPhoto (an album needs 2+ photos).
 */
function sendTelegramPhotos(dest, photos, caption) {
  let ok = true;

  for (let i = 0; i < photos.length; i += TELEGRAM_ALBUM_LIMIT) {
    const chunk = photos.slice(i, i + TELEGRAM_ALBUM_LIMIT);
    const chunkCaption = i === 0 ? caption : '';
    const payload = withTopic_(dest, { chat_id: String(dest.chatId) });

    if (chunk.length === 1) {
      payload.photo = chunk[0];
      if (chunkCaption) payload.caption = chunkCaption;
      ok = telegramCall_('sendPhoto', payload, true) && ok;
    } else {
      const media = chunk.map((blob, idx) => {
        payload['photo' + idx] = blob;
        const item = { type: 'photo', media: 'attach://photo' + idx };
        if (idx === 0 && chunkCaption) item.caption = chunkCaption;
        return item;
      });
      payload.media = JSON.stringify(media);
      ok = telegramCall_('sendMediaGroup', payload, true) && ok;
    }

    if (i + TELEGRAM_ALBUM_LIMIT < photos.length) Utilities.sleep(1000); // avoid flood limits
  }

  return ok;
}


const TELEGRAM_CAPTION_LIMIT = 1024;   // Telegram max caption length on a photo/GIF

/**
 * Sends a GIF (animation) with the text as its caption.
 * - Text longer than a caption allows → GIF first, then the text as a normal message.
 * - GIF can't be sent → the text is still sent as a normal message.
 * After the first upload Telegram's file_id is remembered, so the GIF is not
 * downloaded from the website every day (and keeps working if the link dies).
 * @param {{html: boolean}=} options  html: true to allow <b>, <a href> etc.
 */
function sendTelegramAnimation(dest, animationUrl, text, options) {
  const html = options && options.html;
  const fitsInCaption = text.length <= TELEGRAM_CAPTION_LIMIT;

  const payload = withTopic_(dest, { chat_id: String(dest.chatId) });
  if (fitsInCaption) {
    payload.caption = text;
    if (html) payload.parse_mode = 'HTML';
  }

  const cache = PropertiesService.getScriptProperties();
  const cacheKey = 'GIF_' + Utilities.base64EncodeWebSafe(
    Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, animationUrl));
  const cachedId = cache.getProperty(cacheKey);

  // Try the remembered file_id first, then the link
  let result = { ok: false };
  if (cachedId) {
    payload.animation = cachedId;
    result = telegramRequest_('sendAnimation', payload, false);
    if (!result.ok) cache.deleteProperty(cacheKey);
  }
  if (!result.ok) {
    payload.animation = animationUrl;
    result = telegramRequest_('sendAnimation', payload, false);
  }

  if (result.ok) {
    const anim = result.result.animation || result.result.document;
    if (anim && anim.file_id) cache.setProperty(cacheKey, anim.file_id);
    return fitsInCaption ? true : sendTelegramMessage(dest, text, options);
  }

  Logger.log('GIF failed – sending the text without it');
  return sendTelegramMessage(dest, text, options);
}


/** Manual test: sends "Hello" to every USPS and expense topic. */
function testHello() {
  Object.keys(USPS.locations).forEach(name => {
    const loc = USPS.locations[name];
    loc.destinations.forEach(dest => sendTelegramMessage(dest, 'Hello 👋 ' + loc.hashtag + ' test'));
  });
  EXPENSES.destinations.forEach(dest =>
    sendTelegramMessage(dest, 'Hello 👋 ' + EXPENSES.hashtag + ' test'));
}


// ---------- helpers ----------

function getBotToken_() {
  const token = PropertiesService.getScriptProperties().getProperty('TELEGRAM_BOT_TOKEN');
  if (!token) throw new Error('TELEGRAM_BOT_TOKEN is not set in Script Properties');
  return token;
}

/** Adds message_thread_id when the destination has a topic. */
function withTopic_(dest, payload) {
  if (dest.topicId) payload.message_thread_id = String(dest.topicId);
  return payload;
}

/**
 * Calls the Telegram API. Retries when Telegram says "too many requests".
 * @param {boolean} multipart  true when the payload contains files
 * @return {boolean} true on success
 */
function telegramCall_(method, payload, multipart) {
  return telegramRequest_(method, payload, multipart).ok;
}

/** Same as telegramCall_, but returns Telegram's full answer ({ok, result, description}). */
function telegramRequest_(method, payload, multipart) {
  const url = 'https://api.telegram.org/bot' + getBotToken_() + '/' + method;
  const options = { method: 'post', muteHttpExceptions: true };
  if (multipart) {
    options.payload = payload;
  } else {
    options.contentType = 'application/json';
    options.payload = JSON.stringify(payload);
  }

  const MAX_ATTEMPTS = 3;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const response = UrlFetchApp.fetch(url, options);

    let result;
    try {
      result = JSON.parse(response.getContentText());
    } catch (e) {
      result = { ok: false, description: 'HTTP ' + response.getResponseCode() };
    }

    if (result.ok) {
      Logger.log('Telegram ' + method + ' OK → ' + payload.chat_id +
                 (payload.message_thread_id ? ' / topic ' + payload.message_thread_id : ''));
      return result;
    }

    const retryAfter = result.parameters && result.parameters.retry_after;
    if (retryAfter && attempt < MAX_ATTEMPTS) {
      Logger.log('Telegram rate limit, waiting ' + retryAfter + 's');
      Utilities.sleep((retryAfter + 1) * 1000);
      continue;
    }

    Logger.log('❌ Telegram ' + method + ' failed: ' + result.description);
    return result;
  }
  return { ok: false };
}

/** Splits long text on line breaks so each part fits Telegram's limit. */
function splitText_(text, limit) {
  if (text.length <= limit) return [text];

  const parts = [];
  let current = '';
  text.split('\n').forEach(line => {
    if (current && (current + '\n' + line).length > limit) {
      parts.push(current);
      current = line;
    } else {
      current = current ? current + '\n' + line : line;
    }
  });
  if (current) parts.push(current);
  return parts;
}

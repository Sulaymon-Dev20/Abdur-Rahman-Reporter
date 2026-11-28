// =====================================================
// USPS – today's Informed Delivery emails → Telegram.
// =====================================================

/** Daily trigger runs this. Emails already sent are skipped. */
function sendTodaysUspsToTelegram() {
  sendUsps_(false);
}

/** Manual: sends today's USPS emails again, even if already sent. */
function resendTodaysUsps() {
  sendUsps_(true);
}

/** Manual: logs today's USPS emails without sending anything. */
function testTodaysUsps() {
  const emails = getTodaysUspsEmails_();
  const sentIds = loadSentUspsIds_();

  Logger.log("Today's USPS emails found: " + emails.length);
  emails.forEach(e => {
    Logger.log(e.location + ' | ' + formatDate_(e.date, TIMEZONE, 'HH:mm') +
               ' | photos: ' + e.photos.length +
               (sentIds.indexOf(e.id) !== -1 ? ' | already sent' : ''));
  });
}


// ---------- main logic ----------

function sendUsps_(force) {
  const emails = getTodaysUspsEmails_();
  if (emails.length === 0) {
    Logger.log('No USPS email today');
    return;
  }

  const sentIds = loadSentUspsIds_();

  emails.forEach(email => {
    if (!force && sentIds.indexOf(email.id) !== -1) {
      Logger.log('Skipped (already sent): ' + email.location + ' ' + email.id);
      return;
    }
    // Only remember it as sent when Telegram accepted it, so failures retry next run
    if (postUspsEmail_(email) && sentIds.indexOf(email.id) === -1) {
      sentIds.push(email.id);
    }
  });

  saveSentUspsIds_(sentIds);
}


/** Posts one USPS email to all destinations of its location. */
function postUspsEmail_(email) {
  const location = USPS.locations[email.location];
  const dateStr = formatDate_(email.date, TIMEZONE);
  const count = email.photos.length;

  const text = count === 0
    ? location.hashtag + '\n' + dateStr + ' – No mail pieces with photos today.'
    : location.hashtag + '\n' + dateStr + ' – You have ' + pluralize_(count, 'mail') +
      ' to be delivered today.';

  let ok = true;
  location.destinations.forEach(dest => {
    const sent = count === 0
      ? sendTelegramMessage(dest, text)
      : sendTelegramPhotos(dest, email.photos, text);
    ok = sent && ok;
  });
  return ok;
}


/** Returns today's USPS Informed Delivery emails, oldest first. */
function getTodaysUspsEmails_() {
  const todayKey = formatDate_(new Date(), TIMEZONE, 'yyyy-MM-dd');
  const sender = USPS.sender.toLowerCase();
  const pittsburgh = USPS.pittsburghEmail.toLowerCase();

  // Search a 2-day window (Gmail date search is loose), then keep only today's
  const threads = GmailApp.search('from:' + USPS.sender + ' newer_than:2d');

  const emails = [];
  threads.forEach(thread => {
    thread.getMessages().forEach(message => {
      if (message.isInTrash()) return;
      if (message.getFrom().toLowerCase().indexOf(sender) === -1) return;
      if (formatDate_(message.getDate(), TIMEZONE, 'yyyy-MM-dd') !== todayKey) return;

      // Forwarded emails keep the original To: address
      const recipients = (message.getTo() + ',' + message.getCc()).toLowerCase();
      const location = recipients.indexOf(pittsburgh) !== -1 ? 'pittsburgh' : 'chicago';

      emails.push({
        id: message.getId(),
        date: message.getDate(),
        location: location,
        photos: getMailPiecePhotos_(message)
      });
    });
  });

  return emails.sort((a, b) => a.date - b.date);
}


/** Scanned mail pieces = inline images bigger than the logo/icon size. */
function getMailPiecePhotos_(message) {
  return message.getAttachments({ includeInlineImages: true })
    .filter(a => a.getContentType().indexOf('image/') === 0)
    .filter(a => a.getSize() >= USPS.minImageBytes)
    .map((a, i) => {
      const ext = a.getContentType() === 'image/png' ? '.png' : '.jpg';
      return a.copyBlob().setName('mail' + (i + 1) + ext);
    });
}


// ---------- "already sent" memory ----------

const USPS_SENT_IDS_KEY = 'USPS_SENT_IDS';
const USPS_SENT_IDS_KEEP = 100;

function loadSentUspsIds_() {
  const raw = PropertiesService.getScriptProperties().getProperty(USPS_SENT_IDS_KEY);
  try {
    return raw ? JSON.parse(raw) : [];
  } catch (e) {
    return [];
  }
}

function saveSentUspsIds_(ids) {
  PropertiesService.getScriptProperties()
    .setProperty(USPS_SENT_IDS_KEY, JSON.stringify(ids.slice(-USPS_SENT_IDS_KEEP)));
}

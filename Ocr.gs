// =====================================================
// OCR – read text (amount, recipient…) from an image with Google Drive.
//
// NEEDS the Drive API service ONE time:
//   Editor → Services (+) → "Drive API" → Version v3 → Add
//
// How it works: the image is uploaded to Drive as a Google Doc
// (Google reads the text = OCR), the text is read, the temp file is trashed.
// =====================================================

// Test image (Zelle "Payment Sent" screen)
const OCR_TEST_IMAGE_URL = 'https://www.pnc.com/en/personal-banking/banking/online-and-mobile-banking/zelle/guide-to-using-zelle/_jcr_content/main/pageBody/containergrid_177647/embeddedGrid/tabs_copy/item_1654199700876/embeddedGrid/containergrid_724496803/embeddedGrid/image.coreimg.png/1781118006413/phone-screen-zelle-send-money-step3-3.png';


/** Manual test: OCR the test image and log what was found. */
function testOcr() {
  const blob = UrlFetchApp.fetch(OCR_TEST_IMAGE_URL).getBlob().setName('zelle-test.png');
  const text = ocrImage_(blob);

  Logger.log('----- OCR text -----\n' + text);
  Logger.log('----- Found -----\n' + JSON.stringify(parsePaymentText_(text), null, 2));
}


/** Returns all text Google can read in an image (or PDF) blob. */
function ocrImage_(blob) {
  const file = Drive.Files.create(
    { name: 'ocr-temp-' + Date.now(), mimeType: MimeType.GOOGLE_DOCS },
    blob,
    { ocrLanguage: 'en', fields: 'id' }
  );
  try {
    return DocumentApp.openById(file.id).getBody().getText();
  } finally {
    deleteTempFile_(file.id);
  }
}

/** Deletes the temp OCR doc permanently (skips the Trash). Falls back to Trash if that fails. */
function deleteTempFile_(fileId) {
  try {
    Drive.Files.remove(fileId);
  } catch (e) {
    Logger.log('Permanent delete failed (' + e + ') – moving to Trash instead');
    DriveApp.getFileById(fileId).setTrashed(true);
  }
}


/**
 * Finds payment details in OCR text.
 * Works whether OCR puts the value on the same line ("Amount $100.00")
 * or on the next line ("Amount" ⏎ "$100.00").
 * @return {{amount: ?number, to: ?string, confirmation: ?string}}
 */
function parsePaymentText_(text) {
  const lines = String(text).split('\n').map(s => s.trim()).filter(Boolean);
  const MONEY = /\$\s?(\d{1,3}(?:,\d{3})+(?:\.\d{2})?|\d+(?:\.\d{2})?)/;
  const CODE = /\b([A-Z0-9]{4,}(?:-[A-Z0-9]{3,})*)\b/;

  // Value next to a label: same line after the label, or one of the next 2 lines
  function valueAfter(labelRegex, valueRegex) {
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(labelRegex);
      if (!m) continue;
      const rest = lines[i].slice(m.index + m[0].length).trim();
      const candidates = [rest].concat(lines.slice(i + 1, i + 3));
      for (const c of candidates) {
        if (!c) continue;
        if (!valueRegex) return c;
        const v = c.match(valueRegex);
        if (v) return v[1];
      }
    }
    return null;
  }

  // Amount: next to "Amount", otherwise the first $ number anywhere
  let amount = valueAfter(/^amount\b:?/i, MONEY);
  if (!amount) {
    const any = String(text).match(MONEY);
    amount = any ? any[1] : null;
  }

  return {
    amount: amount ? Number(amount.replace(/,/g, '')) : null,
    to: valueAfter(/^to\b:?/i, null),
    confirmation: valueAfter(/^confirmation\b(?:\s*(?:number|#|no\.?))?:?/i, CODE)
  };
}

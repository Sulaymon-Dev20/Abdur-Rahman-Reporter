// =====================================================
// UTILS – small shared helpers.
// =====================================================

/** Formats a date in a timezone. Default pattern: MM/dd/yyyy. */
function formatDate_(date, tz, pattern) {
  return Utilities.formatDate(date, tz, pattern || 'MM/dd/yyyy');
}

/**
 * Whole-day number of a date in a timezone.
 * Subtracting two of these gives an exact day difference (DST-safe).
 */
function dayNumber_(date, tz) {
  const p = formatDate_(date, tz, 'yyyy-MM-dd').split('-');
  return Date.UTC(Number(p[0]), Number(p[1]) - 1, Number(p[2])) / 86400000;
}

function isAmount_(value) {
  return value !== '' && value !== null && value !== undefined && !isNaN(Number(value));
}

/** 1234.5 → "$1,234.50". Blank → "amount not set". */
function formatUsd_(amount) {
  if (!isAmount_(amount)) return 'amount not set';
  return '$' + Number(amount).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** 1 → "1 mail", 3 → "3 mails" */
function pluralize_(count, word) {
  return count + ' ' + word + (count === 1 ? '' : 's');
}

/** 0 → "today", 1 → "tomorrow", 3 → "in 3 days", -2 → "2 days overdue" */
function describeDaysLeft_(days) {
  if (days === 0) return 'TODAY';
  if (days === 1) return 'tomorrow';
  if (days > 1) return 'in ' + days + ' days';
  return pluralize_(-days, 'day') + ' overdue';
}

/** Makes text safe for Telegram HTML messages. */
function escapeHtml_(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

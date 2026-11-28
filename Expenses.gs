// =====================================================
// EXPENSES – one main spreadsheet, one tab per month.
//
//   Spreadsheet "Expenses"
//     ├─ expenses_12_2026   ← newest month is always the FIRST tab
//     ├─ expenses_11_2026
//     └─ ...
//
// Each tab: Expense | Amount ($) | Due Date | Paid (Yes/No)
// A blank "Paid" counts as not paid.
// Reminders look at ALL month tabs, so last month's unpaid bills still show as overdue.
// =====================================================

const EXPENSE_HEADERS = ['Expense', 'Amount ($)', 'Due Date', 'Paid'];
const COL = { NAME: 1, AMOUNT: 2, DUE: 3, PAID: 4 };
const COLUMN_COUNT = EXPENSE_HEADERS.length;


/** Daily trigger (8 AM): sends the reminder if any bill needs attention. */
function checkExpensesAndNotify() {
  const text = buildExpenseReminder_();
  if (!text) {
    Logger.log('No unpaid expenses due soon – nothing sent');
    return;
  }
  EXPENSES.destinations.forEach(dest => sendExpenseMessage_(dest, text));
}

/** Monthly trigger (1st of the month, ~midnight): creates the new month's tab. */
function createThisMonthTab() {
  const sheet = ensureMonthTabs_(getMainSpreadsheet_(true));
  Logger.log('This month: ' + sheet.getName() + ' → ' + tabUrl_(sheet));
}

/**
 * Manual: sends a PREVIEW of the reminder to the expenses topic right now,
 * showing every unpaid bill due in the next 31 days (not just 3).
 */
function previewExpenseReminder() {
  const text = buildExpenseReminder_(31);
  if (!text) {
    Logger.log('No unpaid bills in the next 31 days – nothing to preview');
    return;
  }
  EXPENSES.destinations.forEach(dest =>
    sendExpenseMessage_(dest, '🔍 <b>PREVIEW</b> (test message)\n\n' + text));
}

/** Manual: logs the reminder without sending it. */
function testExpenseReminder() {
  Logger.log(buildExpenseReminder_() || 'No unpaid expenses due soon');
}

/** Manual: logs the main spreadsheet link and its month tabs. */
function showExpenseSheetLink() {
  const ss = getMainSpreadsheet_(false);
  if (!ss) {
    Logger.log('No expense spreadsheet yet – run setup()');
    return;
  }
  Logger.log('Spreadsheet: ' + ss.getName());
  Logger.log('Link:        ' + ss.getUrl());
  getMonthTabs_(ss).forEach(s => Logger.log('  • ' + s.getName()));
}

/** Used by setup(): main spreadsheet + this month's tab. Returns this month's tab. */
function createExpenseSheet() {
  const sheet = ensureMonthTabs_(getMainSpreadsheet_(true));

  // Clean up settings from older versions of this script
  const props = PropertiesService.getScriptProperties();
  props.deleteProperty('EXPENSE_SHEET_ID');
  props.deleteProperty('EXPENSE_TAB_ID');

  return sheet;
}


// =====================================================
// MAIN SPREADSHEET + MONTH TABS
// =====================================================

/**
 * The main expense spreadsheet. Order:
 *   1. EXPENSES.spreadsheetId from Config.gs
 *   2. the spreadsheet this script is attached to (if any)
 *   3. the one setup() created earlier
 *   4. create a new one (only when create = true)
 */
function getMainSpreadsheet_(create) {
  if (EXPENSES.spreadsheetId) return SpreadsheetApp.openById(EXPENSES.spreadsheetId);

  const active = SpreadsheetApp.getActiveSpreadsheet();
  if (active) return active;

  const props = PropertiesService.getScriptProperties();
  const savedId = props.getProperty('EXPENSE_SPREADSHEET_ID');
  if (savedId) {
    try {
      return SpreadsheetApp.openById(savedId);
    } catch (e) {
      Logger.log('Saved expense spreadsheet cannot be opened (deleted?): ' + savedId);
    }
  }

  if (!create) return null;

  const ss = SpreadsheetApp.create(EXPENSES.spreadsheetName);
  ss.setSpreadsheetTimeZone(TIMEZONE);
  props.setProperty('EXPENSE_SPREADSHEET_ID', ss.getId());

  // Replace the default empty "Sheet1" with this month's tab
  const blankTab = ss.getSheets()[0];
  ensureMonthTabs_(ss);
  ss.deleteSheet(blankTab);

  Logger.log('Created main spreadsheet: ' + ss.getUrl());
  return ss;
}

/**
 * Makes sure this month's tab exists (as the first tab) with its recurring bills.
 * If a bill of NEXT month is already inside the reminder window
 * (e.g. due on the 1st), next month's tab is created early for it.
 * @return {Sheet} this month's tab
 */
function ensureMonthTabs_(ss) {
  const tz = ss.getSpreadsheetTimeZone();
  const now = new Date();
  const today = dayNumber_(now, tz);
  const year = Number(formatDate_(now, tz, 'yyyy'));
  const month = Number(formatDate_(now, tz, 'M')) - 1; // 0-based

  const currentTab = getMonthTab_(ss, year, month);
  addRecurringBills_(currentTab, year, month, EXPENSES.recurring);

  const nextMonthSoon = EXPENSES.recurring.filter(bill =>
    dayNumber_(recurringDueDate_(bill.day, year, month + 1), tz) - today <= EXPENSES.remindDays);
  if (nextMonthSoon.length) {
    addRecurringBills_(getMonthTab_(ss, year, month + 1), year, month + 1, nextMonthSoon);
  }

  return currentTab;
}

/** Returns the tab "expenses_MM_YYYY", creating it as the first tab if missing. */
function getMonthTab_(ss, year, month) {
  const name = monthTabName_(ss, year, month);
  const existing = ss.getSheetByName(name);
  if (existing) return existing;

  const sheet = ss.insertSheet(name, 0); // index 0 = first tab
  formatExpenseTable_(sheet);
  Logger.log('Created month tab: ' + name);
  return sheet;
}

/** "expenses_12_2026". month may be 12 (= January next year). */
function monthTabName_(ss, year, month) {
  const firstOfMonth = new Date(year, month, 1, 12);
  return EXPENSES.tabNamePrefix + formatDate_(firstOfMonth, ss.getSpreadsheetTimeZone(), 'MM_yyyy');
}

/** All month tabs (expenses_MM_YYYY), in tab order. */
function getMonthTabs_(ss) {
  const prefix = EXPENSES.tabNamePrefix;
  return ss.getSheets().filter(s => {
    const name = s.getName();
    return name.indexOf(prefix) === 0 && /^\d{2}_\d{4}$/.test(name.slice(prefix.length));
  });
}

/** Link that opens the spreadsheet directly on this tab. */
function tabUrl_(sheet) {
  return sheet.getParent().getUrl() + '#gid=' + sheet.getSheetId();
}


// =====================================================
// TABLE FORMAT
// =====================================================

/** Header, colors, borders, formats, dropdowns and highlight rules. */
function formatExpenseTable_(sheet) {
  const rows = EXPENSES.tableRows;
  const lastRow = rows + 1; // + header

  // Trim the tab to exactly the table size
  if (sheet.getMaxColumns() > COLUMN_COUNT) {
    sheet.deleteColumns(COLUMN_COUNT + 1, sheet.getMaxColumns() - COLUMN_COUNT);
  }
  if (sheet.getMaxRows() > lastRow) {
    sheet.deleteRows(lastRow + 1, sheet.getMaxRows() - lastRow);
  }

  // Header
  sheet.getRange(1, 1, 1, COLUMN_COUNT)
    .setValues([EXPENSE_HEADERS])
    .setFontWeight('bold')
    .setFontSize(11)
    .setFontColor('#ffffff')
    .setHorizontalAlignment('center')
    .setVerticalAlignment('middle');
  sheet.setRowHeight(1, 34);
  sheet.setFrozenRows(1);

  // Whole table: zebra rows + light borders
  const table = sheet.getRange(1, 1, lastRow, COLUMN_COUNT);
  table.applyRowBanding(SpreadsheetApp.BandingTheme.BLUE, true, false)
    .setHeaderRowColor('#1f4e78')
    .setFirstRowColor('#ffffff')
    .setSecondRowColor('#eaf1fb');
  table.setBorder(true, true, true, true, true, true, '#c9d3e0',
                  SpreadsheetApp.BorderStyle.SOLID);
  table.setFontFamily(EXPENSES.font);

  // Column widths
  sheet.setColumnWidth(COL.NAME, 280);
  sheet.setColumnWidth(COL.AMOUNT, 130);
  sheet.setColumnWidth(COL.DUE, 130);
  sheet.setColumnWidth(COL.PAID, 90);

  // Amount: dollars, number >= 0
  dataColumn_(sheet, COL.AMOUNT)
    .setNumberFormat('$#,##0.00')
    .setHorizontalAlignment('right')
    .setDataValidation(SpreadsheetApp.newDataValidation()
      .requireNumberGreaterThanOrEqualTo(0)
      .setAllowInvalid(false)
      .setHelpText('Enter an amount in dollars')
      .build());

  // Due date: date picker
  dataColumn_(sheet, COL.DUE)
    .setNumberFormat('MM/dd/yyyy')
    .setHorizontalAlignment('center')
    .setDataValidation(SpreadsheetApp.newDataValidation()
      .requireDate()
      .setAllowInvalid(false)
      .setHelpText('Pick a due date')
      .build());

  // Paid: Yes / No dropdown
  dataColumn_(sheet, COL.PAID)
    .setHorizontalAlignment('center')
    .setDataValidation(SpreadsheetApp.newDataValidation()
      .requireValueInList(['Yes', 'No'], true)
      .setAllowInvalid(false)
      .build());

  // Highlight rules (first match wins)
  const paidCells = dataColumn_(sheet, COL.PAID);
  const infoCells = sheet.getRange(2, COL.NAME, rows, COL.DUE);
  const unpaidWithDate = '$C2<>"",$D2<>"Yes"';

  sheet.setConditionalFormatRules([
    // Paid column: green Yes, red No
    SpreadsheetApp.newConditionalFormatRule()
      .whenTextEqualTo('Yes').setBackground('#d9ead3').setFontColor('#274e13')
      .setRanges([paidCells]).build(),
    SpreadsheetApp.newConditionalFormatRule()
      .whenTextEqualTo('No').setBackground('#f4cccc').setFontColor('#990000')
      .setRanges([paidCells]).build(),

    // Overdue and unpaid → red row
    SpreadsheetApp.newConditionalFormatRule()
      .whenFormulaSatisfied('=AND(' + unpaidWithDate + ',$C2<TODAY())')
      .setBackground('#f4cccc').setFontColor('#990000')
      .setRanges([infoCells]).build(),

    // Due within remindDays and unpaid → yellow row
    SpreadsheetApp.newConditionalFormatRule()
      .whenFormulaSatisfied('=AND(' + unpaidWithDate +
                            ',$C2>=TODAY(),$C2<=TODAY()+' + EXPENSES.remindDays + ')')
      .setBackground('#fff2cc')
      .setRanges([infoCells]).build()
  ]);
}

/** Data cells (below the header) of one column. */
function dataColumn_(sheet, col) {
  return sheet.getRange(2, col, EXPENSES.tableRows, 1);
}


// =====================================================
// RECURRING BILLS (electric bill, home payment, ...)
// =====================================================

/**
 * Adds the given bills for (year, month) to a tab, each bill only ONCE per tab.
 * Matched by name only, so changing a bill's due date or amount in the sheet
 * does not make it get added again.
 */
function addRecurringBills_(sheet, year, month, bills) {
  const tz = sheet.getParent().getSpreadsheetTimeZone();

  const existing = {};
  readExpenses_(sheet).forEach(e => {
    if (e.name) existing[expenseKey_(e.name)] = true;
  });

  bills.forEach(bill => {
    const due = recurringDueDate_(bill.day, year, month);
    const key = expenseKey_(bill.name);
    if (existing[key]) return;

    const amount = bill.amount === null || bill.amount === undefined ? '' : bill.amount;
    writeExpenseRow_(sheet, [bill.name, amount, due, 'No']);
    existing[key] = true;
    Logger.log('Added ' + bill.name + ' due ' + formatDate_(due, tz) + ' to ' + sheet.getName());
  });
}

/**
 * Due date for a recurring bill. day = 1–31 or 'last'.
 * Day 31 in a 30-day month becomes the 30th. month may be 12 (= January next year).
 */
function recurringDueDate_(day, year, month) {
  const lastDay = new Date(year, month + 1, 0).getDate();
  const d = day === 'last' ? lastDay : Math.min(Number(day), lastDay);
  return new Date(year, month, d, 12); // noon: safe from timezone shifts
}

function expenseKey_(name) {
  return String(name).trim().toLowerCase();
}


// =====================================================
// REMINDER MESSAGE
// =====================================================

/**
 * Builds the Telegram message, or returns null when nothing needs a reminder.
 * @param {number=} remindDays  how many days ahead to look (default: EXPENSES.remindDays)
 */
function buildExpenseReminder_(remindDays) {
  remindDays = remindDays || EXPENSES.remindDays;
  const ss = getMainSpreadsheet_(false);
  if (!ss) throw new Error('Expense spreadsheet not found – run setup() first');

  const tz = ss.getSpreadsheetTimeZone();
  const currentTab = ensureMonthTabs_(ss); // also creates the new month's tab if missing

  const today = dayNumber_(new Date(), tz);
  const dueSoon = [];
  const overdue = [];

  getMonthTabs_(ss).forEach(sheet => {
    readExpenses_(sheet).forEach(e => {
      if (!e.name || !e.due || e.paid) return;

      e.daysLeft = dayNumber_(e.due, tz) - today;
      if (e.daysLeft < 0) overdue.push(e);
      else if (e.daysLeft <= remindDays) dueSoon.push(e);
    });
  });

  if (dueSoon.length === 0 && overdue.length === 0) return null;

  dueSoon.sort((a, b) => a.daysLeft - b.daysLeft);   // soonest first
  overdue.sort((a, b) => a.daysLeft - b.daysLeft);   // most overdue first

  const lines = [
    EXPENSES.hashtag,
    '💸 <b>Expense reminder</b> · ' + formatDate_(new Date(), tz, 'EEE MM/dd/yyyy')
  ];

  if (dueSoon.length) {
    lines.push('', '⏰ <b>Due in the next ' + pluralize_(remindDays, 'day') + '</b>');
    dueSoon.forEach(e => lines.push(formatExpenseLine_(e, tz)));
  }
  if (overdue.length) {
    lines.push('', '🚨 <b>Overdue</b>');
    overdue.forEach(e => lines.push(formatExpenseLine_(e, tz)));
  }

  const all = dueSoon.concat(overdue);
  const missingAmount = all.some(e => !isAmount_(e.amount));
  const total = all.reduce((sum, e) => sum + (isAmount_(e.amount) ? Number(e.amount) : 0), 0);

  lines.push('',
    '💵 <b>Total unpaid:</b> ' + formatUsd_(total) + (missingAmount ? ' (some amounts not set)' : ''),
    '📄 <a href="' + tabUrl_(currentTab) + '">Open expense sheet</a> – set Paid to "Yes" to stop reminders');

  return lines.join('\n');
}

/** "• Electric bill — $120.00 · due Tue 11/10 (in 2 days)" */
function formatExpenseLine_(e, tz) {
  return '• <b>' + escapeHtml_(e.name) + '</b> — ' + formatUsd_(e.amount) +
         ' · due ' + formatDate_(e.due, tz, 'EEE MM/dd') +
         ' (' + describeDaysLeft_(e.daysLeft) + ')';
}


// =====================================================
// ROW HELPERS
// =====================================================

/** All rows below the header as objects. */
function readExpenses_(sheet) {
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];

  return sheet.getRange(2, 1, lastRow - 1, COLUMN_COUNT).getValues().map((r, i) => ({
    row: i + 2,
    name: String(r[COL.NAME - 1]).trim(),
    amount: r[COL.AMOUNT - 1],
    due: r[COL.DUE - 1] instanceof Date ? r[COL.DUE - 1] : null,
    paid: String(r[COL.PAID - 1]).trim().toLowerCase() === 'yes'
  }));
}

/**
 * Writes a row into the first empty table row (adds a formatted row if the table is full).
 * @return {number} the row number it was written to
 */
function writeExpenseRow_(sheet, values) {
  const row = findEmptyRow_(sheet);
  sheet.getRange(row, 1, 1, COLUMN_COUNT).setValues([values]);
  return row;
}

function findEmptyRow_(sheet) {
  const maxRows = sheet.getMaxRows();
  const values = sheet.getRange(2, 1, maxRows - 1, COLUMN_COUNT).getValues();

  for (let i = 0; i < values.length; i++) {
    if (values[i].every(v => v === '' || v === null)) return i + 2;
  }

  // Table full: insert a row INSIDE the table so it inherits formatting,
  // dropdowns, zebra colors and highlight rules.
  sheet.insertRowAfter(maxRows - 1);
  return maxRows;
}


/** Sends an expense message: with the GIF (text as caption) if EXPENSES.gifUrl is set. */
function sendExpenseMessage_(dest, text) {
  return EXPENSES.gifUrl
    ? sendTelegramAnimation(dest, EXPENSES.gifUrl, text, { html: true })
    : sendTelegramMessage(dest, text, { html: true });
}


/** Manual: applies EXPENSES.font to every month tab that already exists. */
function applyFontToAllTabs() {
  const ss = getMainSpreadsheet_(false);
  if (!ss) {
    Logger.log('No expense spreadsheet yet – run setup()');
    return;
  }
  getMonthTabs_(ss).forEach(sheet => {
    sheet.getRange(1, 1, sheet.getMaxRows(), sheet.getMaxColumns()).setFontFamily(EXPENSES.font);
    Logger.log('Font set to ' + EXPENSES.font + ' on ' + sheet.getName());
  });
}

// =====================================================
// SETUP – run setup() ONCE after pasting the project.
// =====================================================

/** Creates the triggers and the expense spreadsheet with this month's tab. */
function setup() {
  getBotToken_(); // fail early if the token is missing

  removeOldTriggers_();
  createDailyTrigger();
  const sheet = createExpenseSheet();
  createExpenseTrigger();
  createMonthlyTabTrigger();

  Logger.log('✅ Setup done.');
  Logger.log('Expense spreadsheet: ' + sheet.getParent().getUrl());
  Logger.log('This month: ' + sheet.getName());
  listTriggers();
}


/** New month tab on the 1st of every month, around midnight. */
function createMonthlyTabTrigger() {
  deleteTriggersFor_('createThisMonthTab');

  ScriptApp.newTrigger('createThisMonthTab')
    .timeBased()
    .onMonthDay(1)
    .atHour(0)
    .inTimezone(TIMEZONE)
    .create();

  Logger.log('Trigger set: createThisMonthTab on the 1st of every month ~midnight ' + TIMEZONE);
}


/** USPS digest every day around 9:30 AM. */
function createDailyTrigger() {
  replaceDailyTrigger_('sendTodaysUspsToTelegram', USPS.sendHour, USPS.sendMinute);
}


/** Expense reminder every day around 8:00 AM. */
function createExpenseTrigger() {
  replaceDailyTrigger_('checkExpensesAndNotify', EXPENSES.sendHour, 0);
}


/** Logs every trigger in this project. */
function listTriggers() {
  const triggers = ScriptApp.getProjectTriggers();
  Logger.log('Triggers (' + triggers.length + '):');
  triggers.forEach(t => Logger.log('  • ' + t.getHandlerFunction()));
}


// ---------- helpers ----------

/** Functions this project runs from triggers. Any other trigger is left over from old code. */
const TRIGGER_FUNCTIONS = ['sendTodaysUspsToTelegram', 'checkExpensesAndNotify', 'createThisMonthTab',
  'sendMonthEndBills', 'syncPaidFromSheet', 'addGroupMembersToBotUsers'];

/** Removes triggers from old versions (e.g. pollUpdates, syncGroupMembers). */
function removeOldTriggers_() {
  ScriptApp.getProjectTriggers()
    .filter(t => TRIGGER_FUNCTIONS.indexOf(t.getHandlerFunction()) === -1)
    .forEach(t => {
      Logger.log('Removed old trigger: ' + t.getHandlerFunction());
      ScriptApp.deleteTrigger(t);
    });
}

/**
 * Removes old triggers for this one function only (other triggers are kept),
 * then creates a new daily one. Google runs it within ~15 min of the time.
 */
function replaceDailyTrigger_(handlerName, hour, minute) {
  deleteTriggersFor_(handlerName);

  ScriptApp.newTrigger(handlerName)
    .timeBased()
    .everyDays(1)
    .atHour(hour)
    .nearMinute(minute)
    .inTimezone(TIMEZONE)
    .create();

  Logger.log('Trigger set: ' + handlerName + ' daily ~' +
             hour + ':' + String(minute).padStart(2, '0') + ' ' + TIMEZONE);
}

/** Removes the triggers of one function only (other triggers are kept). */
function deleteTriggersFor_(handlerName) {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === handlerName)
    .forEach(t => ScriptApp.deleteTrigger(t));
}

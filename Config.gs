// =====================================================
// CONFIG – every setting for the project lives here.
//
// Script Properties (Project Settings → Script Properties):
//   TELEGRAM_BOT_TOKEN – bot token from @BotFather   (you set this)
//   EXPENSE_SPREADSHEET_ID – main expense spreadsheet (setup() sets this)
//   USPS_SENT_IDS      – USPS emails already sent     (set automatically)
// =====================================================

const TIMEZONE = 'America/New_York';
const GROUP_CHAT_ID = '-1003981981368';


// ---------- USPS mail digest ----------
const USPS = {
  sender: 'USPSInformeddelivery@email.informeddelivery.usps.com',

  // USPS emails sent TO this address (forwarded from the 2nd account) = Pittsburgh.
  // Everything else = Chicago.
  pittsburghEmail: 'sulaymon1w@gmail.com',

  // Ignore tiny images (logos/icons). Mail scans are much larger.
  minImageBytes: 5000,

  // Daily send time (TIMEZONE)
  sendHour: 9,
  sendMinute: 30,

  locations: {
    chicago: {
      hashtag: '#chicago_mails',
      destinations: [{ chatId: GROUP_CHAT_ID, topicId: 4 }]
    },
    pittsburgh: {
      hashtag: '#pittsburgh_mails',
      destinations: [{ chatId: GROUP_CHAT_ID, topicId: 3 }]
    }
  }
};


// ---------- Expense reminders ----------
const EXPENSES = {
  // ONE main spreadsheet with one tab per month (newest month = first tab).
  // Leave '' and setup() creates the spreadsheet "Expenses" for you.
  // Or paste the ID of an existing spreadsheet (the long part of its link:
  // https://docs.google.com/spreadsheets/d/THIS_PART/edit).
  spreadsheetId: '',
  spreadsheetName: 'Expenses',
  font: 'Roboto Mono',           // font for the whole table (any Google Sheets font)

  tabNamePrefix: 'expenses_',    // monthly tabs: expenses_MM_YYYY, e.g. expenses_12_2026
  tableRows: 200,                // rows pre-formatted per tab (grows automatically when full)

  remindDays: 3,                 // remind when an unpaid bill is due within this many days
  sendHour: 8,                   // daily reminder time (TIMEZONE)

  hashtag: '#expenses',
  // GIF sent with every reminder (the reminder text is its caption). '' = text only.
  gifUrl: 'https://cdn.dribbble.com/userupload/42316417/file/original-947798bd922ee0b238ce6dfe8ca82256.gif',
  // topicId: null = the group's "General" topic. Put a topic ID to post elsewhere.
  destinations: [{ chatId: GROUP_CHAT_ID, topicId: 5 }],

  // Bills that repeat every month. They are added to the sheet automatically.
  //   day:    1–31, or 'last' for the last day of the month
  //   amount: a number, or null to type it into the sheet yourself
  recurring: [
    { name: 'Electric bill', amount: 100, day: 10 },
    { name: 'Home payment',  amount: 1120, day: 'last' }
  ]
};

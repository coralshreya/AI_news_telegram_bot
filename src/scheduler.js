const cron = require('node-cron');
const {
  fetchAINews,
  DEFAULT_TOPIC,
  DEFAULT_RSS_FEED_URL,
  buildGoogleNewsRssUrl,
} = require('./newsFetcher');
const {
  filterNewArticles,
  markArticlesAsSent,
  loadBotState,
  saveBotState,
  STORAGE_PATH,
  STATE_PATH,
} = require('./duplicateChecker');
const { sendNewsDigest } = require('./telegramService');
const { summarizeArticles } = require('./summarizer');

const DEFAULT_CRON_SCHEDULE = '0 9 * * *';
const DEFAULT_TIMEZONE = 'Asia/Kolkata';
const DEFAULT_MAX_ARTICLES = 5;

// In-process lock so scheduled 9 AM runs and manual /latest calls never race.
let isJobRunning = false;

/**
 * Parses and validates the target number of headlines to send (minimum 5).
 * @param {string|number|undefined} value
 * @returns {number}
 */
function resolveMaxArticles(value) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  if (Number.isInteger(parsed) && parsed >= 5) {
    return parsed;
  }
  return DEFAULT_MAX_ARTICLES;
}

/**
 * Returns a YYYY-MM-DD date string in the given IANA timezone.
 * @param {Date} [date]
 * @param {string} [timezone]
 * @returns {string}
 */
function getDateKey(date = new Date(), timezone = DEFAULT_TIMEZONE) {
  return new Intl.DateTimeFormat('en-CA', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    timeZone: timezone,
  }).format(date);
}

/**
 * Formats the current timestamp for readable terminal logs.
 * @param {string} [timezone]
 * @returns {string}
 */
function logTimestamp(timezone = DEFAULT_TIMEZONE) {
  return new Intl.DateTimeFormat('en-IN', {
    dateStyle: 'short',
    timeStyle: 'medium',
    hour12: false,
    timeZone: timezone,
  }).format(new Date());
}

/**
 * Resolves the active topic and RSS URL from persisted bot state or env defaults.
 * @param {object} state
 * @param {string} fallbackFeedUrl
 * @returns {{topic: string, feedUrl: string}}
 */
function resolveActiveFeed(state, fallbackFeedUrl = DEFAULT_RSS_FEED_URL) {
  if (state && typeof state.topic === 'string' && state.topic.trim()) {
    const topic = state.topic.trim();
    return {
      topic,
      feedUrl: buildGoogleNewsRssUrl(topic),
    };
  }

  return {
    topic: DEFAULT_TOPIC,
    feedUrl: fallbackFeedUrl,
  };
}

/**
 * Runs one complete cycle: fetch news -> remove duplicates -> summarize -> send to Telegram -> save sent IDs.
 * @param {object} config
 * @param {import('node-telegram-bot-api').Api} config.bot
 * @param {string} config.chatId
 * @param {string} [config.token] - Used only to redact secrets in error logs.
 * @param {string} [config.rssFeedUrl]
 * @param {number} [config.maxArticles]
 * @param {string} [config.timezone]
 * @param {string} [config.heading]
 * @param {boolean} [config.isScheduled]
 * @param {string} [config.storagePath]
 * @param {string} [config.statePath]
 * @param {Function} [config.fetchFn] - Optional override for testing.
 * @param {Function} [config.summarizeFn] - Optional override for testing.
 * @param {Function} [config.sendFn] - Optional override for testing.
 * @returns {Promise<{status: string, sentCount: number, articles: Array, topic?: string}>}
 */
async function runNewsJob({
  bot,
  chatId,
  token,
  rssFeedUrl = DEFAULT_RSS_FEED_URL,
  maxArticles = DEFAULT_MAX_ARTICLES,
  timezone = DEFAULT_TIMEZONE,
  heading = 'Daily News Update',
  isScheduled = false,
  storagePath = STORAGE_PATH,
  statePath = STATE_PATH,
  fetchFn = fetchAINews,
  summarizeFn = summarizeArticles,
  sendFn = sendNewsDigest,
}) {
  if (isJobRunning) {
    console.log(`[${logTimestamp(timezone)}] News job already in progress. Skipping duplicate trigger.`);
    return { status: 'busy', sentCount: 0, articles: [] };
  }

  isJobRunning = true;

  try {
    const todayKey = getDateKey(new Date(), timezone);
    const state = await loadBotState(statePath);

    if (isScheduled && state.lastDailyRunDate === todayKey) {
      console.log(
        `[${logTimestamp(timezone)}] Daily update already sent for ${todayKey}. Skipping duplicate scheduled run.`
      );
      return { status: 'already-ran-today', sentCount: 0, articles: [] };
    }

    const { topic, feedUrl } = resolveActiveFeed(state, rssFeedUrl);
    const limit = resolveMaxArticles(maxArticles);
    console.log(`[${logTimestamp(timezone)}] Fetching latest news for topic: "${topic}"...`);

    const fetchedArticles = await fetchFn(feedUrl);
    if (!Array.isArray(fetchedArticles) || fetchedArticles.length === 0) {
      console.log(`[${logTimestamp(timezone)}] No news articles found for "${topic}".`);
      return { status: 'empty', sentCount: 0, articles: [], topic };
    }

    const newArticles = await filterNewArticles(fetchedArticles, storagePath);
    if (newArticles.length === 0) {
      console.log(
        `[${logTimestamp(timezone)}] All fetched articles for "${topic}" were already sent previously.`
      );
      return { status: 'duplicates', sentCount: 0, articles: [], topic };
    }

    const selectedArticles = newArticles.slice(0, limit);
    if (selectedArticles.length < 5) {
      console.log(
        `[${logTimestamp(timezone)}] Only ${selectedArticles.length} new unique article(s) found (fewer than 5). Sending available updates.`
      );
    }

    // Generate short AI summaries only for the selected articles (gracefully skips if no API key).
    const articlesToSend = await summarizeFn(selectedArticles, { topic, timezone });

    // Send to Telegram first, and persist only after confirmed delivery.
    const isDefaultTopic = topic.toLowerCase() === DEFAULT_TOPIC;
    const messageHeading =
      isDefaultTopic && heading === 'Daily News Update' ? 'Daily AI News Update' : heading;

    await sendFn(bot, chatId, articlesToSend, {
      timezone,
      heading: messageHeading,
      topic: isDefaultTopic ? undefined : topic,
      token,
    });
    await markArticlesAsSent(articlesToSend, storagePath);

    if (isScheduled) {
      const latestState = await loadBotState(statePath);
      await saveBotState({ ...latestState, lastDailyRunDate: todayKey }, statePath);
    }

    console.log(
      `[${logTimestamp(timezone)}] Sent ${articlesToSend.length} article(s) for "${topic}" and updated storage.`
    );
    return { status: 'sent', sentCount: articlesToSend.length, articles: articlesToSend, topic };
  } finally {
    isJobRunning = false;
  }
}

/**
 * Starts the daily cron scheduler for 9:00 AM IST (or configured schedule/timezone).
 * @param {object} config
 * @param {import('node-telegram-bot-api').Api} config.bot
 * @param {string} config.chatId
 * @param {string} [config.token]
 * @param {string} [config.rssFeedUrl]
 * @param {number} [config.maxArticles]
 * @param {string} [config.cronSchedule]
 * @param {string} [config.timezone]
 * @param {string} [config.storagePath]
 * @param {string} [config.statePath]
 * @returns {import('node-cron').ScheduledTask}
 */
function startScheduler({
  bot,
  chatId,
  token,
  rssFeedUrl = DEFAULT_RSS_FEED_URL,
  maxArticles = DEFAULT_MAX_ARTICLES,
  cronSchedule = DEFAULT_CRON_SCHEDULE,
  timezone = DEFAULT_TIMEZONE,
  storagePath = STORAGE_PATH,
  statePath = STATE_PATH,
}) {
  if (!cron.validate(cronSchedule)) {
    throw new Error(`Invalid cron schedule: "${cronSchedule}"`);
  }

  const task = cron.schedule(
    cronSchedule,
    async () => {
      try {
        await runNewsJob({
          bot,
          chatId,
          token,
          rssFeedUrl,
          maxArticles,
          timezone,
          heading: 'Daily News Update',
          isScheduled: true,
          storagePath,
          statePath,
        });
      } catch (error) {
        console.error(`[${logTimestamp(timezone)}] Scheduled news job failed:`, error.message);
      }
    },
    { timezone, noOverlap: true }
  );

  const nextRun = typeof task.getNextRun === 'function' ? task.getNextRun() : null;
  const nextRunText = nextRun ? nextRun.toLocaleString('en-IN', { timeZone: timezone }) : 'unknown';
  console.log(
    `Scheduler active: "${cronSchedule}" (${timezone}). Next run: ${nextRunText} IST.`
  );

  return task;
}

module.exports = {
  DEFAULT_CRON_SCHEDULE,
  DEFAULT_TIMEZONE,
  DEFAULT_MAX_ARTICLES,
  resolveMaxArticles,
  resolveActiveFeed,
  getDateKey,
  runNewsJob,
  startScheduler,
};

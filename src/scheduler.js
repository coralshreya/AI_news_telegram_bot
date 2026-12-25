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

// Stop /latest and the 9 AM cron job from running at the exact same time
let isJobRunning = false;

// Always send at least 5 articles
function resolveMaxArticles(value) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  if (Number.isInteger(parsed) && parsed >= 5) {
    return parsed;
  }
  return DEFAULT_MAX_ARTICLES;
}

// Get date as YYYY-MM-DD in IST for tracking daily runs
function getDateKey(date = new Date(), timezone = DEFAULT_TIMEZONE) {
  return new Intl.DateTimeFormat('en-CA', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    timeZone: timezone,
  }).format(date);
}

function logTimestamp(timezone = DEFAULT_TIMEZONE) {
  return new Intl.DateTimeFormat('en-IN', {
    dateStyle: 'short',
    timeStyle: 'medium',
    hour12: false,
    timeZone: timezone,
  }).format(new Date());
}

// Use the saved /topic if set, otherwise fall back to .env RSS_FEED_URL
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

// Main job: fetch -> dedupe -> summarize -> send -> save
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

    // Don't double-send if the bot restarts right after the 9 AM update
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

    // Only summarize the articles we're actually sending
    const articlesToSend = await summarizeFn(selectedArticles, { topic, timezone });

    // Send first and only save IDs after Telegram succeeds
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

// Schedule daily delivery (default: 9:00 AM IST)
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

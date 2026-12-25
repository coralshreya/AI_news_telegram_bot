require('dotenv').config();

const { DEFAULT_TOPIC, DEFAULT_RSS_FEED_URL, normalizeTopic } = require('./newsFetcher');
const { loadBotState, saveBotState } = require('./duplicateChecker');
const { getSummarizerConfig } = require('./summarizer');
const {
  createTelegramClient,
  createTelegramBot,
  registerBotCommands,
  setupBotCommands,
  sanitizeErrorMessage,
} = require('./telegramService');
const {
  DEFAULT_CRON_SCHEDULE,
  DEFAULT_TIMEZONE,
  resolveMaxArticles,
  runNewsJob,
  startScheduler,
} = require('./scheduler');

/**
 * Ensures required environment variables are set and not left as placeholders.
 * @returns {{token: string, chatId: string}}
 */
function loadCredentials() {
  const token = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const chatId = (process.env.TELEGRAM_CHAT_ID || '').trim();

  if (!token || token === 'your_telegram_bot_token_here') {
    throw new Error(
      'Missing TELEGRAM_BOT_TOKEN. Copy .env.example to .env and add your bot token from @BotFather.'
    );
  }

  if (!chatId || chatId === 'your_telegram_chat_id_here') {
    throw new Error(
      'Missing TELEGRAM_CHAT_ID. Copy .env.example to .env and add your Telegram chat ID.'
    );
  }

  return { token, chatId };
}

/**
 * Logs whether AI summaries are active without ever printing API keys.
 */
function logSummarizerStatus() {
  const config = getSummarizerConfig();
  if (config.enabled) {
    console.log(`AI summaries enabled (${config.provider} / ${config.model}).`);
  } else {
    console.log('AI summaries disabled (add GEMINI_API_KEY or OPENAI_API_KEY to .env to enable).');
  }
}

async function main() {
  const { token, chatId } = loadCredentials();
  const rssFeedUrl = (process.env.RSS_FEED_URL || DEFAULT_RSS_FEED_URL).trim();
  const maxArticles = resolveMaxArticles(process.env.MAX_ARTICLES);
  const cronSchedule = (process.env.CRON_SCHEDULE || DEFAULT_CRON_SCHEDULE).trim();
  const timezone = (process.env.TIMEZONE || DEFAULT_TIMEZONE).trim();

  // Prevent unhandled async rejections from crashing the long-running bot process.
  process.on('unhandledRejection', (reason) => {
    const message = reason && reason.message ? reason.message : String(reason);
    console.error('Unhandled promise rejection:', sanitizeErrorMessage(message, token));
  });

  logSummarizerStatus();

  // One-time immediate delivery mode: node src/index.js --run-now
  if (process.argv.includes('--run-now')) {
    const api = createTelegramClient(token);
    console.log('Running one-time news delivery (--run-now)...');
    await runNewsJob({
      bot: api,
      chatId,
      token,
      rssFeedUrl,
      maxArticles,
      timezone,
      heading: 'Latest News Update',
    });
    return;
  }

  // Full bot mode: daily 9:00 AM IST scheduler + interactive /start, /help, /latest, /topic commands.
  const bot = createTelegramBot(token);

  setupBotCommands(bot, {
    chatId,
    token,
    onLatest: () =>
      runNewsJob({
        bot: bot.api,
        chatId,
        token,
        rssFeedUrl,
        maxArticles,
        timezone,
        heading: 'Latest News Update',
      }),
    onGetTopic: async () => {
      const state = await loadBotState();
      return state.topic || DEFAULT_TOPIC;
    },
    onSetTopic: async (rawTopic) => {
      const cleanTopic = normalizeTopic(rawTopic) || DEFAULT_TOPIC;
      const state = await loadBotState();
      await saveBotState({ ...state, topic: cleanTopic });
      console.log(`Topic updated to "${cleanTopic}".`);
      return cleanTopic;
    },
    onResetTopic: async () => {
      const state = await loadBotState();
      const nextState = { ...state };
      delete nextState.topic;
      await saveBotState(nextState);
      console.log(`Topic reset to default ("${DEFAULT_TOPIC}").`);
      return DEFAULT_TOPIC;
    },
  });

  const task = startScheduler({
    bot: bot.api,
    chatId,
    token,
    rssFeedUrl,
    maxArticles,
    cronSchedule,
    timezone,
  });

  const shutdown = async () => {
    console.log('\nStopping AI News Telegram Bot...');
    task.destroy();
    bot.stop();
    await bot.close().catch(() => {});
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  await registerBotCommands(bot, token);
  console.log('AI News Telegram Bot is live! Listening for /start, /help, /latest, and /topic...');

  // Long-polling stays active until stop() is called and auto-retries transient network errors.
  await bot.startPolling();
}

main().catch((error) => {
  const token = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  console.error('Bot error:', sanitizeErrorMessage(error.message || String(error), token));
  process.exit(1);
});

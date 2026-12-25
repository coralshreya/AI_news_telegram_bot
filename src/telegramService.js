const {
  Api,
  Bot,
  InlineKeyboardBuilder,
  TelegramApiError,
  NetworkError,
  TimeoutError,
} = require('node-telegram-bot-api');

const TELEGRAM_MAX_MESSAGE_LENGTH = 4096;
const PRESET_TOPICS = [
  'Artificial Intelligence',
  'Robotics',
  'Startups',
  'Cybersecurity',
  'Cloud Computing',
  'Space Tech',
];

/**
 * Escapes HTML special characters so headlines and summaries never break Telegram formatting.
 * @param {string} text
 * @returns {string}
 */
function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Redacts the bot token from error text so credentials are never leaked in logs.
 * @param {string} message
 * @param {string} [token]
 * @returns {string}
 */
function sanitizeErrorMessage(message, token) {
  let safe = String(message || '');
  if (token && String(token).trim()) {
    safe = safe.split(String(token).trim()).join('[REDACTED]');
  }
  return safe.replace(/\/bot\d+:[A-Za-z0-9_-]+/g, '/bot[REDACTED]');
}

/**
 * Formats Telegram API/network errors into clear, safe messages.
 * @param {unknown} error
 * @param {string} [token]
 * @returns {string}
 */
function formatTelegramError(error, token) {
  if (error instanceof TelegramApiError) {
    const code = error.errorCode ? ` (${error.errorCode})` : '';
    return sanitizeErrorMessage(`Telegram API error${code}: ${error.message}`, token);
  }
  if (error instanceof TimeoutError) {
    return 'Telegram request timed out. Check your internet connection and try again.';
  }
  if (error instanceof NetworkError) {
    return sanitizeErrorMessage(`Telegram network error: ${error.message}`, token);
  }
  const message = error && error.message ? error.message : String(error);
  return sanitizeErrorMessage(`Telegram error: ${message}`, token);
}

/**
 * Formats an article publication date in IST for display in Telegram messages.
 * @param {string} [pubDate]
 * @param {string} [timezone]
 * @returns {string}
 */
function formatArticleDate(pubDate, timezone = 'Asia/Kolkata') {
  if (!pubDate) return '';
  const parsed = new Date(pubDate);
  if (Number.isNaN(parsed.getTime())) return '';

  return new Intl.DateTimeFormat('en-IN', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: timezone,
  }).format(parsed);
}

/**
 * Builds an inline keyboard with preset news topics (2 buttons per row).
 * @returns {object}
 */
function buildTopicKeyboard() {
  const kb = new InlineKeyboardBuilder();
  PRESET_TOPICS.forEach((topic, idx) => {
    kb.text(topic, `topic:${topic}`);
    if (idx % 2 === 1 && idx < PRESET_TOPICS.length - 1) {
      kb.row();
    }
  });
  return kb.build();
}

/**
 * Creates a Telegram Bot API client (send-only, no polling required).
 * Uses node-telegram-bot-api v2's `Api` class.
 * @param {string} token
 * @returns {Api}
 */
function createTelegramClient(token) {
  if (!token || !String(token).trim()) {
    throw new Error('TELEGRAM_BOT_TOKEN is missing. Please add it to your .env file.');
  }

  return new Api(String(token).trim());
}

/**
 * Creates a Telegram Bot instance capable of receiving commands via polling.
 * Uses node-telegram-bot-api v2's `Bot` class.
 * @param {string} token
 * @returns {Bot}
 */
function createTelegramBot(token) {
  if (!token || !String(token).trim()) {
    throw new Error('TELEGRAM_BOT_TOKEN is missing. Please add it to your .env file.');
  }

  return new Bot(String(token).trim());
}

/**
 * Formats articles into HTML message chunks that fit Telegram's 4096-character limit.
 * @param {Array<{title: string, link: string, pubDate?: string, source?: string, summary?: string}>} articles
 * @param {object} [options]
 * @param {string} [options.timezone]
 * @param {string} [options.heading]
 * @param {string} [options.topic]
 * @returns {string[]}
 */
function formatNewsMessages(articles, options = {}) {
  const timezone = options.timezone || 'Asia/Kolkata';
  const heading = options.heading || 'Daily AI News Update';
  const dateLabel = new Intl.DateTimeFormat('en-IN', {
    dateStyle: 'medium',
    timeZone: timezone,
  }).format(new Date());

  const topicLine = options.topic ? `\nTopic: <b>${escapeHtml(options.topic)}</b>` : '';
  const header = `<b>🤖 ${escapeHtml(heading)}</b>\n<i>${escapeHtml(dateLabel)}</i>${topicLine}\n`;

  const lines = articles.map((article, index) => {
    const safeTitle = escapeHtml(article.title);
    const safeLink = escapeHtml(article.link);
    const articleDate = formatArticleDate(article.pubDate, timezone);
    const dateSuffix = articleDate ? `\n   <i>${escapeHtml(articleDate)}</i>` : '';
    const summarySuffix = article.summary ? `\n   ${escapeHtml(article.summary)}` : '';
    return `${index + 1}. <a href="${safeLink}">${safeTitle}</a>${dateSuffix}${summarySuffix}`;
  });

  const chunks = [];
  let currentMessage = header;

  for (const line of lines) {
    const candidate = `${currentMessage}\n${line}`;
    if (candidate.length > TELEGRAM_MAX_MESSAGE_LENGTH && currentMessage !== header) {
      chunks.push(currentMessage.trim());
      currentMessage = `${header}\n${line}`;
    } else {
      currentMessage = candidate;
    }
  }

  if (currentMessage.trim()) {
    chunks.push(currentMessage.trim());
  }

  return chunks;
}

/**
 * Sends a digest of news articles to the configured Telegram chat.
 * @param {Api} api
 * @param {string|number} chatId
 * @param {Array<{title: string, link: string, pubDate?: string, source?: string, summary?: string}>} articles
 * @param {object} [options]
 * @param {string} [options.timezone]
 * @param {string} [options.heading]
 * @param {string} [options.topic]
 * @param {string} [options.token] - Used only to redact credentials from error messages.
 * @returns {Promise<void>}
 */
async function sendNewsDigest(api, chatId, articles, options = {}) {
  if (!chatId || !String(chatId).trim()) {
    throw new Error('TELEGRAM_CHAT_ID is missing. Please add it to your .env file.');
  }

  if (!Array.isArray(articles) || articles.length === 0) {
    return;
  }

  const messages = formatNewsMessages(articles, options);

  try {
    for (const message of messages) {
      await api.sendMessage({
        chat_id: String(chatId).trim(),
        text: message,
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
      });
    }
  } catch (error) {
    throw new Error(formatTelegramError(error, options.token));
  }
}

/**
 * Registers the bot's command menu so users see /start, /help, /latest, and /topic in Telegram.
 * @param {Bot} bot
 * @param {string} [token]
 * @returns {Promise<void>}
 */
async function registerBotCommands(bot, token) {
  try {
    await bot.api.setMyCommands({
      commands: [
        { command: 'start', description: 'Introduce the AI News Bot' },
        { command: 'help', description: 'Show available commands and schedule' },
        { command: 'latest', description: 'Fetch and send the latest unseen news' },
        { command: 'topic', description: 'View or change your news topic' },
      ],
    });
  } catch (error) {
    console.warn('Could not register Telegram command menu:', formatTelegramError(error, token));
  }
}

/**
 * Wires up /start, /help, /latest, /topic commands, inline topic buttons, and a safe error boundary.
 * @param {Bot} bot
 * @param {object} options
 * @param {string} options.chatId - Authorized Telegram chat ID for updates and topic changes.
 * @param {string} [options.token] - Used only to redact secrets in logs.
 * @param {() => Promise<{status: string, sentCount: number, topic?: string}>} options.onLatest
 * @param {() => Promise<string>} [options.onGetTopic]
 * @param {(topic: string) => Promise<string>} [options.onSetTopic]
 * @param {() => Promise<string>} [options.onResetTopic]
 * @returns {void}
 */
function setupBotCommands(
  bot,
  { chatId, token, onLatest, onGetTopic, onSetTopic, onResetTopic }
) {
  const authorizedChatId = String(chatId || '').trim();

  function isAuthorized(ctx) {
    const requesterChatId = ctx.chatId !== undefined ? String(ctx.chatId) : '';
    return !authorizedChatId || requesterChatId === authorizedChatId;
  }

  bot.catch((error, ctx) => {
    const updateId = ctx && ctx.update ? ctx.update.update_id : 'unknown';
    console.error(
      `[Telegram] Error handling update ${updateId}:`,
      formatTelegramError(error, token)
    );
  });

  bot.command('start', async (ctx) => {
    await ctx.reply({
      text: [
        '<b>🤖 Welcome to AI News Telegram Bot!</b>',
        '',
        'I fetch the latest headlines from Google News RSS and deliver at least 5 unique articles with clickable links (and short AI summaries when configured) every day at <b>9:00 AM IST</b>.',
        '',
        '<b>Commands:</b>',
        '/latest — Fetch and send the latest unseen news now',
        '/topic — View or choose your news topic',
        '/help — View usage details and schedule info',
      ].join('\n'),
      parse_mode: 'HTML',
    });
  });

  bot.command('help', async (ctx) => {
    await ctx.reply({
      text: [
        '<b>ℹ️ AI News Bot Help</b>',
        '',
        '<b>/start</b> — Introduction and quick overview',
        '<b>/help</b> — Show this command reference',
        '<b>/latest</b> — Fetch and send at least 5 new headlines right now',
        '<b>/topic</b> — View current topic & pick from preset buttons',
        '<b>/topic &lt;keyword&gt;</b> — Switch to a custom topic (e.g., <code>/topic robotics</code>)',
        '<b>/topic reset</b> — Reset to the default AI topic',
        '',
        '<b>Automatic Schedule:</b> Daily at 9:00 AM IST (Asia/Kolkata)',
        '<b>Duplicate Protection:</b> Previously sent articles are saved persistently so they are never sent twice.',
      ].join('\n'),
      parse_mode: 'HTML',
    });
  });

  bot.command('topic', async (ctx) => {
    if (!isAuthorized(ctx)) {
      await ctx.reply({
        text: 'This bot is configured to manage topics only from its authorized chat.',
      });
      return;
    }

    const arg = typeof ctx.match === 'string' ? ctx.match.trim() : '';

    if (!arg) {
      const currentTopic = onGetTopic ? await onGetTopic() : 'artificial intelligence';
      await ctx.reply({
        text: [
          `<b>🧭 Current Topic:</b> ${escapeHtml(currentTopic)}`,
          '',
          'Tap a preset below, send a custom topic like:',
          '<code>/topic quantum computing</code>',
          'or reset to default with <code>/topic reset</code>.',
        ].join('\n'),
        parse_mode: 'HTML',
        reply_markup: buildTopicKeyboard(),
      });
      return;
    }

    if (arg.toLowerCase() === 'reset') {
      const resetTopic = onResetTopic ? await onResetTopic() : 'artificial intelligence';
      await ctx.reply({
        text: `✅ Topic reset to default: <b>${escapeHtml(resetTopic)}</b>\nSend /latest to fetch stories now.`,
        parse_mode: 'HTML',
      });
      return;
    }

    const savedTopic = onSetTopic ? await onSetTopic(arg) : arg;
    await ctx.reply({
      text: `✅ Topic updated to <b>${escapeHtml(savedTopic)}</b>!\nYour daily 9:00 AM IST digest and /latest will now fetch news for this topic.`,
      parse_mode: 'HTML',
    });
  });

  bot.on('callback_query', async (ctx) => {
    const data = ctx.callbackQuery && ctx.callbackQuery.data ? String(ctx.callbackQuery.data) : '';
    if (!data.startsWith('topic:')) {
      return;
    }

    if (!isAuthorized(ctx)) {
      await ctx.answerCallbackQuery({ text: 'Unauthorized chat.' });
      return;
    }

    const chosenTopic = data.slice('topic:'.length).trim();
    if (!chosenTopic) {
      await ctx.answerCallbackQuery({ text: 'Invalid topic.' });
      return;
    }

    const savedTopic = onSetTopic ? await onSetTopic(chosenTopic) : chosenTopic;
    await ctx.answerCallbackQuery({ text: `Topic set to ${savedTopic}` });
    await ctx.reply({
      text: `✅ Topic updated to <b>${escapeHtml(savedTopic)}</b>!\nSend /latest to fetch stories now.`,
      parse_mode: 'HTML',
    });
  });

  bot.command('latest', async (ctx) => {
    if (!isAuthorized(ctx)) {
      await ctx.reply({
        text: 'This bot is configured to deliver news updates only to its authorized chat.',
      });
      return;
    }

    try {
      const result = await onLatest();

      if (result.status === 'busy') {
        await ctx.reply({
          text: '⏳ A news update is already running. Please wait a moment and try again.',
        });
      } else if (result.status === 'empty') {
        const label = result.topic ? ` for "${result.topic}"` : '';
        await ctx.reply({
          text: `⚠️ Google News RSS returned no articles${label} right now. Please try again later or change your /topic.`,
        });
      } else if (result.status === 'duplicates') {
        await ctx.reply({
          text: '✅ You are all caught up! No new articles since the last update.',
        });
      }
    } catch (error) {
      console.error('[Telegram] /latest command failed:', formatTelegramError(error, token));
      await ctx.reply({
        text: '⚠️ Could not fetch or send the latest news right now. Please check the bot logs and try again later.',
      });
    }
  });
}

module.exports = {
  PRESET_TOPICS,
  escapeHtml,
  sanitizeErrorMessage,
  formatTelegramError,
  formatArticleDate,
  buildTopicKeyboard,
  createTelegramClient,
  createTelegramBot,
  formatNewsMessages,
  sendNewsDigest,
  registerBotCommands,
  setupBotCommands,
};

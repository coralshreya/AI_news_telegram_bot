const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const {
  fetchAINews,
  normalizeFeedItems,
  formatFetchError,
  buildGoogleNewsRssUrl,
  normalizeTopic,
  extractSnippet,
} = require('../src/newsFetcher');
const {
  loadSentArticles,
  filterNewArticles,
  markArticlesAsSent,
  loadBotState,
  saveBotState,
} = require('../src/duplicateChecker');
const {
  escapeHtml,
  sanitizeErrorMessage,
  formatTelegramError,
  formatNewsMessages,
  sendNewsDigest,
  createTelegramBot,
  setupBotCommands,
} = require('../src/telegramService');
const {
  resolveMaxArticles,
  resolveActiveFeed,
  getDateKey,
  runNewsJob,
  startScheduler,
} = require('../src/scheduler');
const {
  getSummarizerConfig,
  parseSummaryResponse,
  summarizeArticles,
  redactApiKey,
} = require('../src/summarizer');

async function makeTempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'ai-news-bot-test-'));
}

test('newsFetcher normalizes items, preserves pubDate/snippets, and builds topic RSS URLs', () => {
  assert.equal(normalizeTopic('  quantum   computing  '), 'quantum computing');
  assert.match(buildGoogleNewsRssUrl('robotics & ai'), /q=robotics%20%26%20ai/);
  assert.equal(extractSnippet('<p>AI <b>breakthrough</b> today &amp; tomorrow.</p>', 'Different Title'), 'AI breakthrough today & tomorrow.');
  assert.equal(extractSnippet('Exact Same Headline', 'Exact Same Headline'), '');

  const items = normalizeFeedItems([
    {
      guid: 'g1',
      title: 'AI Breakthrough',
      link: 'https://example.com/1',
      isoDate: '2026-12-25T10:00:00.000Z',
      source: { _: 'Reuters' },
      contentSnippet: 'Researchers unveiled a faster model.',
    },
    { guid: 'g1', title: 'Duplicate ID', link: 'https://example.com/1-dup' },
    { guid: 'g2', title: 'Duplicate Link', link: 'https://example.com/1' },
    { guid: 'g3', title: '', link: 'https://example.com/missing-title' },
    { guid: 'g4', title: 'Missing Link' },
    {
      guid: 'g5',
      title: 'Second Valid Headline',
      link: 'https://example.com/2',
      pubDate: 'Fri, 25 Dec 2026 09:00:00 GMT',
      source: 'TechCrunch',
    },
  ]);

  assert.equal(items.length, 2);
  assert.equal(items[0].pubDate, '2026-12-25T10:00:00.000Z');
  assert.equal(items[0].source, 'Reuters');
  assert.equal(items[0].snippet, 'Researchers unveiled a faster model.');
  assert.equal(items[1].source, 'TechCrunch');
});

test('newsFetcher handles empty feeds and network errors gracefully', async () => {
  const emptyResult = await fetchAINews('https://example.com/rss', {
    rssParser: { parseURL: async () => ({ items: [] }) },
  });
  assert.deepEqual(emptyResult, []);

  await assert.rejects(
    () =>
      fetchAINews('https://example.com/rss', {
        rssParser: {
          parseURL: async () => {
            const err = new Error('getaddrinfo ENOTFOUND news.google.com');
            err.code = 'ENOTFOUND';
            throw err;
          },
        },
      }),
    /check internet connection/i
  );

  const timeoutErr = formatFetchError(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }), 'https://x');
  assert.match(timeoutErr.message, /timed out/i);
});

test('duplicateChecker prevents duplicate IDs and links and persists across reloads', async () => {
  const dir = await makeTempDir();
  const storagePath = path.join(dir, 'sent-articles.json');
  const statePath = path.join(dir, 'bot-state.json');

  try {
    const batch = [
      { id: 'id-1', title: 'One', link: 'https://example.com/1', pubDate: '2026-12-25T08:00:00Z' },
      { id: 'id-2', title: 'Two', link: 'https://example.com/2' },
      { id: 'id-1', title: 'One dup', link: 'https://example.com/1-other' },
    ];

    const first = await filterNewArticles(batch, storagePath);
    assert.equal(first.length, 2);

    await markArticlesAsSent(first, storagePath);
    const saved = await loadSentArticles(storagePath);
    assert.equal(saved.length, 2);
    assert.equal(saved[0].pubDate, '2026-12-25T08:00:00Z');

    const repeat = await filterNewArticles(
      [{ id: 'id-99', title: 'Same link', link: 'https://example.com/1' }],
      storagePath
    );
    assert.equal(repeat.length, 0);

    await saveBotState({ lastDailyRunDate: '2026-12-25', topic: 'robotics' }, statePath);
    const state = await loadBotState(statePath);
    assert.equal(state.lastDailyRunDate, '2026-12-25');
    assert.equal(state.topic, 'robotics');

    await fs.writeFile(storagePath, '{bad json', 'utf8');
    await assert.rejects(() => loadSentArticles(storagePath), /Failed to read sent articles storage/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('summarizer parses Gemini/OpenAI responses, redacts keys, and falls back safely', async () => {
  assert.equal(getSummarizerConfig({}).enabled, false);
  assert.equal(getSummarizerConfig({ GEMINI_API_KEY: 'your_gemini_api_key_here' }).enabled, false);
  assert.equal(getSummarizerConfig({ GEMINI_API_KEY: 'k1', AI_SUMMARY_ENABLED: 'false' }).enabled, false);

  const geminiCfg = getSummarizerConfig({ GEMINI_API_KEY: 'real-gemini-key' });
  assert.equal(geminiCfg.enabled, true);
  assert.equal(geminiCfg.provider, 'gemini');

  const openaiCfg = getSummarizerConfig({ OPENAI_API_KEY: 'real-openai-key' });
  assert.equal(openaiCfg.enabled, true);
  assert.equal(openaiCfg.provider, 'openai');

  const parsed = parseSummaryResponse('```json\n[{"index": 1, "summary": "Short summary."}]\n```');
  assert.equal(parsed.get(1), 'Short summary.');
  assert.equal(redactApiKey('err secret-123', 'secret-123'), 'err [REDACTED]');

  const articles = [
    { id: '1', title: 'Story One', link: 'https://example.com/1' },
    { id: '2', title: 'Story Two', link: 'https://example.com/2' },
  ];

  // Disabled config returns articles unchanged.
  const unchanged = await summarizeArticles(articles, { config: { enabled: false } });
  assert.equal(unchanged[0].summary, undefined);

  // Gemini happy path verifies x-goog-api-key header (not URL query string).
  let seenHeaders = null;
  let seenUrl = '';
  const withGemini = await summarizeArticles(articles, {
    config: { enabled: true, provider: 'gemini', apiKey: 'test-key-g', model: 'gemini-3.5-flash-lite' },
    fetchImpl: async (url, init) => {
      seenUrl = url;
      seenHeaders = init.headers;
      return {
        ok: true,
        json: async () => ({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify([
                      { index: 1, summary: 'First story concise summary.' },
                      { index: 2, summary: 'Second story concise summary.' },
                    ]),
                  },
                ],
              },
            },
          ],
        }),
      };
    },
  });
  assert.equal(seenHeaders['x-goog-api-key'], 'test-key-g');
  assert.doesNotMatch(seenUrl, /test-key-g/);
  assert.equal(withGemini[0].summary, 'First story concise summary.');
  assert.equal(withGemini[1].summary, 'Second story concise summary.');

  // OpenAI happy path.
  const withOpenAI = await summarizeArticles(articles, {
    config: { enabled: true, provider: 'openai', apiKey: 'test-key-o', model: 'gpt-4o-mini' },
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        choices: [
          {
            message: {
              content: '[{"index": 1, "summary": "OpenAI summary one."}]',
            },
          },
        ],
      }),
    }),
  });
  assert.equal(withOpenAI[0].summary, 'OpenAI summary one.');
  assert.equal(withOpenAI[1].summary, undefined);

  // API failure falls back to articles without crashing.
  const fallback = await summarizeArticles(articles, {
    config: { enabled: true, provider: 'gemini', apiKey: 'test-key-err' },
    fetchImpl: async () => ({ ok: false, status: 500 }),
  });
  assert.equal(fallback.length, 2);
  assert.equal(fallback[0].summary, undefined);
});

test('telegramService escapes HTML, displays summaries/topics, redacts tokens, and sends v2 payload', async () => {
  const token = '123456:SECRET_TOKEN_VALUE';
  assert.equal(escapeHtml('<a & "b">'), '&lt;a &amp; &quot;b&quot;&gt;');
  assert.equal(
    sanitizeErrorMessage(`Request failed: https://api.telegram.org/bot${token}/sendMessage`, token),
    'Request failed: https://api.telegram.org/bot[REDACTED]/sendMessage'
  );
  assert.doesNotMatch(formatTelegramError(new Error(`boom ${token}`), token), /SECRET_TOKEN_VALUE/);

  const messages = formatNewsMessages(
    [
      {
        title: 'AI <Update> & News',
        link: 'https://example.com/a?x=1&y=2',
        pubDate: '2026-12-25T03:30:00Z',
        summary: 'Summary with <tags> & details.',
      },
    ],
    { timezone: 'Asia/Kolkata', heading: 'Latest News Update', topic: 'Robotics' }
  );
  assert.equal(messages.length, 1);
  assert.match(messages[0], /Topic: <b>Robotics<\/b>/);
  assert.match(messages[0], /AI &lt;Update&gt; &amp; News/);
  assert.match(messages[0], /Summary with &lt;tags&gt; &amp; details\./);
  assert.match(messages[0], /25 Dec 2026/);

  const calls = [];
  await sendNewsDigest(
    { sendMessage: async (params) => calls.push(params) },
    '42',
    [{ title: 'Headline', link: 'https://example.com/h' }],
    { timezone: 'Asia/Kolkata', token }
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].chat_id, '42');
  assert.equal(calls[0].parse_mode, 'HTML');
  assert.deepEqual(calls[0].link_preview_options, { is_disabled: true });
});

test('bot commands handle /start, /help, /latest, /topic, preset buttons, and unauthorized chats', async () => {
  const bot = createTelegramBot('123456:TEST_TOKEN');
  let latestCalls = 0;
  let nextResult = { status: 'sent', sentCount: 5, topic: 'artificial intelligence' };
  let activeTopic = 'artificial intelligence';

  setupBotCommands(bot, {
    chatId: '1001',
    token: '123456:TEST_TOKEN',
    onLatest: async () => {
      latestCalls += 1;
      return nextResult;
    },
    onGetTopic: async () => activeTopic,
    onSetTopic: async (topic) => {
      activeTopic = topic;
      return activeTopic;
    },
    onResetTopic: async () => {
      activeTopic = 'artificial intelligence';
      return activeTopic;
    },
  });

  const replies = [];
  const callbackAnswers = [];
  bot.api.sendMessage = async (params) => {
    replies.push(params);
    return { message_id: replies.length, chat: { id: Number(params.chat_id) }, date: 0 };
  };
  bot.api.answerCallbackQuery = async (params) => {
    callbackAnswers.push(params);
    return true;
  };
  bot.init = async () => {};

  const sendCmd = async (text, chatId = 1001, updateId = 1) => {
    await bot.handleUpdate({
      update_id: updateId,
      message: {
        message_id: updateId,
        date: 0,
        text,
        chat: { id: chatId, type: 'private' },
        from: { id: chatId, is_bot: false, first_name: 'Tester' },
      },
    });
  };

  await sendCmd('/start', 1001, 1);
  assert.match(replies.at(-1).text, /Welcome to AI News Telegram Bot/);

  await sendCmd('/help', 1001, 2);
  assert.match(replies.at(-1).text, /\/topic/);

  await sendCmd('/topic', 1001, 3);
  assert.match(replies.at(-1).text, /Current Topic/);
  assert.ok(replies.at(-1).reply_markup && replies.at(-1).reply_markup.inline_keyboard);

  await sendCmd('/topic robotics', 9999, 4);
  assert.equal(activeTopic, 'artificial intelligence');
  assert.match(replies.at(-1).text, /authorized chat/i);

  await sendCmd('/topic robotics', 1001, 5);
  assert.equal(activeTopic, 'robotics');
  assert.match(replies.at(-1).text, /robotics/);

  // Preset inline button tap
  await bot.handleUpdate({
    update_id: 6,
    callback_query: {
      id: 'cb-1',
      from: { id: 1001, is_bot: false, first_name: 'Tester' },
      chat_instance: 'ci',
      data: 'topic:Cybersecurity',
      message: { message_id: 3, date: 0, chat: { id: 1001, type: 'private' } },
    },
  });
  assert.equal(activeTopic, 'Cybersecurity');
  assert.match(callbackAnswers.at(-1).text, /Cybersecurity/);

  await sendCmd('/topic reset', 1001, 7);
  assert.equal(activeTopic, 'artificial intelligence');

  await sendCmd('/latest', 9999, 8);
  assert.equal(latestCalls, 0);
  assert.match(replies.at(-1).text, /authorized chat/i);

  await sendCmd('/latest', 1001, 9);
  assert.equal(latestCalls, 1);

  nextResult = { status: 'duplicates', sentCount: 0 };
  await sendCmd('/latest', 1001, 10);
  assert.match(replies.at(-1).text, /all caught up/i);

  nextResult = { status: 'empty', sentCount: 0, topic: 'niche topic' };
  await sendCmd('/latest', 1001, 11);
  assert.match(replies.at(-1).text, /niche topic/);
});

test('scheduler uses saved topic, summarizes only selected articles, and prevents duplicate daily runs', async () => {
  const dir = await makeTempDir();
  const storagePath = path.join(dir, 'sent-articles.json');
  const statePath = path.join(dir, 'bot-state.json');

  try {
    assert.equal(resolveMaxArticles(undefined), 5);
    assert.equal(resolveMaxArticles('2'), 5);
    assert.equal(resolveMaxArticles('7'), 7);
    assert.match(getDateKey(new Date('2026-12-25T03:30:00Z'), 'Asia/Kolkata'), /^\d{4}-\d{2}-\d{2}$/);

    await saveBotState({ topic: 'quantum computing' }, statePath);
    const activeFeed = resolveActiveFeed({ topic: 'quantum computing' });
    assert.equal(activeFeed.topic, 'quantum computing');
    assert.match(activeFeed.feedUrl, /quantum%20computing/);

    const sampleFeed = Array.from({ length: 6 }, (_, i) => ({
      id: `art-${i + 1}`,
      title: `QC Article ${i + 1}`,
      link: `https://example.com/art-${i + 1}`,
      pubDate: '2026-12-25T02:00:00Z',
    }));

    let seenFeedUrl = '';
    let summarizedCount = 0;
    let sentArticles = [];
    let sentOptions = null;

    const first = await runNewsJob({
      bot: {},
      chatId: '1001',
      isScheduled: true,
      storagePath,
      statePath,
      fetchFn: async (url) => {
        seenFeedUrl = url;
        return sampleFeed;
      },
      summarizeFn: async (articles) => {
        summarizedCount = articles.length;
        return articles.map((a) => ({ ...a, summary: `Summary for ${a.title}` }));
      },
      sendFn: async (_bot, _chatId, articles, options) => {
        sentArticles = articles;
        sentOptions = options;
      },
    });
    assert.equal(first.status, 'sent');
    assert.equal(first.sentCount, 5);
    assert.match(seenFeedUrl, /quantum%20computing/);
    assert.equal(summarizedCount, 5);
    assert.equal(sentArticles[0].summary, 'Summary for QC Article 1');
    assert.equal(sentOptions.topic, 'quantum computing');

    const second = await runNewsJob({
      bot: {},
      chatId: '1001',
      isScheduled: true,
      storagePath,
      statePath,
      fetchFn: async () => sampleFeed,
      sendFn: async () => {
        throw new Error('Should not send twice on same day');
      },
    });
    assert.equal(second.status, 'already-ran-today');

    await assert.rejects(
      () =>
        runNewsJob({
          bot: {},
          chatId: '1001',
          isScheduled: false,
          storagePath,
          statePath,
          fetchFn: async () => [sampleFeed[5]],
          summarizeFn: async (a) => a,
          sendFn: async () => {
            throw new Error('Simulated Telegram outage');
          },
        }),
      /Simulated Telegram outage/
    );
    const remaining = await filterNewArticles([sampleFeed[5]], storagePath);
    assert.equal(remaining.length, 1);

    const task = startScheduler({
      bot: {},
      chatId: '1001',
      cronSchedule: '0 9 * * *',
      timezone: 'Asia/Kolkata',
      storagePath,
      statePath,
    });
    assert.equal(typeof task.destroy, 'function');
    assert.ok(task.getNextRun() instanceof Date);
    task.destroy();
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

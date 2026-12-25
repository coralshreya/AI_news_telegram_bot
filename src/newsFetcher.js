const Parser = require('rss-parser');

const DEFAULT_TOPIC = 'artificial intelligence';
const MAX_TOPIC_LENGTH = 80;
const DEFAULT_RSS_FEED_URL = buildGoogleNewsRssUrl(DEFAULT_TOPIC);

const parser = new Parser({
  timeout: 15000,
  customFields: {
    item: ['source'],
  },
});

// Clean up user input for /topic (trim spaces and cap length)
function normalizeTopic(rawTopic) {
  const cleaned = String(rawTopic || '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) {
    return '';
  }

  return cleaned.slice(0, MAX_TOPIC_LENGTH).trim();
}

// Build a Google News RSS URL for whatever topic the user picked
function buildGoogleNewsRssUrl(topic = DEFAULT_TOPIC) {
  const safeTopic = normalizeTopic(topic) || DEFAULT_TOPIC;
  const query = encodeURIComponent(safeTopic);
  return `https://news.google.com/rss/search?q=${query}&hl=en-IN&gl=IN&ceid=IN:en`;
}

// Strip HTML tags/entities from RSS description snippets
function extractSnippet(rawText, title) {
  if (!rawText) return '';
  const plain = String(rawText)
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();

  if (!plain) return '';

  // Skip snippet if it just repeats the headline
  const normalizedTitle = String(title || '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (plain.toLowerCase() === normalizedTitle) {
    return '';
  }

  return plain.slice(0, 400);
}

function getArticleId(item) {
  return String(item.guid || item.link || item.title || '').trim();
}

function getSourceName(item) {
  if (!item.source) return '';
  if (typeof item.source === 'string') return item.source.trim();
  if (typeof item.source._ === 'string') return item.source._.trim();
  return '';
}

// Turn network/RSS errors into readable messages
function formatFetchError(error, feedUrl) {
  const code = error && error.code ? String(error.code) : '';
  const message = error && error.message ? error.message : String(error);

  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return new Error(`Unable to reach RSS host (check internet connection or DNS): ${feedUrl}`);
  }
  if (code === 'ECONNREFUSED' || code === 'ECONNRESET') {
    return new Error(`Connection to Google News RSS was interrupted (${code}).`);
  }
  if (code === 'ETIMEDOUT' || /timed? out/i.test(message)) {
    return new Error('Timed out while fetching Google News RSS. Please try again later.');
  }
  if (/Status code \d+/i.test(message)) {
    return new Error(`Google News RSS returned an HTTP error: ${message}`);
  }
  return new Error(`Failed to fetch or parse RSS feed: ${message}`);
}

// Filter out broken entries and duplicates within the same feed response
function normalizeFeedItems(rawItems) {
  if (!Array.isArray(rawItems)) {
    return [];
  }

  const seenIds = new Set();
  const seenLinks = new Set();
  const articles = [];

  for (const item of rawItems) {
    if (!item || typeof item !== 'object') {
      continue;
    }

    const title = String(item.title || '').trim();
    const link = String(item.link || '').trim();
    const id = getArticleId(item);

    if (!title || !link || !id || seenIds.has(id) || seenLinks.has(link)) {
      continue;
    }

    seenIds.add(id);
    seenLinks.add(link);
    articles.push({
      id,
      title,
      link,
      pubDate: String(item.isoDate || item.pubDate || '').trim(),
      source: getSourceName(item),
      snippet: extractSnippet(item.contentSnippet || item.content || item.summary || '', title),
    });
  }

  return articles;
}

// Fetch latest news from Google News RSS
async function fetchAINews(feedUrl = DEFAULT_RSS_FEED_URL, options = {}) {
  const activeParser = options.rssParser || parser;
  let feed;

  try {
    feed = await activeParser.parseURL(feedUrl);
  } catch (error) {
    throw formatFetchError(error, feedUrl);
  }

  if (!feed || !Array.isArray(feed.items)) {
    return [];
  }

  return normalizeFeedItems(feed.items);
}

module.exports = {
  DEFAULT_TOPIC,
  DEFAULT_RSS_FEED_URL,
  normalizeTopic,
  buildGoogleNewsRssUrl,
  extractSnippet,
  fetchAINews,
  normalizeFeedItems,
  formatFetchError,
};

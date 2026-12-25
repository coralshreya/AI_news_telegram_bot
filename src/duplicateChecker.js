const fs = require('fs/promises');
const path = require('path');

const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(__dirname, '..', 'data');
const STORAGE_PATH = path.join(DATA_DIR, 'sent-articles.json');
const STATE_PATH = path.join(DATA_DIR, 'bot-state.json');
const MAX_STORED_ARTICLES = 500;

/**
 * Writes JSON safely using a temp file and rename so crashes never corrupt stored data.
 * @param {string} filePath
 * @param {unknown} data
 * @returns {Promise<void>}
 */
async function writeJsonAtomically(filePath, data) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tempPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  await fs.rename(tempPath, filePath);
}

/**
 * Loads the list of previously sent articles from persistent JSON storage.
 * @param {string} [storagePath]
 * @returns {Promise<Array<{id: string, title?: string, link?: string, pubDate?: string, sentAt?: string} | string>>}
 */
async function loadSentArticles(storagePath = STORAGE_PATH) {
  try {
    const content = await fs.readFile(storagePath, 'utf8');
    if (!content.trim()) {
      return [];
    }

    const parsed = JSON.parse(content);
    if (!Array.isArray(parsed)) {
      throw new Error('Expected a JSON array of sent articles.');
    }
    return parsed;
  } catch (error) {
    if (error.code === 'ENOENT') {
      return [];
    }
    throw new Error(`Failed to read sent articles storage at ${storagePath}: ${error.message}`);
  }
}

/**
 * Builds Sets of already-sent IDs and links for fast duplicate lookups.
 * @param {Array} sentRecords
 * @returns {{sentIds: Set<string>, sentLinks: Set<string>}}
 */
function buildLookupSets(sentRecords) {
  const sentIds = new Set();
  const sentLinks = new Set();

  for (const record of sentRecords) {
    if (typeof record === 'string') {
      const value = record.trim();
      if (value) {
        sentIds.add(value);
        sentLinks.add(value);
      }
      continue;
    }

    if (record && typeof record === 'object') {
      if (record.id) sentIds.add(String(record.id).trim());
      if (record.link) sentLinks.add(String(record.link).trim());
    }
  }

  return { sentIds, sentLinks };
}

/**
 * Filters out articles that have already been sent (or repeated in this batch).
 * @param {Array<{id: string, title: string, link: string, pubDate?: string}>} articles
 * @param {string} [storagePath]
 * @returns {Promise<Array<{id: string, title: string, link: string, pubDate?: string}>>}
 */
async function filterNewArticles(articles, storagePath = STORAGE_PATH) {
  const sentRecords = await loadSentArticles(storagePath);
  const { sentIds, sentLinks } = buildLookupSets(sentRecords);

  const uniqueNewArticles = [];

  for (const article of articles) {
    const id = String(article.id || '').trim();
    const link = String(article.link || '').trim();

    if ((!id && !link) || sentIds.has(id) || (link && sentLinks.has(link))) {
      continue;
    }

    if (id) sentIds.add(id);
    if (link) sentLinks.add(link);
    uniqueNewArticles.push(article);
  }

  return uniqueNewArticles;
}

/**
 * Saves newly sent articles to persistent JSON storage.
 * @param {Array<{id: string, title: string, link: string, pubDate?: string}>} articles
 * @param {string} [storagePath]
 * @returns {Promise<void>}
 */
async function markArticlesAsSent(articles, storagePath = STORAGE_PATH) {
  if (!Array.isArray(articles) || articles.length === 0) {
    return;
  }

  const existing = await loadSentArticles(storagePath);
  const { sentIds, sentLinks } = buildLookupSets(existing);
  const sentAt = new Date().toISOString();

  const updated = [...existing];

  for (const article of articles) {
    const id = String(article.id || '').trim();
    const link = String(article.link || '').trim();

    if ((!id && !link) || sentIds.has(id) || (link && sentLinks.has(link))) {
      continue;
    }

    updated.push({
      id,
      title: article.title || '',
      link,
      ...(article.pubDate ? { pubDate: article.pubDate } : {}),
      sentAt,
    });
    if (id) sentIds.add(id);
    if (link) sentLinks.add(link);
  }

  // Keep only the most recent entries so the JSON file stays compact.
  const trimmed = updated.slice(-MAX_STORED_ARTICLES);
  await writeJsonAtomically(storagePath, trimmed);
}

/**
 * Reads persistent scheduler state (for example, the last completed daily run date).
 * @param {string} [statePath]
 * @returns {Promise<{lastDailyRunDate?: string}>}
 */
async function loadBotState(statePath = STATE_PATH) {
  try {
    const content = await fs.readFile(statePath, 'utf8');
    if (!content.trim()) {
      return {};
    }
    const parsed = JSON.parse(content);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (error) {
    if (error.code === 'ENOENT') {
      return {};
    }
    console.warn(`Warning: could not read bot state at ${statePath}: ${error.message}`);
    return {};
  }
}

/**
 * Saves persistent scheduler state atomically.
 * @param {object} state
 * @param {string} [statePath]
 * @returns {Promise<void>}
 */
async function saveBotState(state, statePath = STATE_PATH) {
  await writeJsonAtomically(statePath, state);
}

module.exports = {
  DATA_DIR,
  STORAGE_PATH,
  STATE_PATH,
  loadSentArticles,
  filterNewArticles,
  markArticlesAsSent,
  loadBotState,
  saveBotState,
};

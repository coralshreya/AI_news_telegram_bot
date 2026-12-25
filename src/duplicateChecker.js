const fs = require('fs/promises');
const path = require('path');

// Allow overriding data dir on cloud hosts with a mounted volume
const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(__dirname, '..', 'data');
const STORAGE_PATH = path.join(DATA_DIR, 'sent-articles.json');
const STATE_PATH = path.join(DATA_DIR, 'bot-state.json');
const MAX_STORED_ARTICLES = 500;

// Write to a temp file first, then rename, so a crash won't corrupt the JSON
async function writeJsonAtomically(filePath, data) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tempPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  await fs.rename(tempPath, filePath);
}

// Read saved articles from disk (return [] if file doesn't exist yet)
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

// Put sent IDs and links into Sets so lookup is fast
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

// Return only articles we haven't sent before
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

// Append newly sent articles to sent-articles.json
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

  // Keep only the latest 500 so the file doesn't grow forever
  const trimmed = updated.slice(-MAX_STORED_ARTICLES);
  await writeJsonAtomically(storagePath, trimmed);
}

// Stores small bot settings like chosen topic and last daily run date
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

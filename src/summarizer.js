const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
const DEFAULT_OPENAI_MODEL = 'gpt-4o-mini';
const REQUEST_TIMEOUT_MS = 20000;
const MAX_SUMMARY_LENGTH = 260;

/**
 * Redacts an API key from error text so credentials are never printed in logs.
 * @param {string} message
 * @param {string} [apiKey]
 * @returns {string}
 */
function redactApiKey(message, apiKey) {
  let safe = String(message || '');
  if (apiKey && String(apiKey).trim()) {
    safe = safe.split(String(apiKey).trim()).join('[REDACTED]');
  }
  return safe;
}

/**
 * Determines which AI summarizer provider is active based on environment variables.
 * Never logs or exposes the API key.
 * @param {object} [env]
 * @returns {{enabled: boolean, provider?: 'gemini'|'openai', apiKey?: string, model?: string}}
 */
function getSummarizerConfig(env = process.env) {
  const flag = String(env.AI_SUMMARY_ENABLED ?? 'true').trim().toLowerCase();
  if (flag === 'false' || flag === '0' || flag === 'no') {
    return { enabled: false };
  }

  const preferred = String(env.AI_PROVIDER || '').trim().toLowerCase();
  const geminiKey = String(env.GEMINI_API_KEY || '').trim();
  const openaiKey = String(env.OPENAI_API_KEY || '').trim();

  const validGemini = geminiKey && geminiKey !== 'your_gemini_api_key_here';
  const validOpenai = openaiKey && openaiKey !== 'your_openai_api_key_here';

  if (preferred === 'openai' && validOpenai) {
    return {
      enabled: true,
      provider: 'openai',
      apiKey: openaiKey,
      model: String(env.OPENAI_MODEL || DEFAULT_OPENAI_MODEL).trim(),
    };
  }

  if (preferred === 'gemini' && validGemini) {
    return {
      enabled: true,
      provider: 'gemini',
      apiKey: geminiKey,
      model: String(env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL).trim(),
    };
  }

  if (!preferred && validGemini) {
    return {
      enabled: true,
      provider: 'gemini',
      apiKey: geminiKey,
      model: String(env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL).trim(),
    };
  }

  if (!preferred && validOpenai) {
    return {
      enabled: true,
      provider: 'openai',
      apiKey: openaiKey,
      model: String(env.OPENAI_MODEL || DEFAULT_OPENAI_MODEL).trim(),
    };
  }

  return { enabled: false };
}

/**
 * Builds the summarization prompt for a batch of news articles.
 * Instructs the model to rely only on the provided text and never invent facts.
 * @param {Array<{title: string, source?: string, snippet?: string}>} articles
 * @returns {string}
 */
function buildSummaryPrompt(articles) {
  const payload = articles.map((article, i) => ({
    index: i + 1,
    title: article.title,
    source: article.source || undefined,
    snippet: article.snippet || undefined,
  }));

  return [
    'Summarize each news story below in 1 short, neutral sentence (maximum 28 words).',
    'Rules:',
    '- Rely ONLY on the provided title, source, and snippet.',
    '- Do NOT invent facts, numbers, dates, or quotes that are not explicitly present.',
    '- If only a headline is available, rephrase what the headline says concisely without adding outside claims.',
    '- Return ONLY a valid JSON array with objects matching: [{"index": 1, "summary": "..."}].',
    '',
    'Stories:',
    JSON.stringify(payload, null, 2),
  ].join('\n');
}

/**
 * Extracts and validates the JSON summary array from raw LLM text output.
 * @param {string} rawText
 * @returns {Map<number, string>}
 */
function parseSummaryResponse(rawText) {
  const map = new Map();
  if (!rawText || !String(rawText).trim()) {
    return map;
  }

  // Strip optional markdown code fences like ```json ... ```
  let cleaned = String(rawText).trim();
  const fenceMatch = cleaned.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenceMatch) {
    cleaned = fenceMatch[1].trim();
  }

  // Extract array substring if extra prose surrounds the JSON.
  const start = cleaned.indexOf('[');
  const end = cleaned.lastIndexOf(']');
  if (start === -1 || end === -1 || end <= start) {
    return map;
  }

  const parsed = JSON.parse(cleaned.slice(start, end + 1));
  if (!Array.isArray(parsed)) {
    return map;
  }

  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue;
    const index = Number(item.index);
    const summary = String(item.summary || '').replace(/\s+/g, ' ').trim();
    if (Number.isInteger(index) && index >= 1 && summary) {
      map.set(
        index,
        summary.length > MAX_SUMMARY_LENGTH
          ? `${summary.slice(0, MAX_SUMMARY_LENGTH - 3).trim()}...`
          : summary
      );
    }
  }

  return map;
}

/**
 * Calls fetch with an automatic AbortController timeout.
 * @param {string} url
 * @param {object} options
 * @param {typeof fetch} [fetchImpl]
 * @returns {Promise<Response>}
 */
async function fetchWithTimeout(url, options, fetchImpl = fetch) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetchImpl(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Summarizes a batch of articles using the Gemini REST API.
 * @param {Array} articles
 * @param {{apiKey: string, model?: string}} config
 * @param {typeof fetch} [fetchImpl]
 * @returns {Promise<Map<number, string>>}
 */
async function summarizeWithGemini(articles, { apiKey, model = DEFAULT_GEMINI_MODEL }, fetchImpl = fetch) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const response = await fetchWithTimeout(
    url,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({
        contents: [{ parts: [{ text: buildSummaryPrompt(articles) }] }],
        generationConfig: {
          temperature: 0.2,
          responseMimeType: 'application/json',
        },
      }),
    },
    fetchImpl
  );

  if (!response.ok) {
    throw new Error(`Gemini API returned HTTP ${response.status}`);
  }

  const data = await response.json();
  const rawText =
    data &&
    Array.isArray(data.candidates) &&
    data.candidates[0] &&
    data.candidates[0].content &&
    Array.isArray(data.candidates[0].content.parts)
      ? data.candidates[0].content.parts.map((part) => part.text || '').join('')
      : '';

  return parseSummaryResponse(rawText);
}

/**
 * Summarizes a batch of articles using the OpenAI Chat Completions REST API.
 * @param {Array} articles
 * @param {{apiKey: string, model?: string}} config
 * @param {typeof fetch} [fetchImpl]
 * @returns {Promise<Map<number, string>>}
 */
async function summarizeWithOpenAI(articles, { apiKey, model = DEFAULT_OPENAI_MODEL }, fetchImpl = fetch) {
  const response = await fetchWithTimeout(
    'https://api.openai.com/v1/chat/completions',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0.2,
        messages: [
          {
            role: 'system',
            content: 'You write ultra-concise factual news summaries and output valid JSON only.',
          },
          { role: 'user', content: buildSummaryPrompt(articles) },
        ],
      }),
    },
    fetchImpl
  );

  if (!response.ok) {
    throw new Error(`OpenAI API returned HTTP ${response.status}`);
  }

  const data = await response.json();
  const rawText =
    data &&
    Array.isArray(data.choices) &&
    data.choices[0] &&
    data.choices[0].message &&
    data.choices[0].message.content
      ? data.choices[0].message.content
      : '';

  return parseSummaryResponse(rawText);
}

/**
 * Attaches short AI summaries to articles when an AI API key is configured.
 * Gracefully returns original articles without summaries if disabled or if an error occurs.
 * @param {Array<{title: string, link: string, pubDate?: string, source?: string, snippet?: string}>} articles
 * @param {object} [options]
 * @param {object} [options.config] - Override getSummarizerConfig() (useful for testing).
 * @param {typeof fetch} [options.fetchImpl] - Override fetch (useful for testing).
 * @returns {Promise<Array>}
 */
async function summarizeArticles(articles, options = {}) {
  if (!Array.isArray(articles) || articles.length === 0) {
    return articles;
  }

  const config = options.config || getSummarizerConfig();
  if (!config.enabled) {
    return articles;
  }

  const fetchImpl = options.fetchImpl || fetch;

  try {
    const summaryMap =
      config.provider === 'openai'
        ? await summarizeWithOpenAI(articles, config, fetchImpl)
        : await summarizeWithGemini(articles, config, fetchImpl);

    return articles.map((article, index) => {
      const summary = summaryMap.get(index + 1);
      return summary ? { ...article, summary } : article;
    });
  } catch (error) {
    console.warn(
      `[Summarizer] Skipping AI summaries (${config.provider}):`,
      redactApiKey(error.message || String(error), config.apiKey)
    );
    return articles;
  }
}

module.exports = {
  DEFAULT_GEMINI_MODEL,
  DEFAULT_OPENAI_MODEL,
  getSummarizerConfig,
  buildSummaryPrompt,
  parseSummaryResponse,
  summarizeWithGemini,
  summarizeWithOpenAI,
  summarizeArticles,
  redactApiKey,
};

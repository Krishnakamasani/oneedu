/**
 * Keyless YouTube RSS + oEmbed Adapter for OneEdu Discovery.
 *
 * Uses official public YouTube endpoints that require NO API key:
 *   - Channel feed:  GET https://www.youtube.com/feeds/videos.xml?channel_id={ID}
 *   - Playlist feed: GET https://www.youtube.com/feeds/videos.xml?playlist_id={ID}
 *   - oEmbed lookup: GET https://www.youtube.com/oembed?url={URL}&format=json
 *
 * Limitations compared to YouTube Data API v3:
 *   - No keyword search (requires explicit channelId(s) or playlistId(s)).
 *   - Atom feeds return up to ~15 recent videos per feed.
 *   - No video duration or full statistics beyond optional media view count.
 *
 * Security:
 *   - Requests target the fixed official https://www.youtube.com host only.
 *   - Channel and playlist IDs are strictly validated before URL construction.
 *   - Redirects are rejected and requests use strict timeouts.
 *   - All parsed fields are entity-decoded and length-bounded.
 */

const YOUTUBE_ORIGIN = 'https://www.youtube.com';
const YOUTUBE_FEED_PATH = '/feeds/videos.xml';
const YOUTUBE_OEMBED_PATH = '/oembed';
const PROVIDER_NAME = 'YouTube';

const CHANNEL_ID_PATTERN = /^UC[A-Za-z0-9_-]{20,30}$/;
const PLAYLIST_ID_PATTERN = /^[A-Za-z0-9_-]{10,100}$/;
const VIDEO_ID_PATTERN = /^[A-Za-z0-9_-]{11}$/;

const DEFAULT_TIMEOUT_MS = 15000;
const MIN_TIMEOUT_MS = 100;
const MAX_TIMEOUT_MS = 30000;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const MAX_TITLE_LENGTH = 200;
const MAX_DESCRIPTION_LENGTH = 2000;

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' '
};

function createError(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function decodeXmlEntities(text) {
  if (typeof text !== 'string') return '';
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&([a-zA-Z]+);/g, (match, name) => (
      Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, name) ? NAMED_ENTITIES[name] : match
    ));
}

function boundedString(value, maxLength) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length > maxLength ? trimmed.slice(0, maxLength) : trimmed;
}

function extractTagText(xml, tagName) {
  const escaped = tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = xml.match(new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)</${escaped}>`, 'i'));
  return match ? decodeXmlEntities(match[1]).trim() : null;
}

function extractAttribute(xml, tagName, attrName) {
  const escapedTag = tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const escapedAttr = attrName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = xml.match(new RegExp(`<${escapedTag}\\b[^>]*\\b${escapedAttr}=["']([^"']+)["'][^>]*>`, 'i'));
  return match ? decodeXmlEntities(match[1]).trim() : null;
}

function validateChannelId(value) {
  if (typeof value !== 'string') {
    throw createError('YouTube channelId must be a string.', 'INVALID_CONFIG');
  }
  const trimmed = value.trim();
  if (!CHANNEL_ID_PATTERN.test(trimmed)) {
    throw createError(`Invalid YouTube channelId: ${trimmed}`, 'INVALID_CONFIG');
  }
  return trimmed;
}

function validatePlaylistId(value) {
  if (typeof value !== 'string') {
    throw createError('YouTube playlistId must be a string.', 'INVALID_CONFIG');
  }
  const trimmed = value.trim();
  if (!PLAYLIST_ID_PATTERN.test(trimmed)) {
    throw createError(`Invalid YouTube playlistId: ${trimmed}`, 'INVALID_CONFIG');
  }
  return trimmed;
}

function splitIdList(single, plural) {
  const ids = [];
  const pushUnique = (val) => {
    if (typeof val !== 'string') return;
    const trimmed = val.trim();
    if (trimmed && !ids.includes(trimmed)) ids.push(trimmed);
  };
  if (single) pushUnique(single);
  if (Array.isArray(plural)) {
    plural.forEach(pushUnique);
  } else if (typeof plural === 'string') {
    plural.split(',').forEach(pushUnique);
  }
  return ids;
}

function resolveTimeout(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return DEFAULT_TIMEOUT_MS;
  return Math.min(Math.max(Math.floor(num), MIN_TIMEOUT_MS), MAX_TIMEOUT_MS);
}

function resolveLimit(apiConfig, context) {
  const candidate = context?.limitPerSync ?? apiConfig?.limitPerSync ?? apiConfig?.limit;
  const num = Number(candidate);
  if (!Number.isFinite(num) || num <= 0) return DEFAULT_LIMIT;
  return Math.min(Math.floor(num), MAX_LIMIT);
}

function buildFeedUrl({ channelId, playlistId }) {
  const url = new URL(YOUTUBE_FEED_PATH, YOUTUBE_ORIGIN);
  if (playlistId) {
    url.searchParams.set('playlist_id', validatePlaylistId(playlistId));
    return url.toString();
  }
  if (channelId) {
    url.searchParams.set('channel_id', validateChannelId(channelId));
    return url.toString();
  }
  throw createError('Either playlistId or channelId is required for YouTube RSS feed.', 'INVALID_CONFIG');
}

function buildOEmbedUrl(videoOrPlaylistUrl) {
  const parsed = new URL(String(videoOrPlaylistUrl));
  if (parsed.protocol !== 'https:' || (parsed.hostname !== 'www.youtube.com' && parsed.hostname !== 'youtube.com')) {
    throw createError('oEmbed URL must target https://www.youtube.com.', 'INVALID_CONFIG');
  }
  const url = new URL(YOUTUBE_OEMBED_PATH, YOUTUBE_ORIGIN);
  url.searchParams.set('url', parsed.toString());
  url.searchParams.set('format', 'json');
  return url.toString();
}

async function safeGet(url, { accept = 'application/atom+xml, application/xml, text/xml', timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const fetchFn = globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    throw createError('Global fetch is not available in this Node runtime.', 'FETCH_UNAVAILABLE');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();

  let response;
  try {
    response = await fetchFn(url, {
      method: 'GET',
      redirect: 'error',
      headers: { Accept: accept },
      signal: controller.signal
    });
  } catch (error) {
    if (error && error.name === 'AbortError') {
      throw createError(`YouTube RSS request timed out after ${timeoutMs}ms`, 'TIMEOUT');
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    const err = createError(`YouTube RSS responded ${response.status}`, 'HTTP_ERROR');
    err.status = response.status;
    throw err;
  }

  return response;
}

/**
 * Parse a YouTube Atom XML feed into canonical DiscoveryRecord payloads.
 *
 * @param {string} xml - Raw Atom XML string
 * @param {Object} [options] - { playlistId?, channelId?, provider? }
 * @returns {Array<Object>}
 */
function parseFeedXml(xml, options = {}) {
  if (typeof xml !== 'string' || !xml.includes('<feed')) return [];
  const provider = options.provider || PROVIDER_NAME;
  const records = [];

  const feedTitle = boundedString(extractTagText(xml, 'title'), MAX_TITLE_LENGTH);
  const feedAuthorBlock = xml.match(/<author>([\s\S]*?)<\/author>/i);
  const feedAuthorName = feedAuthorBlock ? boundedString(extractTagText(feedAuthorBlock[1], 'name'), 120) : null;
  const feedChannelId = options.channelId || extractTagText(xml, 'yt:channelId');

  // Include a playlist header record when syncing a playlist feed.
  if (options.playlistId) {
    const playlistUrl = `${YOUTUBE_ORIGIN}/playlist?list=${options.playlistId}`;
    const published = extractTagText(xml, 'published');
    records.push({
      title: feedTitle || 'Untitled Playlist',
      description: feedAuthorName ? `YouTube playlist by ${feedAuthorName}` : null,
      skills: [],
      provider,
      publishedDate: published && !Number.isNaN(Date.parse(published)) ? new Date(published) : null,
      contentType: 'playlist',
      externalId: options.playlistId,
      externalUrl: playlistUrl,
      canonicalUrl: playlistUrl,
      metadata: {
        sourceAdapter: 'youtube-rss',
        channelId: feedChannelId || null,
        channelTitle: feedAuthorName || null,
        playlistId: options.playlistId
      }
    });
  }

  const entryMatches = xml.match(/<entry\b[^>]*>[\s\S]*?<\/entry>/gi) || [];
  let position = 0;

  for (const entryXml of entryMatches) {
    const videoId = extractTagText(entryXml, 'yt:videoId');
    if (!videoId || !VIDEO_ID_PATTERN.test(videoId)) continue;

    const title = boundedString(extractTagText(entryXml, 'title'), MAX_TITLE_LENGTH) || 'Untitled';
    const description = boundedString(extractTagText(entryXml, 'media:description'), MAX_DESCRIPTION_LENGTH);
    const published = extractTagText(entryXml, 'published') || extractTagText(entryXml, 'updated');
    const publishedDate = published && !Number.isNaN(Date.parse(published)) ? new Date(published) : null;
    const entryAuthorBlock = entryXml.match(/<author>([\s\S]*?)<\/author>/i);
    const channelTitle = (entryAuthorBlock ? boundedString(extractTagText(entryAuthorBlock[1], 'name'), 120) : null) || feedAuthorName;
    const channelId = extractTagText(entryXml, 'yt:channelId') || feedChannelId;
    const thumbnailUrl = extractAttribute(entryXml, 'media:thumbnail', 'url');
    const rawViews = extractAttribute(entryXml, 'media:statistics', 'views');
    const viewCount = rawViews !== null && /^\d+$/.test(rawViews) ? parseInt(rawViews, 10) : null;

    position += 1;
    const externalUrl = `${YOUTUBE_ORIGIN}/watch?v=${videoId}`;

    const metadata = {
      sourceAdapter: 'youtube-rss',
      channelId: channelId || null,
      channelTitle: channelTitle || null,
      thumbnailUrl: thumbnailUrl || null,
      viewCount
    };
    if (options.playlistId) {
      metadata.playlistId = options.playlistId;
      metadata.playlistPosition = position;
    }

    records.push({
      title,
      description,
      skills: [],
      provider,
      publishedDate,
      contentType: 'video',
      externalId: videoId,
      externalUrl,
      canonicalUrl: externalUrl,
      metadata
    });
  }

  return records;
}

/**
 * Fetch metadata for a single YouTube video or playlist URL using public oEmbed.
 * Requires no API key.
 */
async function fetchOEmbed(videoOrPlaylistUrl, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const url = buildOEmbedUrl(videoOrPlaylistUrl);
  const response = await safeGet(url, { accept: 'application/json', timeoutMs });
  return response.json();
}

/**
 * Fetch videos/playlists from configured YouTube RSS feeds.
 *
 * @param {Object} [apiConfig] - { channelId?, channelIds?, playlistId?, playlistIds?, timeoutMs? }
 * @param {Object} [context] - { limitPerSync? }
 * @returns {Promise<Array<Object>>} Canonical DiscoveryRecord payloads
 */
async function fetchFeeds(apiConfig = {}, context = {}) {
  const channelIds = splitIdList(apiConfig.channelId, apiConfig.channelIds);
  const playlistIds = splitIdList(apiConfig.playlistId, apiConfig.playlistIds);

  if (channelIds.length === 0 && playlistIds.length === 0) {
    throw createError(
      'YouTube RSS requires at least one channelId, channelIds, playlistId, or playlistIds value in apiConfig.',
      'INVALID_CONFIG'
    );
  }

  const timeoutMs = resolveTimeout(apiConfig.timeoutMs);
  const limit = resolveLimit(apiConfig, context);
  const records = [];
  const seen = new Set();

  const pushUnique = (record) => {
    if (records.length >= limit) return;
    const key = `${record.contentType}:${record.externalId}`;
    if (seen.has(key)) return;
    seen.add(key);
    records.push(record);
  };

  for (const rawPlaylistId of playlistIds) {
    if (records.length >= limit) break;
    const playlistId = validatePlaylistId(rawPlaylistId);
    const url = buildFeedUrl({ playlistId });
    const response = await safeGet(url, { timeoutMs });
    const xml = await response.text();
    for (const rec of parseFeedXml(xml, { playlistId })) {
      pushUnique(rec);
    }
  }

  for (const rawChannelId of channelIds) {
    if (records.length >= limit) break;
    const channelId = validateChannelId(rawChannelId);
    const url = buildFeedUrl({ channelId });
    const response = await safeGet(url, { timeoutMs });
    const xml = await response.text();
    for (const rec of parseFeedXml(xml, { channelId })) {
      pushUnique(rec);
    }
  }

  return records;
}

module.exports = {
  PROVIDER_NAME,
  CHANNEL_ID_PATTERN,
  PLAYLIST_ID_PATTERN,
  VIDEO_ID_PATTERN,
  decodeXmlEntities,
  validateChannelId,
  validatePlaylistId,
  buildFeedUrl,
  buildOEmbedUrl,
  parseFeedXml,
  fetchOEmbed,
  fetchFeeds
};

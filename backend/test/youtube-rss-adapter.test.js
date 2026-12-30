const test = require('node:test');
const assert = require('node:assert/strict');

const adapter = require('../adapters/youtubeRss');

const ORIGINAL_FETCH = globalThis.fetch;

const SAMPLE_PLAYLIST_XML = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/" xmlns="http://www.w3.org/2005/Atom">
  <title>React Crash Courses</title>
  <author><name>Learn Channel</name></author>
  <published>2025-01-10T00:00:00+00:00</published>
  <entry>
    <yt:videoId>dQw4w9WgXcQ</yt:videoId>
    <yt:channelId>UC_x5XG1OV2P6uZZ5FSM9Ttw</yt:channelId>
    <title>React Hooks &amp; State</title>
    <published>2025-01-12T10:00:00+00:00</published>
    <author><name>Learn Channel</name></author>
    <media:group>
      <media:description>Complete guide to hooks &lt;basics&gt;.</media:description>
      <media:thumbnail url="https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg" width="480" height="360"/>
      <media:statistics views="12345"/>
    </media:group>
  </entry>
  <entry>
    <yt:videoId>abcDEF12345</yt:videoId>
    <yt:channelId>UC_x5XG1OV2P6uZZ5FSM9Ttw</yt:channelId>
    <title>Routing in React</title>
    <published>2025-01-15T10:00:00+00:00</published>
  </entry>
</feed>`;

test.afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
});

test('buildFeedUrl builds official YouTube RSS URLs and rejects invalid IDs', () => {
  assert.equal(
    adapter.buildFeedUrl({ channelId: 'UC_x5XG1OV2P6uZZ5FSM9Ttw' }),
    'https://www.youtube.com/feeds/videos.xml?channel_id=UC_x5XG1OV2P6uZZ5FSM9Ttw'
  );
  assert.equal(
    adapter.buildFeedUrl({ playlistId: 'PL4cUxeGkcC9gZD-Tvwfod2gaISzfRiP9d' }),
    'https://www.youtube.com/feeds/videos.xml?playlist_id=PL4cUxeGkcC9gZD-Tvwfod2gaISzfRiP9d'
  );
  assert.throws(() => adapter.buildFeedUrl({ channelId: 'bad-id' }), err => err.code === 'INVALID_CONFIG');
  assert.throws(() => adapter.buildFeedUrl({ playlistId: '../evil' }), err => err.code === 'INVALID_CONFIG');
  assert.throws(() => adapter.buildFeedUrl({}), err => err.code === 'INVALID_CONFIG');
});

test('buildOEmbedUrl only allows https://www.youtube.com URLs', () => {
  const url = adapter.buildOEmbedUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  assert.match(url, /^https:\/\/www\.youtube\.com\/oembed\?/);
  assert.throws(() => adapter.buildOEmbedUrl('https://evil.example/watch?v=123'), err => err.code === 'INVALID_CONFIG');
  assert.throws(() => adapter.buildOEmbedUrl('http://www.youtube.com/watch?v=dQw4w9WgXcQ'), err => err.code === 'INVALID_CONFIG');
});

test('parseFeedXml returns playlist header and ordered video records with decoded entities', () => {
  const records = adapter.parseFeedXml(SAMPLE_PLAYLIST_XML, {
    playlistId: 'PL4cUxeGkcC9gZD-Tvwfod2gaISzfRiP9d'
  });

  assert.equal(records.length, 3);
  assert.equal(records[0].contentType, 'playlist');
  assert.equal(records[0].title, 'React Crash Courses');
  assert.equal(records[0].externalUrl, 'https://www.youtube.com/playlist?list=PL4cUxeGkcC9gZD-Tvwfod2gaISzfRiP9d');

  assert.equal(records[1].contentType, 'video');
  assert.equal(records[1].externalId, 'dQw4w9WgXcQ');
  assert.equal(records[1].title, 'React Hooks & State');
  assert.equal(records[1].description, 'Complete guide to hooks <basics>.');
  assert.equal(records[1].metadata.viewCount, 12345);
  assert.equal(records[1].metadata.playlistPosition, 1);
  assert.equal(records[1].metadata.sourceAdapter, 'youtube-rss');

  assert.equal(records[2].externalId, 'abcDEF12345');
  assert.equal(records[2].metadata.playlistPosition, 2);
});

test('fetchFeeds works without any API key, deduplicates, and enforces limitPerSync', async () => {
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    return {
      ok: true,
      status: 200,
      text: async () => SAMPLE_PLAYLIST_XML
    };
  };

  const records = await adapter.fetchFeeds(
    {
      playlistId: 'PL4cUxeGkcC9gZD-Tvwfod2gaISzfRiP9d',
      channelId: 'UC_x5XG1OV2P6uZZ5FSM9Ttw'
    },
    { limitPerSync: 3 }
  );

  assert.equal(records.length, 3);
  assert.equal(calls[0].options.redirect, 'error');
  assert.ok(!calls[0].url.includes('key='), 'RSS feed must never include an API key');
});

test('fetchFeeds rejects empty configuration', async () => {
  await assert.rejects(() => adapter.fetchFeeds({}), err => err.code === 'INVALID_CONFIG');
});

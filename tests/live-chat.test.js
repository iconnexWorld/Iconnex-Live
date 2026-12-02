import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  LiveChat,
  extractYouTubeWatchData,
  parseFacebookComments,
  parseFacebookVideoId,
  parseYouTubeApi,
  parseYouTubeId,
  parseYouTubeInnerTube,
  redactSecrets
} from '../server/live-chat.js';

const okJson = (data) => ({ ok: true, status: 200, async json() { return data; }, async text() { return JSON.stringify(data); } });
const okText = (text) => ({ ok: true, status: 200, async text() { return text; }, async json() { return null; } });

test('parses YouTube and Facebook video URLs and IDs', () => {
  assert.equal(parseYouTubeId('dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.equal(parseYouTubeId('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=5'), 'dQw4w9WgXcQ');
  assert.equal(parseYouTubeId('https://youtu.be/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.equal(parseYouTubeId('https://www.youtube.com/live/dQw4w9WgXcQ?si=abc'), 'dQw4w9WgXcQ');
  assert.equal(parseYouTubeId('https://example.com/watch?v=dQw4w9WgXcQ'), null);

  assert.equal(parseFacebookVideoId('123456789012345'), '123456789012345');
  assert.equal(parseFacebookVideoId('https://www.facebook.com/IconnexWorld/videos/123456789012345/'), '123456789012345');
  assert.equal(parseFacebookVideoId('https://www.facebook.com/watch/live/?v=987654321098'), '987654321098');
  assert.equal(parseFacebookVideoId('https://example.com/videos/123456'), null);
});

test('extracts YouTube watch HTML and parses InnerTube and Data API payloads', () => {
  const html = `<html>"INNERTUBE_API_KEY":"k123","INNERTUBE_CLIENT_VERSION":"2.2026","liveChatRenderer":{"continuations":[{"reloadContinuationData":{"continuation":"cont1"}}]}</html>`;
  assert.deepEqual(extractYouTubeWatchData(html), { apiKey: 'k123', clientVersion: '2.2026', continuation: 'cont1' });

  const inner = parseYouTubeInnerTube({
    continuationContents: {
      liveChatContinuation: {
        continuations: [{ timedContinuationData: { continuation: 'cont2', timeoutMs: 2500 } }],
        actions: [{
          addChatItemAction: {
            item: {
              liveChatTextMessageRenderer: {
                id: 'm1',
                authorName: { simpleText: 'สมชาย' },
                message: { runs: [{ text: 'สวัสดีครับ ' }, { text: 'FD Expo!' }] },
                timestampUsec: '1700000000000000'
              }
            }
          }
        }]
      }
    }
  });
  assert.equal(inner.continuation, 'cont2');
  assert.equal(inner.pollMs, 2500);
  assert.equal(inner.messages.length, 1);
  assert.equal(inner.messages[0].name, 'สมชาย');
  assert.equal(inner.messages[0].text, 'สวัสดีครับ FD Expo!');

  const api = parseYouTubeApi({
    nextPageToken: 'p2',
    pollingIntervalMillis: 4000,
    items: [{ id: 'a1', snippet: { displayMessage: 'คำถามครับ', publishedAt: '2026-12-02T09:00:00Z' }, authorDetails: { displayName: 'วิภา' } }]
  });
  assert.equal(api.nextPageToken, 'p2');
  assert.equal(api.messages[0].name, 'วิภา');
  assert.equal(api.messages[0].text, 'คำถามครับ');

  const fb = parseFacebookComments({
    data: [
      { id: 'f2', from: { name: 'คนที่สอง' }, message: 'ใหม่กว่า', created_time: '2026-12-02T09:01:00Z' },
      { id: 'f1', from: { name: 'คนแรก' }, message: 'มาก่อน', created_time: '2026-12-02T09:00:00Z' }
    ]
  });
  assert.deepEqual(fb.messages.map((m) => m.id), ['f1', 'f2']);
});

test('LiveChat polls YouTube public chat, deduplicates messages, and stops cleanly', async () => {
  let polls = 0;
  const chat = new LiveChat({
    async fetch(url) {
      if (url.includes('/watch?v=')) {
        return okText(`"INNERTUBE_API_KEY":"key1","INNERTUBE_CLIENT_VERSION":"2.1","liveChatRenderer":{"continuations":[{"reloadContinuationData":{"continuation":"c0"}}]}`);
      }
      polls++;
      return okJson({
        continuationContents: {
          liveChatContinuation: {
            continuations: [{ timedContinuationData: { continuation: 'c1', timeoutMs: 2000 } }],
            actions: [
              { addChatItemAction: { item: { liveChatTextMessageRenderer: { id: 'yt-1', authorName: { simpleText: 'A' }, message: { runs: [{ text: 'Hello' }] } } } } },
              { addChatItemAction: { item: { liveChatTextMessageRenderer: { id: 'yt-1', authorName: { simpleText: 'A' }, message: { runs: [{ text: 'Hello' }] } } } } }
            ]
          }
        }
      });
    }
  });
  await chat.start({ platform: 'youtube', source: 'https://youtu.be/dQw4w9WgXcQ' });
  await new Promise((r) => setTimeout(r, 30));
  const snap = chat.snapshot();
  assert.equal(snap.status, 'connected');
  assert.equal(snap.count, 1);
  assert.equal(snap.items.length, 1);
  assert.equal(snap.items[0].platform, 'youtube');
  assert.equal(snap.items[0].text, 'Hello');
  assert.ok(polls >= 1);
  chat.stop();
  assert.equal(chat.snapshot().active, false);
});

test('LiveChat polls Facebook Graph API via Bearer header and redacts secrets in errors', async () => {
  const chat = new LiveChat({
    async fetch(url, opts) {
      assert.match(url, /graph\.facebook\.com\/v21\.0\/123456789\/comments/);
      assert.ok(!url.includes('tok-fb'), 'token must never be in the URL query string');
      assert.equal(opts?.headers?.Authorization, 'Bearer tok-fb');
      return okJson({ data: [{ id: 'fb-1', from: { name: 'สุดา' }, message: 'ภาพชัดมากค่ะ' }] });
    }
  });
  await assert.rejects(chat.start({ platform: 'facebook', source: '123456789', token: '' }), /Access Token/);
  await chat.start({ platform: 'facebook', source: 'https://www.facebook.com/page/videos/123456789/', token: 'tok-fb' });
  await new Promise((r) => setTimeout(r, 30));
  const snap = chat.snapshot();
  assert.equal(snap.status, 'connected');
  assert.equal(snap.items[0].name, 'สุดา');
  assert.equal(snap.items[0].text, 'ภาพชัดมากค่ะ');
  assert.equal(snap.items[0].platform, 'facebook');
  chat.clear();
  assert.equal(chat.snapshot().items.length, 0);
  // Cleared Facebook comments stay seen so the next poll does not bring them right back.
  chat.pushMessages([{ id: 'fb-1', platform: 'facebook', name: 'สุดา', text: 'ภาพชัดมากค่ะ', at: Date.now() }]);
  assert.equal(chat.snapshot().items.length, 0);
  chat.stop();

  assert.equal(redactSecrets('failed https://api?key=SECRET123&access_token=FBSECRET'), 'failed https://api?key=***&access_token=***');
  const failing = new LiveChat({
    async fetch() { throw new Error('fetch failed https://www.googleapis.com/youtube/v3/videos?key=AIzaSecret999'); }
  });
  await assert.rejects(failing.start({ platform: 'youtube', source: 'dQw4w9WgXcQ', token: 'AIzaSecret999' }), (err) => {
    assert.ok(!err.message.includes('AIzaSecret999'));
    assert.ok(!failing.snapshot().error.includes('AIzaSecret999'));
    return true;
  });
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { parseAgyUsageJson, fetchQuota } from '../src/worker/quota.mjs';
import { resolveRequestSpeed, robustPeakTps, computeCacheWarmth, aggregateTelemetry } from '../src/worker/analytics.mjs';

test('parseAgyUsageJson parses 5h and weekly buckets and ignores epoch-0 unstarted reset', () => {
  const sample = JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            description: 'Gemini 4 Neon',
            buckets: [
              { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.968, reset_time: '2026-12-13T04:59:02Z' },
              { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.981, reset_time: '2026-12-08T14:42:43Z' }
            ]
          },
          {
            name: 'Claude and GPT models',
            description: 'Claude Opus 5.5',
            buckets: [
              { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' }
            ]
          }
        ]
      }
    }
  });

  const snap = parseAgyUsageJson(sample, Date.parse('2026-12-08T12:00:00Z'));
  assert.equal(snap.groups.length, 2);
  assert.equal(snap.lowest5h, 98.1);
  assert.equal(snap.lowestWeekly, 96.8);
  assert.equal(snap.tone, 'success');
  assert.equal(snap.groups[1].buckets[0].resetTimeMs, null);
});

test('resolveRequestSpeed uses streamingMs for genuine streams and falls back on buffered tail flush', () => {
  const streamed = resolveRequestSpeed({ outputTokens: 400, ttftMs: 1200, streamingMs: 4000, durationMs: 5200 });
  assert.equal(streamed.tpsMode, 'stream');
  assert.equal(streamed.tps, 100);

  const buffered = resolveRequestSpeed({ outputTokens: 1000, ttftMs: 9900, streamingMs: 100, durationMs: 10000 });
  assert.equal(buffered.tpsMode, 'whole');
  assert.equal(buffered.tps, 100);
});

test('robustPeakTps filters single extreme spike via IQR fence', () => {
  const rows = [
    { outputTokens: 300, streamingMs: 4000, tps: 70, wholeTps: 60, tpsMode: 'stream' },
    { outputTokens: 300, streamingMs: 4000, tps: 75, wholeTps: 65, tpsMode: 'stream' },
    { outputTokens: 300, streamingMs: 4000, tps: 80, wholeTps: 70, tpsMode: 'stream' },
    { outputTokens: 300, streamingMs: 4000, tps: 85, wholeTps: 75, tpsMode: 'stream' },
    { outputTokens: 300, streamingMs: 4000, tps: 90, wholeTps: 80, tpsMode: 'stream' },
    { outputTokens: 300, streamingMs: 4000, tps: 500, wholeTps: 85, tpsMode: 'stream' }
  ];
  assert.equal(robustPeakTps(rows), 90);
});

test('computeCacheWarmth tracks 5-minute observation window', () => {
  const now = 1_700_000_000_000;
  const warmth = computeCacheWarmth([
    { model: 'Gemini 4 Neon (Medium)', timestampMs: now - 60_000, inputTokens: 1000, cacheReadTokens: 9000, error: '' }
  ], now);
  assert.equal(warmth.hitPercent, 90);
  assert.equal(warmth.remainingMs, 240_000);
  assert.equal(warmth.isWarm, true);
});

test('live smoke test: aggregateTelemetry and fetchQuota run cleanly on this machine', async () => {
  const tel = aggregateTelemetry({ range: 'today', sourceFilter: 'all' });
  assert.equal(tel.sqliteAvailable, true);
  assert.equal(typeof tel.summary.requests, 'number');

  const quota = await fetchQuota();
  assert.ok(['agy-cli', 'powertools-cache', 'none'].includes(quota.source));
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  decodeFields,
  decodePackedVarints,
  firstField,
  fieldString,
  fieldTimestampMs,
  fieldDurationMs
} from '../src/worker/protobuf.mjs';
import {
  decodeGeneration,
  parseWorkspaceUri,
  readConversationDb,
  clearDbCache
} from '../src/worker/database.mjs';
import {
  getOrcaAgySessionsRoot,
  discoverDataSources,
  listConversationDbFiles
} from '../src/worker/sources.mjs';
import {
  groupKeyOf,
  parseAgyUsageJson,
  readPowertoolsQuotaFallback,
  fetchQuota
} from '../src/worker/quota.mjs';
import {
  resolveRequestSpeed,
  robustPeakTps,
  computeCacheWarmth,
  rangeStartMs,
  aggregateTelemetry
} from '../src/worker/analytics.mjs';
import activate, { deactivate, formatStatusBar } from '../src/worker/main.mjs';

// --- Protobuf test encoding helpers ---
function encodeVarint(val) {
  let v = BigInt.asUintN(64, BigInt(val));
  const out = [];
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
  return Buffer.from(out);
}

function pbVarint(fieldNum, val) {
  return Buffer.concat([encodeVarint((BigInt(fieldNum) << 3n) | 0n), encodeVarint(val)]);
}

function pbBytes(fieldNum, buf) {
  const payload = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), 'utf8');
  return Buffer.concat([encodeVarint((BigInt(fieldNum) << 3n) | 2n), encodeVarint(payload.length), payload]);
}

function pbTimestamp(ms) {
  const sec = Math.floor(ms / 1000);
  const nanos = Math.round((ms - sec * 1000) * 1e6);
  return Buffer.concat([pbVarint(1, sec), pbVarint(2, nanos)]);
}

function makeTempDir(prefix = 'agy-monitor-test-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function createFixtureConversationDb(dbPath, { generations = [], steps = [], workspaceUri = '' } = {}) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB);
      CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
    `);
    const insGen = db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)');
    for (const g of generations) insGen.run(g.idx, g.data);
    const insStep = db.prepare('INSERT INTO steps (idx, step_type, metadata) VALUES (?, ?, ?)');
    for (const s of steps) insStep.run(s.idx, s.stepType ?? 1, s.metadata);
    if (workspaceUri) {
      const wsBlob = pbBytes(1, pbBytes(1, workspaceUri));
      db.prepare("INSERT INTO trajectory_metadata_blob (id, data) VALUES ('main', ?)").run(wsBlob);
    }
  } finally {
    db.close();
  }
}

// --- Protobuf tests ---
test('protobuf decodeFields handles varints, negative int64, strings, timestamps, and validates boundaries', () => {
  const tsMs = 1_700_000_000_125;
  const msg = Buffer.concat([
    pbVarint(1, 42),
    pbVarint(2, -15),
    pbBytes(3, 'hello'),
    pbBytes(4, pbTimestamp(tsMs)),
    pbBytes(5, Buffer.alloc(0))
  ]);

  const map = decodeFields(msg);
  assert.equal(firstField(map, 1), 42);
  assert.equal(firstField(map, 2), -15);
  assert.equal(fieldString(map, 3), 'hello');
  assert.equal(fieldTimestampMs(map, 4), tsMs);
  assert.equal(fieldDurationMs(map, 5), null);

  // Field number 0 and oversized field number (> 2^29 - 1) must throw
  assert.throws(() => decodeFields(Buffer.from([0x00, 0x01])), /Invalid protobuf field number/);
  const hugeTag = encodeVarint((536870912n << 3n) | 0n);
  assert.throws(() => decodeFields(Buffer.concat([hugeTag, Buffer.from([0x01])])), /Invalid protobuf field number/);

  // Truncated payload & unsupported wire type
  assert.throws(() => decodeFields(Buffer.from([0x12, 0x05, 0x61, 0x62])), /Truncated protobuf payload/);
  assert.throws(() => decodeFields(Buffer.from([(1 << 3) | 3])), /Unsupported protobuf wire type/);

  // Packed varints
  const packed = Buffer.concat([encodeVarint(1), encodeVarint(150), encodeVarint(300)]);
  assert.deepEqual(decodePackedVarints(packed), [1, 150, 300]);
  assert.throws(() => decodePackedVarints(Buffer.from([0x80])), /Truncated protobuf packed varint/);
});

// --- Database tests ---
test('decodeGeneration decodes packed stepIndices, request_id, context categories, and clamps negative usedTokens', () => {
  const usage = Buffer.concat([pbVarint(2, 1000), pbVarint(3, 250), pbVarint(5, 4000), pbVarint(9, 50), pbVarint(10, 200)]);
  const catValid = Buffer.concat([pbBytes(1, 'System'), pbVarint(4, 1200)]);
  const breakdown = Buffer.concat([pbBytes(1, catValid), pbVarint(1, 999)]); // second entry has wrong wire type and must be skipped safely
  const context = Buffer.concat([pbVarint(1, -10), pbVarint(4, 200000), pbBytes(3, breakdown)]);
  const start = pbBytes(10, context);
  const reqIdEntry = Buffer.concat([pbBytes(1, 'request_id'), pbBytes(2, 'req-abc-123')]);
  const chat = Buffer.concat([
    pbVarint(3, 1533),
    pbBytes(4, usage),
    pbBytes(9, start),
    pbBytes(11, pbTimestamp(800)),
    pbBytes(12, pbTimestamp(2500)),
    pbBytes(20, reqIdEntry)
  ]);
  const gen = Buffer.concat([
    pbBytes(1, chat),
    pbBytes(2, Buffer.concat([encodeVarint(3), encodeVarint(4)])),
    pbBytes(4, 'exec-1')
  ]);

  const decoded = decodeGeneration(gen);
  assert.equal(decoded.modelName, 'Gemini 4 Neon (Medium)');
  assert.deepEqual(decoded.stepIndices, [3, 4]);
  assert.equal(decoded.requestId, 'req-abc-123');
  assert.equal(decoded.inputTokens, 1000);
  assert.equal(decoded.cacheReadTokens, 4000);
  assert.equal(decoded.outputTokens, 250);
  assert.equal(decoded.ttftMs, 800);
  assert.equal(decoded.streamingMs, 2500);
  assert.equal(decoded.context.usedTokens, 0);
  assert.equal(decoded.context.maxTokens, 200000);
  assert.equal(decoded.context.categories.length, 1);
  assert.equal(decoded.context.categories[0].label, 'System');
});

test('parseWorkspaceUri normalizes Windows, POSIX, and vscode-remote URIs', () => {
  assert.deepEqual(parseWorkspaceUri('file:///C:/Users/Alice/My%20Repo/'), {
    name: 'My Repo',
    path: 'C:/Users/Alice/My Repo'
  });
  assert.deepEqual(parseWorkspaceUri('vscode-remote://ssh-remote+box/home/dev/app'), {
    name: 'app',
    path: '/home/dev/app'
  });
  assert.equal(parseWorkspaceUri(''), null);
});

test('readConversationDb reads fixture DB, deduplicates checkpoints, and falls back to cache on transient failure', () => {
  clearDbCache();
  const dir = makeTempDir();
  try {
    const dbPath = join(dir, 'conv-1.db');
    const now = Date.parse('2026-12-08T12:00:00Z');
    const chat = Buffer.concat([
      pbVarint(3, 1533),
      pbBytes(4, Buffer.concat([pbVarint(2, 500), pbVarint(3, 100), pbVarint(5, 1500)])),
      pbBytes(20, Buffer.concat([pbBytes(1, 'request_id'), pbBytes(2, 'req-1')]))
    ]);
    const genBlob = Buffer.concat([pbBytes(1, chat), pbBytes(2, encodeVarint(1))]);
    const step1 = pbBytes(1, pbTimestamp(now - 60_000));
    const cpUsageDup = Buffer.concat([pbVarint(1, 1533), pbVarint(2, 500), pbVarint(3, 100), pbBytes(7, 'req-1')]);
    const cpUsageNew = Buffer.concat([pbVarint(1, 1533), pbVarint(2, 200), pbVarint(3, 50), pbBytes(7, 'req-cp-2')]);
    const step2 = Buffer.concat([pbBytes(1, pbTimestamp(now - 30_000)), pbBytes(9, cpUsageDup)]);
    const step3 = Buffer.concat([pbBytes(1, pbTimestamp(now - 20_000)), pbBytes(9, cpUsageNew)]);

    createFixtureConversationDb(dbPath, {
      generations: [{ idx: 0, data: genBlob }],
      steps: [
        { idx: 1, stepType: 1, metadata: step1 },
        { idx: 2, stepType: 23, metadata: step2 },
        { idx: 3, stepType: 23, metadata: step3 }
      ],
      workspaceUri: 'file:///C:/work/demo-app'
    });

    const first = readConversationDb(dbPath, { now });
    assert.ok(first);
    assert.equal(first.generations.length, 1);
    assert.equal(first.checkpointRequests.length, 1);
    assert.equal(first.checkpointRequests[0].requestId, 'req-cp-2');
    assert.equal(first.workspace.name, 'demo-app');

    // Corrupt the DB file and force re-read: should fall back to cached value instead of returning null
    writeFileSync(dbPath, 'not a sqlite file');
    const errors = [];
    const fallback = readConversationDb(dbPath, { force: true, now: now + 10_000, logger: m => errors.push(m) });
    assert.equal(fallback, first);
    assert.equal(errors.length, 1);
  } finally {
    clearDbCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- Sources tests ---
test('sources resolves platform roots, discovers sources, and lists DBs with WAL mtime precedence', () => {
  assert.equal(
    getOrcaAgySessionsRoot({ platform: 'win32', env: { APPDATA: 'C:\\AppData' }, home: 'C:\\Users\\U' }),
    join('C:\\AppData', 'orca', 'agy-sessions')
  );
  assert.equal(
    getOrcaAgySessionsRoot({ platform: 'darwin', env: {}, home: '/Users/u' }),
    join('/Users/u', 'Library', 'Application Support', 'orca', 'agy-sessions')
  );
  assert.equal(
    getOrcaAgySessionsRoot({ platform: 'linux', env: { XDG_CONFIG_HOME: '/cfg' }, home: '/home/u' }),
    join('/cfg', 'orca', 'agy-sessions')
  );

  const dir = makeTempDir();
  try {
    const orcaSess = join(dir, 'orca-sessions', 's1', 'conversations');
    const desktopConv = join(dir, 'desktop', 'conversations');
    mkdirSync(orcaSess, { recursive: true });
    mkdirSync(desktopConv, { recursive: true });

    const oldDb = join(orcaSess, 'old-conv.db');
    const walDb = join(desktopConv, 'active-conv.db');
    const ignored = join(desktopConv, 'bad.name.db');
    writeFileSync(oldDb, '');
    writeFileSync(walDb, '');
    writeFileSync(`${walDb}-wal`, '');
    writeFileSync(ignored, '');

    const now = Date.now();
    const fortyDaysAgo = new Date(now - 40 * 86400_000);
    const twoMinAgo = new Date(now - 120_000);
    utimesSync(oldDb, fortyDaysAgo, fortyDaysAgo);
    utimesSync(walDb, fortyDaysAgo, fortyDaysAgo);
    utimesSync(`${walDb}-wal`, twoMinAgo, twoMinAgo);

    const sources = discoverDataSources({
      home: dir,
      env: {
        ORCA_AGY_SESSIONS_DIR: join(dir, 'orca-sessions'),
        ANTIGRAVITY_APP_DATA_DIR: join(dir, 'desktop'),
        ANTIGRAVITY_CLI_DATA_DIR: join(dir, 'missing-cli')
      }
    });
    assert.equal(sources.length, 2);

    const bounded = listConversationDbFiles(sources, { maxAgeMs: 30 * 86400_000, now });
    assert.deepEqual(bounded.map(f => f.conversationId), ['active-conv']);

    const unbounded = listConversationDbFiles(sources, { maxAgeMs: 0, now });
    assert.deepEqual(unbounded.map(f => f.conversationId), ['active-conv', 'old-conv']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- Quota tests ---
test('groupKeyOf handles 3p underscore/hyphen boundaries and argon pools', () => {
  assert.equal(groupKeyOf('', '3p_weekly'), 'claude');
  assert.equal(groupKeyOf('', '3p-5h'), 'claude');
  assert.equal(groupKeyOf('Argon Models', 'argon-5h'), 'argon');
  assert.equal(groupKeyOf('Gemini Models', 'gemini-5h'), 'gemini');
});

test('parseAgyUsageJson parses 5h and weekly buckets and uses passed now deterministically', () => {
  const now = Date.parse('2026-12-08T12:00:00Z');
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
              { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
              { id: '3p_5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 1, reset_time: '2026-12-08T11:00:00Z' }
            ]
          }
        ]
      }
    }
  });

  const snap = parseAgyUsageJson(sample, now);
  assert.equal(snap.groups.length, 2);
  assert.equal(snap.lowest5h, 98.1);
  assert.equal(snap.lowestWeekly, 96.8);
  assert.equal(snap.tone, 'success');
  assert.equal(snap.groups[1].buckets[0].resetTimeMs, null);
  assert.equal(snap.groups[1].buckets[1].resetTimeMs, null);
});

test('readPowertoolsQuotaFallback uses sample lastAt, filters expired cycles, and names Argon group', () => {
  const dir = makeTempDir();
  try {
    const dataDir = join(dir, '.gemini', 'antigravity', 'plugin_data', 'agy-powertools');
    mkdirSync(dataDir, { recursive: true });
    const now = Date.parse('2026-12-08T12:00:00Z');
    const samples = [
      {
        id: 'acct::argon-5h',
        active: true,
        resetTimeMs: now + 3600_000,
        lastAt: now - 300_000,
        checkpoints: [{ fraction: 0.75 }]
      },
      {
        id: 'acct::gemini-5h',
        active: true,
        resetTimeMs: now - 60_000, // already expired cycle -> must be ignored
        lastAt: now - 7200_000,
        checkpoints: [{ fraction: 0.1 }]
      }
    ];
    writeFileSync(join(dataDir, 'quota-samples.json'), JSON.stringify(samples));

    const snap = readPowertoolsQuotaFallback({ home: dir, now });
    assert.ok(snap);
    assert.equal(snap.source, 'powertools-cache');
    assert.equal(snap.fetchedAtMs, now - 300_000);
    assert.equal(snap.groups.length, 1);
    assert.equal(snap.groups[0].name, 'Argon Models');
    assert.equal(snap.lowest5h, 75);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fetchQuota honors pre-aborted AbortSignal immediately', async () => {
  const controller = new AbortController();
  controller.abort();
  const res = await fetchQuota({ signal: controller.signal });
  assert.equal(res.source, 'none');
  assert.equal(res.error, 'Aborted');
});

// --- Analytics tests ---
test('resolveRequestSpeed uses streamingMs for genuine streams and falls back on buffered tail flush', () => {
  const streamed = resolveRequestSpeed({ outputTokens: 400, ttftMs: 1200, streamingMs: 4000, durationMs: 5200 });
  assert.equal(streamed.tpsMode, 'stream');
  assert.equal(streamed.tps, 100);

  const buffered = resolveRequestSpeed({ outputTokens: 1000, ttftMs: 9900, streamingMs: 100, durationMs: 10000 });
  assert.equal(buffered.tpsMode, 'whole');
  assert.equal(buffered.tps, 100);
});

test('robustPeakTps filters single extreme spike via IQR fence and ignores errored rows', () => {
  const rows = [
    { outputTokens: 300, streamingMs: 4000, tps: 70, wholeTps: 60, tpsMode: 'stream' },
    { outputTokens: 300, streamingMs: 4000, tps: 75, wholeTps: 65, tpsMode: 'stream' },
    { outputTokens: 300, streamingMs: 4000, tps: 80, wholeTps: 70, tpsMode: 'stream' },
    { outputTokens: 300, streamingMs: 4000, tps: 85, wholeTps: 75, tpsMode: 'stream' },
    { outputTokens: 300, streamingMs: 4000, tps: 90, wholeTps: 80, tpsMode: 'stream' },
    { outputTokens: 300, streamingMs: 4000, tps: 500, wholeTps: 85, tpsMode: 'stream' },
    { outputTokens: 300, streamingMs: 4000, tps: 999, wholeTps: 999, tpsMode: 'stream', error: 'timeout' }
  ];
  assert.equal(robustPeakTps(rows), 90);
});

test('computeCacheWarmth tracks 5-minute window for Gemini, Claude, and Orchestrator models', () => {
  const now = 1_700_000_000_000;
  const warmth = computeCacheWarmth([
    { model: 'Orchestrator (Neon)', timestampMs: now - 60_000, inputTokens: 1000, cacheReadTokens: 9000, error: '' }
  ], now);
  assert.equal(warmth.hitPercent, 90);
  assert.equal(warmth.remainingMs, 240_000);
  assert.equal(warmth.isWarm, true);
});

test('aggregateTelemetry honors range=all beyond 30d, excludes errored rows from TPS/TTFT, and reports accurate scannedDbCount', () => {
  clearDbCache();
  const dir = makeTempDir();
  try {
    const convDir = join(dir, 'conversations');
    mkdirSync(convDir, { recursive: true });
    const now = Date.parse('2026-12-08T12:00:00Z');
    const oldTs = now - 45 * 86400_000;

    // Recent DB with 1 valid + 1 errored generation
    const okChat = Buffer.concat([
      pbVarint(3, 1533),
      pbBytes(4, Buffer.concat([pbVarint(2, 200), pbVarint(3, 400), pbVarint(5, 800)])),
      pbBytes(11, pbTimestamp(1000)),
      pbBytes(12, pbTimestamp(4000))
    ]);
    const errChat = Buffer.concat([
      pbVarint(3, 1533),
      pbBytes(4, Buffer.concat([pbVarint(2, 100), pbVarint(3, 50), pbVarint(5, 0)])),
      pbBytes(11, pbTimestamp(50000)),
      pbBytes(12, pbTimestamp(5000))
    ]);
    const recentDb = join(convDir, 'recent-1.db');
    createFixtureConversationDb(recentDb, {
      generations: [
        { idx: 0, data: Buffer.concat([pbBytes(1, okChat), pbBytes(2, encodeVarint(1))]) },
        { idx: 1, data: Buffer.concat([pbBytes(1, errChat), pbBytes(2, encodeVarint(2)), pbBytes(5, 'stream aborted')]) }
      ],
      steps: [
        { idx: 1, metadata: pbBytes(1, pbTimestamp(now - 10_000)) },
        { idx: 2, metadata: pbBytes(32, pbTimestamp(now - 5_000)) } // fallback to startedMs
      ]
    });

    // Old DB (>30d ago)
    const oldDb = join(convDir, 'old-45d.db');
    createFixtureConversationDb(oldDb, {
      generations: [
        { idx: 0, data: Buffer.concat([pbBytes(1, okChat), pbBytes(2, encodeVarint(1))]) }
      ],
      steps: [
        { idx: 1, metadata: pbBytes(1, pbTimestamp(oldTs)) }
      ]
    });
    const oldDate = new Date(oldTs);
    utimesSync(oldDb, oldDate, oldDate);

    const sources = [{ id: 'desktop', kind: 'desktop', label: 'Desktop', appDataDir: dir, conversationsDir: convDir }];
    const todayRes = aggregateTelemetry({ range: 'today', sourceFilter: 'all', now, sources });
    assert.equal(todayRes.summary.requests, 2);
    assert.equal(todayRes.summary.errors, 1);
    assert.equal(todayRes.summary.avgTps, 100); // errored row excluded
    assert.equal(todayRes.summary.latestTtftMs, 1000); // errored 50s TTFT excluded

    const allRes = aggregateTelemetry({ range: 'all', sourceFilter: 'all', now, sources });
    assert.equal(allRes.scannedDbCount, 2);
    assert.equal(allRes.summary.requests, 3);
    assert.equal(rangeStartMs('all', now), 0);
  } finally {
    clearDbCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- Worker main.mjs tests ---
test('formatStatusBar respects language=auto locale and compact mode', () => {
  const quota = { lowest5h: 82.4, lowestWeekly: 91.2, tone: 'success', groups: [] };
  const telemetry = { summary: { latestTps: 105.6, latestCacheHitPercent: 88.2, requests: 3 } };

  const enBar = formatStatusBar(quota, telemetry, { language: 'auto', statusBarFormat: 'detailed' }, 'en-US');
  assert.equal(enBar.text, 'AGY 82%·91% | 106 t/s | 88% cache');

  const zhBar = formatStatusBar(quota, telemetry, { language: 'auto', statusBarFormat: 'detailed' }, 'zh-CN');
  assert.equal(zhBar.text, 'AGY 82%·91% | 106 t/s | 88% 缓存');

  const compactBar = formatStatusBar(quota, telemetry, { language: 'en', statusBarFormat: 'compact' }, 'en-US');
  assert.equal(compactBar.text, 'AGY 82%·91% | 106 t/s');
});

test('activate/deactivate honors settings.dataSource on initial state.get, preserves panel filter on unrelated settings change, and validates RPC inputs', async () => {
  const handlers = new Map();
  let settingsChangeCb = null;
  let currentSettings = {
    language: 'en',
    dataSource: 'orca',
    statusBarFormat: 'detailed',
    quotaRefreshSeconds: 60,
    telemetryRefreshSeconds: 60
  };
  let disposedCount = 0;

  const mockOrca = {
    locale: 'en-US',
    log: () => {},
    host: { has: () => false, call: async () => {} },
    storage: {
      get: async () => ({ groups: [], fetchedAtMs: Date.now(), source: 'agy-cli', tone: 'neutral', error: null }),
      set: async () => {}
    },
    settings: {
      get: async () => ({ ...currentSettings }),
      onDidChange: cb => {
        settingsChangeCb = cb;
        return { dispose: () => { disposedCount++; } };
      }
    },
    panels: {
      handle: (name, fn) => {
        handlers.set(name, fn);
        return { dispose: () => { disposedCount++; } };
      },
      post: () => {}
    },
    commands: {
      register: () => ({ dispose: () => { disposedCount++; } })
    },
    events: {
      on: () => ({ dispose: () => { disposedCount++; } })
    }
  };

  try {
    await activate(mockOrca);

    // 1. Initial state.get({}) must preserve settings.dataSource ('orca')
    const snap1 = await handlers.get('state.get')({});
    assert.equal(snap1.sourceFilter, 'orca');

    // 2. Invalid RPC inputs must be ignored
    const snapInvalid = await handlers.get('telemetry.refresh')({ range: 'invalid-range', sourceFilter: 'invalid-src' });
    assert.equal(snapInvalid.range, 'today');
    assert.equal(snapInvalid.sourceFilter, 'orca');

    // 3. User switches sourceFilter to 'desktop'; changing unrelated setting must NOT reset it
    const snapDesktop = await handlers.get('telemetry.refresh')({ range: '7d', sourceFilter: 'desktop' });
    assert.equal(snapDesktop.sourceFilter, 'desktop');

    currentSettings = { ...currentSettings, quotaRefreshSeconds: 30 };
    await settingsChangeCb();
    const snapAfterUnrelated = await handlers.get('state.get')({});
    assert.equal(snapAfterUnrelated.sourceFilter, 'desktop');
  } finally {
    deactivate();
  }
  assert.equal(disposedCount, 6);
});

test('formatStatusBar keeps tooltip within Orca 256-character limit even with many quota groups', () => {
  const longGroups = Array.from({ length: 8 }, (_, idx) => ({
    key: `g${idx}`,
    name: `Very Long Model Pool Group Name #${idx}`,
    buckets: [
      { id: `b${idx}-5h`, window: '5h', remainingPercent: 95.5, resetTimeMs: Date.now() + 3600_000 },
      { id: `b${idx}-wk`, window: 'weekly', remainingPercent: 88.2, resetTimeMs: Date.now() + 5 * 86400_000 }
    ]
  }));
  const bar = formatStatusBar(
    { groups: longGroups, lowest5h: 95.5, lowestWeekly: 88.2, tone: 'success' },
    {
      summary: { requests: 42, latestTps: 160, avgTps: 140, p50TtftMs: 5200, cacheHitPercent: 94.1, cacheReadTokens: 2_500_000, inputTokens: 150_000 },
      activeContext: { usedTokens: 160_000, maxTokens: 512_000, percent: 31.2 }
    },
    { language: 'zh', statusBarFormat: 'detailed' },
    'zh-CN'
  );
  assert.ok(bar.tooltip.length <= 256, `tooltip length ${bar.tooltip.length} exceeded 256`);
});

test('live smoke test: aggregateTelemetry and fetchQuota run cleanly on this machine', { skip: process.env.RUN_LIVE_TESTS !== '1' }, async () => {
  const tel = aggregateTelemetry({ range: 'today', sourceFilter: 'all' });
  assert.equal(tel.sqliteAvailable, true);
  assert.equal(typeof tel.summary.requests, 'number');

  const quota = await fetchQuota();
  assert.ok(['agy-cli', 'powertools-cache', 'none'].includes(quota.source));
});

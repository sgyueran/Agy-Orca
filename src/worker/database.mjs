import { createRequire } from 'node:module';
import { existsSync, statSync } from 'node:fs';
import { decodeFields, decodePackedVarints, firstField, nestedFields, fieldString, fieldTimestampMs, fieldDurationMs } from './protobuf.mjs';

let DatabaseSync = null;
try {
  const mod = process.getBuiltinModule?.('node:sqlite')
    || (typeof import.meta?.url === 'string' && import.meta.url.startsWith('file:')
      ? createRequire(import.meta.url)('node:sqlite')
      : null);
  DatabaseSync = mod?.DatabaseSync || null;
} catch {
  DatabaseSync = null;
}

// Known Antigravity model enum mappings (fallback when string name is omitted).
export const KNOWN_MODEL_ENUMS = new Map([
  [342, 'GPT-OSS 120B (Medium)'],
  [1016, 'Gemini 3.1 Pro (High)'],
  [1026, 'Claude Opus 4.6 (Thinking)'],
  [1035, 'Claude Sonnet 4.6 (Thinking)'],
  [1071, 'Gemini 3.6 Flash (High)'],
  [1132, 'Gemini 3.5 Flash (High)'],
  [1298, 'Gemini 3.7 Flash'],
  [1318, 'Gemini 3.8 Flash'],
  [1319, 'Gemini 3.8 Flash (Medium)'],
  [1320, 'Gemini 3.8 Flash'],
  [1401, 'Claude Opus 5.5 (Medium)'],
  [1402, 'Claude Opus 5.5 (High)'],
  [1417, 'Gemini 4 Argon (High)'],
  [1418, 'Gemini 4 Argon (Medium)'],
  [1419, 'Gemini 4 Argon (Low)'],
  [1427, 'Gemini 4 Carbon (High)'],
  [1437, 'Gemini 4 Carbon (Medium)'],
  [1525, 'Gemini 4 Hydrogen (High)'],
  [1526, 'Gemini 4 Hydrogen (Medium)'],
  [1528, 'Gemini 4 Hydrogen (XHigh)'],
  [1530, 'Gemini 4 Hydrogen (High)'],
  [1532, 'Gemini 4 Neon (High)'],
  [1533, 'Gemini 4 Neon (Medium)'],
  [1535, 'Gemini 4 Neon (XHigh)'],
  [1537, 'Orchestrator (Neon)'],
  [1668, 'Orchestrator (Argon)'],
  [1669, 'Gemini 4 Hydrogen (Orchestrator)']
]);

const dbCache = new Map();
const MAX_DB_CACHE = 2048;
const ACTIVE_DB_WINDOW_MS = 5 * 60_000;
const ACTIVE_DB_CACHE_TTL_MS = 4_000;

export function clearDbCache() {
  dbCache.clear();
}

export function decodeGeneration(bytes) {
  const gen = decodeFields(bytes);
  const chat = nestedFields(gen, 1);
  const plannerConfig = nestedFields(gen, 3);
  const planExecute = nestedFields(plannerConfig, 60);
  const usage = nestedFields(chat, 4);
  const start = nestedFields(chat, 9);
  const context = nestedFields(start, 10);
  const breakdown = nestedFields(context, 3);

  const modelEnum = firstField(chat, 3, 0) || null;
  const executionModelEnum = firstField(planExecute, 1, 0) || null;

  const stepIndices = (gen.get(2) || []).flatMap(val => {
    if (typeof val === 'number') return [val];
    if (!val || typeof val !== 'object' || !val.length) return [];
    try {
      return decodePackedVarints(val);
    } catch {
      return [];
    }
  });

  let requestId = '';
  for (const entryBytes of chat.get(20) || []) {
    if (typeof entryBytes === 'number') continue;
    try {
      const entry = decodeFields(entryBytes);
      if (fieldString(entry, 1) === 'request_id') {
        requestId = fieldString(entry, 2);
        break;
      }
    } catch {}
  }

  const maxTokens = firstField(context, 4, 0);
  const categories = [];
  if (maxTokens > 0) {
    let idx = 0;
    for (const buf of breakdown.get(1) || []) {
      if (!buf || typeof buf === 'number' || !(Buffer.isBuffer(buf) || buf instanceof Uint8Array)) continue;
      try {
        const group = decodeFields(buf);
        categories.push({
          key: `group-${idx++}`,
          label: fieldString(group, 1),
          tokens: Math.max(0, firstField(group, 4, 0))
        });
      } catch {}
    }
  }
  const contextInfo = maxTokens > 0
    ? {
        usedTokens: Math.max(0, firstField(context, 1, 0)),
        maxTokens,
        categories
      }
    : null;

  return {
    executionId: fieldString(gen, 4),
    error: fieldString(gen, 5),
    stepIndices,
    modelName: fieldString(chat, 21) || fieldString(chat, 19) || KNOWN_MODEL_ENUMS.get(modelEnum) || '',
    modelEnum,
    executionModelEnum,
    role: executionModelEnum ? (modelEnum === executionModelEnum ? 'execution' : 'planner') : '',
    inputTokens: Math.max(0, firstField(usage, 2, 0)),
    cacheReadTokens: Math.max(0, firstField(usage, 5, 0)),
    outputTokens: Math.max(0, firstField(usage, 3, 0)),
    thinkingTokens: Math.max(0, firstField(usage, 9, 0)),
    responseTokens: Math.max(0, firstField(usage, 10, 0)),
    requestId,
    retries: Math.max(0, firstField(chat, 14, 0)),
    ttftMs: fieldDurationMs(chat, 11),
    streamingMs: fieldDurationMs(chat, 12),
    context: contextInfo
  };
}

export function parseWorkspaceUri(uri = '') {
  const raw = String(uri || '').trim();
  if (!raw) return null;
  let path = raw;
  if (/^file:\/\//i.test(path)) {
    path = path.replace(/^file:\/\//i, '');
    if (/^localhost\//i.test(path)) path = path.slice('localhost'.length);
  } else if (/^vscode-remote:\/\//i.test(path)) {
    path = path.replace(/^vscode-remote:\/\/[^/]*/i, '');
  }
  try {
    path = decodeURIComponent(path);
  } catch {}
  path = path.replace(/\\/g, '/');
  if (/^\/[a-zA-Z]:(?:\/|$)/.test(path)) path = path.slice(1);
  if (path.length > 1) path = path.replace(/\/+$/, '');
  if (!path) return null;
  const segments = path.split('/').filter(Boolean);
  return { name: segments.at(-1) || path, path };
}

function decodeWorkspaceMetadata(bytes) {
  if (!bytes || !bytes.length) return null;
  try {
    const root = decodeFields(bytes);
    for (const buf of root.get(1) || []) {
      if (!buf || typeof buf === 'number' || !buf.length) continue;
      try {
        const w = decodeFields(buf);
        const parsed = parseWorkspaceUri(fieldString(w, 1) || fieldString(w, 2));
        if (parsed) return parsed;
      } catch {}
    }
  } catch {}
  return null;
}

function statInfo(filePath) {
  try {
    const st = statSync(filePath);
    return { stamp: `${st.mtimeMs}:${st.size}`, mtimeMs: st.mtimeMs };
  } catch {
    return null;
  }
}

export function dbFileStamp(dbPath) {
  const base = statInfo(dbPath);
  if (!base) return '';
  const wal = statInfo(`${dbPath}-wal`);
  return `${base.stamp}|${wal ? wal.stamp : ''}`;
}

function dbFileStampWithMtime(dbPath) {
  const base = statInfo(dbPath);
  if (!base) return null;
  const wal = statInfo(`${dbPath}-wal`);
  return {
    stamp: `${base.stamp}|${wal ? wal.stamp : ''}`,
    mtimeMs: wal && wal.mtimeMs > base.mtimeMs ? wal.mtimeMs : base.mtimeMs
  };
}

export function isSqliteAvailable() {
  return Boolean(DatabaseSync);
}

export function readConversationDb(dbPath, { force = false, now = Date.now(), logger = null } = {}) {
  if (!DatabaseSync || !existsSync(dbPath)) return null;
  const fileInfo = dbFileStampWithMtime(dbPath);
  if (!fileInfo) return null;
  const { stamp, mtimeMs } = fileInfo;

  const cached = dbCache.get(dbPath);
  const isActiveDb = Number.isFinite(mtimeMs) && (now - mtimeMs) <= ACTIVE_DB_WINDOW_MS;
  const activeCacheFresh = !isActiveDb || (now - (cached?.cachedAtMs || 0)) < ACTIVE_DB_CACHE_TTL_MS;
  if (!force && cached && cached.stamp === stamp && activeCacheFresh) {
    dbCache.delete(dbPath);
    dbCache.set(dbPath, cached);
    return cached.value;
  }

  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=1500;');

    const generations = [];
    const coveredSteps = new Set();
    const coveredRequestIds = new Set();

    for (const row of db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx').all()) {
      try {
        const g = { index: row.idx, ...decodeGeneration(row.data) };
        generations.push(g);
        for (const si of g.stepIndices) coveredSteps.add(si);
        if (g.requestId) coveredRequestIds.add(g.requestId);
      } catch {}
    }

    const times = new Map();
    const checkpointRequests = [];
    const cols = db.prepare('PRAGMA table_info(steps)').all().map(c => c.name);
    const hasStepType = cols.includes('step_type');
    const stepQuery = hasStepType
      ? 'SELECT idx, step_type, metadata FROM steps ORDER BY idx'
      : 'SELECT idx, metadata FROM steps ORDER BY idx';

    for (const row of db.prepare(stepQuery).all()) {
      try {
        const f = decodeFields(row.metadata);
        const createdMs = fieldTimestampMs(f, 1);
        const viewableMs = fieldTimestampMs(f, 6);
        const finishedMs = fieldTimestampMs(f, 7);
        const completedMs = fieldTimestampMs(f, 8);
        const startedMs = fieldTimestampMs(f, 32);
        times.set(row.idx, { createdMs, viewableMs, finishedMs, completedMs, startedMs });

        if (hasStepType && row.step_type === 23 && !coveredSteps.has(row.idx)) {
          const usage9 = f.has(9) ? nestedFields(f, 9) : null;
          const hasUsage9 = Boolean(
            usage9 && usage9.size &&
            (firstField(usage9, 2, 0) > 0 || firstField(usage9, 3, 0) > 0 || firstField(usage9, 5, 0) > 0)
          );
          const usage = hasUsage9 ? usage9 : nestedFields(nestedFields(f, 28), 2);
          if (usage && usage.size) {
            const modelEnum = firstField(usage, 1, 0) || null;
            const inputTokens = Math.max(0, firstField(usage, 2, 0));
            const outputTokens = Math.max(0, firstField(usage, 3, 0));
            const cacheReadTokens = Math.max(0, firstField(usage, 5, 0));
            const thinkingTokens = Math.max(0, firstField(usage, 9, 0));
            const responseTokens = Math.max(0, firstField(usage, 10, 0));
            const requestId = fieldString(usage, 7) || fieldString(usage, 11) || fieldString(f, 35) || '';
            if ((inputTokens > 0 || outputTokens > 0 || cacheReadTokens > 0) && (!requestId || !coveredRequestIds.has(requestId))) {
              if (requestId) coveredRequestIds.add(requestId);
              const startMs = Number.isFinite(createdMs) ? createdMs : startedMs;
              const endMs = completedMs ?? finishedMs;
              const durationMs = Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs ? endMs - startMs : null;
              checkpointRequests.push({
                stepIndex: row.idx,
                modelName: KNOWN_MODEL_ENUMS.get(modelEnum) || '',
                requestId,
                timestampMs: Number.isFinite(startMs) ? startMs : (Number.isFinite(endMs) ? endMs : null),
                durationMs,
                inputTokens,
                cacheReadTokens,
                outputTokens,
                thinkingTokens,
                responseTokens,
                kind: 'checkpoint'
              });
            }
          }
        }
      } catch {}
    }

    let workspace = null;
    try {
      const metaRow = db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'").get();
      if (metaRow?.data) workspace = decodeWorkspaceMetadata(metaRow.data);
    } catch {}

    const value = { generations, times, checkpointRequests, workspace };
    dbCache.delete(dbPath);
    if (dbCache.size >= MAX_DB_CACHE) {
      dbCache.delete(dbCache.keys().next().value);
    }
    dbCache.set(dbPath, { stamp, mtimeMs, cachedAtMs: now, value });
    return value;
  } catch (err) {
    if (typeof logger === 'function') {
      logger(`readConversationDb failed (${dbPath}): ${err?.message || err}`);
    }
    if (cached?.value) {
      return cached.value;
    }
    return null;
  } finally {
    try { db?.close(); } catch {}
  }
}

import { readConversationDb, isSqliteAvailable } from './database.mjs';
import { discoverDataSources, listConversationDbFiles } from './sources.mjs';

const FIVE_HOURS_MS = 5 * 3600_000;
const DAY_MS = 24 * 3600_000;
const CACHE_WARM_WINDOW_MS = 5 * 60_000;
const extractedCache = new WeakMap();

export function isBufferedTailFlush(outputTokens, streamingMs, durationMs) {
  return Boolean(
    durationMs > 0 &&
    streamingMs != null &&
    streamingMs < 1500 &&
    (streamingMs / durationMs) < 0.06 &&
    outputTokens >= 500
  );
}

export function resolveRequestSpeed({ outputTokens, ttftMs, streamingMs, durationMs } = {}) {
  const outTok = Number.isFinite(outputTokens) ? outputTokens : 0;
  const resolvedDurationMs = durationMs != null
    ? durationMs
    : (ttftMs != null && streamingMs != null ? ttftMs + streamingMs : null);
  const bufferedTail = isBufferedTailFlush(outTok, streamingMs, resolvedDurationMs);
  const isStreamed = Boolean(
    streamingMs != null &&
    streamingMs >= 500 &&
    outTok >= 20 &&
    !bufferedTail
  );
  const tpsDurationMs = isStreamed ? streamingMs : resolvedDurationMs;
  const tps = outTok > 0 && tpsDurationMs != null && tpsDurationMs > 0
    ? Number(((outTok * 1000) / tpsDurationMs).toFixed(1))
    : null;
  const wholeTps = outTok > 0 && resolvedDurationMs != null && resolvedDurationMs > 0
    ? Number(((outTok * 1000) / resolvedDurationMs).toFixed(1))
    : null;
  const tpsMode = tps == null ? null : (isStreamed ? 'stream' : 'whole');
  return { durationMs: resolvedDurationMs, tpsDurationMs, tps, wholeTps, tpsMode, isStreamed };
}

export function robustPeakTps(rows) {
  const valid = [];
  for (const r of rows || []) {
    if (!r || r.error || r.kind === 'checkpoint') continue;
    if (!(r.outputTokens > 0) || !(r.tps > 0)) continue;
    valid.push(r);
  }
  if (!valid.length) return null;

  const sustained = valid.filter(r => r.streamingMs != null && r.streamingMs >= 3000 && r.outputTokens >= 100 && r.tpsMode !== 'whole');
  const pool = sustained.length ? sustained : valid;
  const values = pool.map(r => r.tps).sort((a, b) => a - b);
  if (values.length < 5) return values.at(-1);

  const q = p => {
    const pos = (values.length - 1) * p;
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    return lo === hi ? values[lo] : values[lo] + (values[hi] - values[lo]) * (pos - lo);
  };
  const q1 = q(0.25);
  const q3 = q(0.75);
  const fence = Math.max(q3 + 1.5 * (q3 - q1), q3 * 1.25);
  const accepted = pool.filter(r => r.tps <= fence || (r.wholeTps != null && r.wholeTps >= r.tps * 0.5));
  return accepted.length ? Math.max(...accepted.map(r => r.tps)) : values.at(-1);
}

function summarizeAverageSpeed(rows) {
  const stream = { output: 0, duration: 0 };
  const whole = { output: 0, duration: 0 };
  for (const r of rows || []) {
    if (!r || r.error || r.kind === 'checkpoint' || !(r.outputTokens > 0)) continue;
    const dur = r.tpsDurationMs > 0 ? r.tpsDurationMs : r.durationMs;
    if (!(dur > 0)) continue;
    const bucket = r.tpsMode === 'stream' ? stream : whole;
    bucket.output += r.outputTokens;
    bucket.duration += dur;
  }
  const primary = stream.duration > 0 ? stream : whole;
  return primary.duration > 0 ? Number(((primary.output * 1000) / primary.duration).toFixed(1)) : null;
}

function summarizeTtft(rows) {
  const vals = [];
  let latest = null;
  for (const r of rows || []) {
    if (!r || r.error || r.kind === 'checkpoint') continue;
    if (Number.isFinite(r.ttftMs) && r.ttftMs > 0) {
      vals.push(r.ttftMs);
      if (!latest || (r.timestampMs || 0) >= (latest.timestampMs || 0)) latest = r;
    }
  }
  if (!vals.length) {
    return { avgTtftMs: null, p50TtftMs: null, p90TtftMs: null, latestTtftMs: null };
  }
  const sorted = vals.slice().sort((a, b) => a - b);
  const pct = p => {
    const pos = (sorted.length - 1) * p;
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    return Math.round(sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo));
  };
  return {
    avgTtftMs: Math.round(vals.reduce((s, v) => s + v, 0) / vals.length),
    p50TtftMs: pct(0.5),
    p90TtftMs: pct(0.9),
    latestTtftMs: latest ? Math.round(latest.ttftMs) : null
  };
}

export function extractRequestsFromDb(dbData, meta) {
  if (!dbData) return { requests: [], latestContext: null };
  const projectName = dbData.workspace?.name || '';
  const projectPath = dbData.workspace?.path || '';
  const requests = [];
  let latestContext = null;

  for (const g of dbData.generations || []) {
    if (!g.modelName && !g.error && !(g.outputTokens > 0) && !(g.inputTokens > 0) && !(g.cacheReadTokens > 0)) continue;
    const times = (g.stepIndices || []).map(idx => dbData.times.get(idx)).filter(Boolean);
    const stepTimestamps = times
      .map(t => (Number.isFinite(t.createdMs) ? t.createdMs : Number.isFinite(t.startedMs) ? t.startedMs : Number.isFinite(t.viewableMs) ? t.viewableMs : Number.isFinite(t.completedMs) ? t.completedMs : t.finishedMs))
      .filter(Number.isFinite);
    const timestampMs = stepTimestamps.length ? Math.min(...stepTimestamps) : null;
    const timing = g.stepIndices.length === 1 && (g.ttftMs == null || g.streamingMs == null) ? times[0] : null;
    const posElapsed = (a, b) => Number.isFinite(a) && Number.isFinite(b) && b > a ? b - a : null;
    const start = timing?.createdMs ?? timing?.startedMs;
    const end = timing?.finishedMs ?? timing?.completedMs;
    const ttftMs = g.ttftMs ?? posElapsed(start, timing?.viewableMs);
    const streamingMs = g.streamingMs ?? posElapsed(timing?.viewableMs, end);
    const stepDurationMs = posElapsed(start, end);
    const speed = resolveRequestSpeed({
      outputTokens: g.outputTokens,
      ttftMs,
      streamingMs,
      durationMs: stepDurationMs
    });

    const totalIn = g.inputTokens + g.cacheReadTokens;
    const req = {
      id: g.requestId || `${meta.sourceKind}:${meta.conversationId}:${g.executionId}:${g.index}`,
      conversationId: meta.conversationId,
      sourceKind: meta.sourceKind,
      sourceLabel: meta.sourceLabel,
      projectName,
      projectPath,
      timestampMs,
      model: g.modelName || 'Unknown',
      role: g.role || '',
      kind: 'generation',
      inputTokens: g.inputTokens,
      cacheReadTokens: g.cacheReadTokens,
      outputTokens: g.outputTokens,
      thinkingTokens: g.thinkingTokens,
      responseTokens: g.responseTokens,
      cacheHitPercent: totalIn > 0 ? Number(((g.cacheReadTokens / totalIn) * 100).toFixed(1)) : null,
      ttftMs: ttftMs != null ? Math.round(ttftMs) : null,
      streamingMs: streamingMs != null ? Math.round(streamingMs) : null,
      durationMs: speed.durationMs != null ? Math.round(speed.durationMs) : null,
      tpsDurationMs: speed.tpsDurationMs,
      tps: speed.tps,
      wholeTps: speed.wholeTps,
      tpsMode: speed.tpsMode,
      error: g.error || '',
      status: g.error ? 'error' : g.outputTokens > 0 ? 'success' : 'recorded',
      retries: g.retries || 0
    };
    requests.push(req);

    if (g.context && g.context.maxTokens > 0) {
      if (!latestContext || (timestampMs || 0) >= (latestContext.timestampMs || 0)) {
        latestContext = {
          usedTokens: g.context.usedTokens,
          maxTokens: g.context.maxTokens,
          percent: Number(((g.context.usedTokens / g.context.maxTokens) * 100).toFixed(1)),
          categories: g.context.categories || [],
          model: req.model,
          conversationId: meta.conversationId,
          sourceKind: meta.sourceKind,
          sourceLabel: meta.sourceLabel,
          projectName,
          timestampMs
        };
      }
    }
  }

  for (const cp of dbData.checkpointRequests || []) {
    const totalIn = cp.inputTokens + cp.cacheReadTokens;
    const speed = resolveRequestSpeed({ outputTokens: cp.outputTokens, durationMs: cp.durationMs });
    requests.push({
      id: cp.requestId || `cp:${meta.sourceKind}:${meta.conversationId}:${cp.stepIndex}`,
      conversationId: meta.conversationId,
      sourceKind: meta.sourceKind,
      sourceLabel: meta.sourceLabel,
      projectName,
      projectPath,
      timestampMs: Number.isFinite(cp.timestampMs) ? cp.timestampMs : null,
      model: cp.modelName || 'Unknown',
      role: 'checkpoint',
      kind: 'checkpoint',
      inputTokens: cp.inputTokens,
      cacheReadTokens: cp.cacheReadTokens,
      outputTokens: cp.outputTokens,
      thinkingTokens: cp.thinkingTokens,
      responseTokens: cp.responseTokens,
      cacheHitPercent: totalIn > 0 ? Number(((cp.cacheReadTokens / totalIn) * 100).toFixed(1)) : null,
      ttftMs: null,
      streamingMs: null,
      durationMs: speed.durationMs != null ? Math.round(speed.durationMs) : null,
      tpsDurationMs: speed.tpsDurationMs,
      tps: speed.tps,
      wholeTps: speed.wholeTps,
      tpsMode: speed.tpsMode,
      error: '',
      status: cp.outputTokens > 0 ? 'success' : 'recorded',
      retries: 0
    });
  }

  return { requests, latestContext };
}

export function rangeStartMs(range, now = Date.now()) {
  if (range === '5h') return now - FIVE_HOURS_MS;
  if (range === 'today') {
    const d = new Date(now);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }
  if (range === '24h') return now - DAY_MS;
  if (range === '7d') return now - 7 * DAY_MS;
  if (range === '30d') return now - 30 * DAY_MS;
  return 0;
}

export function computeCacheWarmth(requests, now = Date.now()) {
  let latest = null;
  for (const r of requests || []) {
    if (!r || r.error || !Number.isFinite(r.timestampMs)) continue;
    if (r.inputTokens + r.cacheReadTokens <= 0) continue;
    if (!latest || r.timestampMs > latest.timestampMs) latest = r;
  }
  if (!latest) return null;
  const ageMs = Math.max(0, now - latest.timestampMs);
  const totalIn = latest.inputTokens + latest.cacheReadTokens;
  const windowMs = /gemini|claude|orchestrator|neon|argon|hydrogen|carbon/i.test(latest.model || '') ? CACHE_WARM_WINDOW_MS : null;
  return {
    model: latest.model,
    lastRequestAtMs: latest.timestampMs,
    ageMs,
    hitPercent: Number(((latest.cacheReadTokens / totalIn) * 100).toFixed(1)),
    assumedWindowMs: windowMs,
    remainingMs: windowMs == null ? null : Math.max(0, windowMs - ageMs),
    isWarm: windowMs != null ? ageMs < windowMs : false
  };
}

export function aggregateTelemetry({
  range = 'today',
  sourceFilter = 'all',
  now = Date.now(),
  sources: providedSources,
  logger = null
} = {}) {
  const allSources = providedSources || discoverDataSources();
  const activeSources = sourceFilter === 'all'
    ? allSources
    : allSources.filter(s => s.kind === sourceFilter);

  const start = rangeStartMs(range, now);
  const maxAgeMs = start > 0 ? Math.max(DAY_MS, now - start + 3600_000) : 0;
  const dbFiles = listConversationDbFiles(activeSources, { maxAgeMs, now });
  const seenIds = new Set();
  const allRequests = [];
  let activeContext = null;
  let scannedDbCount = 0;

  for (let i = 0; i < dbFiles.length; i++) {
    const file = dbFiles[i];
    if (start > 0 && i >= 3 && file.mtimeMs < start) break;
    const dbData = readConversationDb(file.dbPath, { now, logger });
    if (!dbData) continue;
    scannedDbCount += 1;
    let extracted = extractedCache.get(dbData);
    if (!extracted) {
      extracted = extractRequestsFromDb(dbData, file);
      extractedCache.set(dbData, extracted);
    }
    const { requests, latestContext } = extracted;
    for (const r of requests) {
      if (seenIds.has(r.id)) continue;
      seenIds.add(r.id);
      allRequests.push(r);
    }
    if (latestContext && (!activeContext || (latestContext.timestampMs || 0) > (activeContext.timestampMs || 0))) {
      activeContext = latestContext;
    }
  }

  allRequests.sort((a, b) => (b.timestampMs || 0) - (a.timestampMs || 0));

  const filtered = start > 0
    ? allRequests.filter(r => Number.isFinite(r.timestampMs) && r.timestampMs >= start && r.timestampMs <= now + 60_000)
    : allRequests;

  let inputTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;
  let thinkingTokens = 0;
  let errors = 0;

  const byModel = new Map();
  for (const r of filtered) {
    inputTokens += r.inputTokens;
    cacheReadTokens += r.cacheReadTokens;
    outputTokens += r.outputTokens;
    thinkingTokens += r.thinkingTokens;
    if (r.error) errors += 1;

    const modelKey = r.model || 'Unknown';
    let entry = byModel.get(modelKey);
    if (!entry) {
      entry = {
        model: modelKey,
        requests: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        tokens: 0,
        _rows: []
      };
      byModel.set(modelKey, entry);
    }
    entry.requests += 1;
    entry.inputTokens += r.inputTokens;
    entry.cacheReadTokens += r.cacheReadTokens;
    entry.outputTokens += r.outputTokens;
    entry.thinkingTokens += r.thinkingTokens;
    entry.tokens += r.inputTokens + r.cacheReadTokens + r.outputTokens;
    entry._rows.push(r);
  }

  const totalIn = inputTokens + cacheReadTokens;
  const cacheHitPercent = totalIn > 0 ? Number(((cacheReadTokens / totalIn) * 100).toFixed(1)) : null;

  const latestNonError = filtered.find(r => !r.error && r.kind !== 'checkpoint' && r.tps != null) || allRequests.find(r => !r.error && r.kind !== 'checkpoint' && r.tps != null) || null;
  const latestWithCache = filtered.find(r => !r.error && r.cacheHitPercent != null) || allRequests.find(r => !r.error && r.cacheHitPercent != null) || null;

  const ttft = summarizeTtft(filtered);
  const models = [...byModel.values()]
    .map(m => {
      const mIn = m.inputTokens + m.cacheReadTokens;
      const mTtft = summarizeTtft(m._rows);
      return {
        model: m.model,
        requests: m.requests,
        inputTokens: m.inputTokens,
        cacheReadTokens: m.cacheReadTokens,
        outputTokens: m.outputTokens,
        thinkingTokens: m.thinkingTokens,
        tokens: m.tokens,
        cacheHitPercent: mIn > 0 ? Number(((m.cacheReadTokens / mIn) * 100).toFixed(1)) : null,
        avgTps: summarizeAverageSpeed(m._rows),
        peakTps: robustPeakTps(m._rows),
        avgTtftMs: mTtft.avgTtftMs
      };
    })
    .sort((a, b) => b.tokens - a.tokens || b.requests - a.requests);

  const sourceCounts = { orca: 0, desktop: 0, cli: 0 };
  for (const f of dbFiles) {
    if (f.sourceKind in sourceCounts) sourceCounts[f.sourceKind] += 1;
  }

  return {
    sqliteAvailable: isSqliteAvailable(),
    range,
    sourceFilter,
    scannedAtMs: now,
    scannedDbCount,
    sourceCounts,
    summary: {
      requests: filtered.length,
      totalTokens: inputTokens + cacheReadTokens + outputTokens,
      inputTokens,
      cacheReadTokens,
      outputTokens,
      thinkingTokens,
      cacheHitPercent,
      latestCacheHitPercent: latestWithCache?.cacheHitPercent ?? null,
      avgTps: summarizeAverageSpeed(filtered),
      peakTps: robustPeakTps(filtered),
      latestTps: latestNonError?.tps ?? null,
      ...ttft,
      errors
    },
    cacheWarmth: computeCacheWarmth(allRequests, now),
    activeContext,
    models,
    recentRequests: filtered.slice(0, 30).map(r => ({
      id: r.id,
      timestampMs: r.timestampMs,
      model: r.model,
      sourceKind: r.sourceKind,
      sourceLabel: r.sourceLabel,
      projectName: r.projectName,
      inputTokens: r.inputTokens,
      cacheReadTokens: r.cacheReadTokens,
      outputTokens: r.outputTokens,
      thinkingTokens: r.thinkingTokens,
      cacheHitPercent: r.cacheHitPercent,
      tps: r.tps,
      ttftMs: r.ttftMs,
      durationMs: r.durationMs,
      status: r.status,
      error: r.error
    }))
  };
}

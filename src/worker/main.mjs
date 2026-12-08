import { fetchQuota } from './quota.mjs';
import { aggregateTelemetry } from './analytics.mjs';
import { clearDbCache } from './database.mjs';

const VALID_RANGES = new Set(['5h', 'today', '24h', '7d', '30d', 'all']);
const VALID_SOURCES = new Set(['all', 'orca', 'desktop', 'cli']);

let cleanupFns = [];

function resolveEffectiveLang(language, locale) {
  if (language === 'zh' || language === 'en') return language;
  const loc = String(locale || Intl.DateTimeFormat().resolvedOptions().locale || 'en').toLowerCase();
  return loc.startsWith('zh') ? 'zh' : 'en';
}

function telemetryFingerprint(tel) {
  if (!tel) return '';
  const s = tel.summary || {};
  const ctx = tel.activeContext;
  const topReq = tel.recentRequests?.[0];
  return [
    tel.range,
    tel.sourceFilter,
    tel.scannedDbCount,
    s.requests,
    s.totalTokens,
    s.outputTokens,
    s.cacheHitPercent,
    s.latestTps,
    s.avgTps,
    s.latestTtftMs,
    ctx?.conversationId || '',
    ctx?.usedTokens || 0,
    topReq?.id || '',
    topReq?.timestampMs || 0
  ].join('|');
}

function formatCountdownShort(resetTimeMs, now = Date.now()) {
  if (!Number.isFinite(resetTimeMs) || resetTimeMs <= now) return '';
  const diffSec = Math.max(0, Math.floor((resetTimeMs - now) / 1000));
  const days = Math.floor(diffSec / 86400);
  const hours = Math.floor((diffSec % 86400) / 3600);
  const mins = Math.floor((diffSec % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

function formatCompactTokens(n) {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return String(Math.round(n));
}

const MAX_TOOLTIP_CHARS = 256;

function shortGroupName(name = '') {
  if (/gemini/i.test(name)) return 'Gemini';
  if (/claude|gpt/i.test(name)) return 'Claude/GPT';
  if (/argon/i.test(name)) return 'Argon';
  return String(name || 'Quota').slice(0, 16);
}

export function formatStatusBar(quota, telemetry, settings = {}, locale = '') {
  const parts = [];
  const p5h = quota?.lowest5h != null ? `${Math.round(quota.lowest5h)}%` : null;
  const pWk = quota?.lowestWeekly != null ? `${Math.round(quota.lowestWeekly)}%` : null;

  if (p5h && pWk) {
    parts.push(`AGY ${p5h}·${pWk}`);
  } else if (p5h || pWk) {
    parts.push(`AGY ${p5h || pWk}`);
  } else {
    parts.push('AGY --');
  }

  const tps = telemetry?.summary?.latestTps ?? telemetry?.summary?.avgTps;
  if (tps != null) {
    parts.push(`${Math.round(tps)} t/s`);
  }

  if (settings.statusBarFormat !== 'compact') {
    const cachePct = telemetry?.summary?.latestCacheHitPercent ?? telemetry?.summary?.cacheHitPercent;
    if (cachePct != null) {
      const lang = resolveEffectiveLang(settings.language, locale);
      const label = lang === 'en' ? 'cache' : '缓存';
      parts.push(`${Math.round(cachePct)}% ${label}`);
    }
  }

  const tooltipLines = [];
  if (quota?.groups?.length) {
    for (const g of quota.groups) {
      const bParts = [];
      for (const b of g.buckets || []) {
        const pct = b.remainingPercent != null ? `${b.remainingPercent.toFixed(0)}%` : '--';
        const cd = formatCountdownShort(b.resetTimeMs);
        const win = b.window === 'weekly' ? '7d' : '5h';
        bParts.push(`${win} ${pct}${cd ? ` (${cd})` : ''}`);
      }
      if (bParts.length) {
        tooltipLines.push(`${shortGroupName(g.name)}: ${bParts.join(' · ')}`);
      }
    }
  } else if (quota?.error) {
    tooltipLines.push(`Quota: ${String(quota.error).slice(0, 80)}`);
  }

  const s = telemetry?.summary;
  if (s && s.requests > 0) {
    const speedParts = [];
    if (s.latestTps != null) speedParts.push(`${s.latestTps} t/s`);
    if (s.avgTps != null) speedParts.push(`avg ${s.avgTps}`);
    if (s.p50TtftMs != null) speedParts.push(`TTFT ${(s.p50TtftMs / 1000).toFixed(1)}s`);
    if (speedParts.length) tooltipLines.push(`Speed: ${speedParts.join(' · ')}`);

    const tailParts = [];
    if (s.cacheHitPercent != null) {
      tailParts.push(`Cache ${s.cacheHitPercent}% (${formatCompactTokens(s.cacheReadTokens)}/${formatCompactTokens(s.inputTokens)})`);
    }
    if (telemetry?.activeContext) {
      tailParts.push(`Ctx ${telemetry.activeContext.percent}%`);
    }
    if (tailParts.length) tooltipLines.push(tailParts.join(' · '));
  } else if (telemetry?.activeContext) {
    const ctx = telemetry.activeContext;
    tooltipLines.push(`Context: ${formatCompactTokens(ctx.usedTokens)}/${formatCompactTokens(ctx.maxTokens)} (${ctx.percent}%)`);
  }

  let tooltip = tooltipLines.length ? tooltipLines.join('\n') : 'Antigravity Monitor';
  if (tooltip.length > MAX_TOOLTIP_CHARS) {
    tooltip = `${tooltip.slice(0, MAX_TOOLTIP_CHARS - 1)}…`;
  }

  return {
    text: parts.join(' | '),
    tone: quota?.tone || 'neutral',
    tooltip
  };
}

export default async function activate(orca) {
  deactivate();

  let disposed = false;
  let settings = {
    language: 'auto',
    dataSource: 'all',
    statusBarFormat: 'detailed',
    quotaRefreshSeconds: 60,
    telemetryRefreshSeconds: 5
  };

  let currentRange = 'today';
  let currentSource = 'all';
  let quotaState = null;
  let telemetryState = null;
  let lastTelemetryFp = '';
  let lastStatusBarKey = '';
  let quotaInFlight = null;
  let quotaAbortController = null;
  let quotaTimer = null;
  let telemetryTimer = null;
  let agentDebounceTimer = null;

  cleanupFns.push(() => {
    disposed = true;
    try { quotaAbortController?.abort(); } catch {}
    quotaAbortController = null;
  });

  async function loadSettings({ isInitial = false } = {}) {
    try {
      const raw = await orca.settings.get();
      if (disposed) return;
      if (raw && typeof raw === 'object') {
        const prevDataSource = settings.dataSource;
        const nextDataSource = VALID_SOURCES.has(raw.dataSource) ? raw.dataSource : 'all';
        settings = {
          language: raw.language === 'zh' || raw.language === 'en' ? raw.language : 'auto',
          dataSource: nextDataSource,
          statusBarFormat: raw.statusBarFormat === 'compact' ? 'compact' : 'detailed',
          quotaRefreshSeconds: Math.max(15, Number(raw.quotaRefreshSeconds) || 60),
          telemetryRefreshSeconds: Math.max(2, Number(raw.telemetryRefreshSeconds) || 5)
        };
        if (isInitial || nextDataSource !== prevDataSource) {
          currentSource = settings.dataSource;
        }
      }
    } catch (err) {
      orca.log(`settings.get failed: ${err?.message || err}`);
    }
  }

  function buildSnapshot() {
    return {
      quota: quotaState,
      telemetry: telemetryState,
      settings,
      range: currentRange,
      sourceFilter: currentSource,
      updatedAtMs: Date.now()
    };
  }

  async function pushStatusBar({ force = false } = {}) {
    if (disposed || !orca.host.has('statusBar.update')) return;
    const bar = formatStatusBar(quotaState, telemetryState, settings, orca.locale);
    const key = `${bar.text}\n${bar.tone}\n${bar.tooltip}`;
    if (!force && key === lastStatusBarKey) return;
    lastStatusBarKey = key;
    try {
      await orca.host.call('statusBar.update', {
        id: 'quota',
        text: bar.text,
        icon: 'gauge',
        tone: bar.tone,
        tooltip: bar.tooltip,
        visible: true
      });
    } catch (err) {
      orca.log(`statusBar.update failed: ${err?.message || err}`);
    }
  }

  function broadcastState() {
    if (disposed) return;
    try {
      orca.panels.post('state.updated', buildSnapshot());
    } catch {}
  }

  function refreshTelemetry({ range, sourceFilter, broadcast = true, forceBroadcast = false } = {}) {
    if (disposed) return telemetryState;
    if (VALID_RANGES.has(range)) currentRange = range;
    if (VALID_SOURCES.has(sourceFilter)) currentSource = sourceFilter;
    try {
      telemetryState = aggregateTelemetry({
        range: currentRange,
        sourceFilter: currentSource,
        logger: msg => orca.log(msg)
      });
    } catch (err) {
      orca.log(`telemetry scan failed: ${err?.message || err}`);
    }
    const nextFp = telemetryFingerprint(telemetryState);
    const changed = nextFp !== lastTelemetryFp;
    lastTelemetryFp = nextFp;
    void pushStatusBar();
    if (broadcast && (forceBroadcast || changed)) broadcastState();
    return telemetryState;
  }

  async function refreshQuota({ broadcast = true } = {}) {
    if (disposed) return quotaState;
    if (quotaInFlight) return quotaInFlight;
    const controller = new AbortController();
    quotaAbortController = controller;
    quotaInFlight = fetchQuota({ signal: controller.signal })
      .then(async result => {
        if (disposed || controller.signal.aborted) return quotaState;
        quotaState = result;
        if (result?.groups?.length) {
          try {
            await orca.storage.set('lastQuota', result);
          } catch {}
        }
        if (disposed) return quotaState;
        await pushStatusBar();
        if (broadcast) broadcastState();
        return result;
      })
      .finally(() => {
        if (quotaAbortController === controller) quotaAbortController = null;
        quotaInFlight = null;
      });
    return quotaInFlight;
  }

  function restartTimers() {
    if (quotaTimer) clearInterval(quotaTimer);
    if (telemetryTimer) clearInterval(telemetryTimer);
    quotaTimer = null;
    telemetryTimer = null;
    if (disposed) return;

    quotaTimer = setInterval(() => {
      void refreshQuota();
    }, settings.quotaRefreshSeconds * 1000);
    quotaTimer.unref?.();

    telemetryTimer = setInterval(() => {
      refreshTelemetry();
    }, settings.telemetryRefreshSeconds * 1000);
    telemetryTimer.unref?.();
  }

  // Load persisted quota & settings immediately so UI/statusBar have instant data
  await loadSettings({ isInitial: true });
  if (disposed) return;
  try {
    const cached = await orca.storage.get('lastQuota');
    if (disposed) return;
    if (cached && typeof cached === 'object') {
      quotaState = cached;
    }
  } catch {}

  // Register panel RPC handlers
  const d1 = orca.panels.handle('state.get', async input => {
    const reqRange = VALID_RANGES.has(input?.range) ? input.range : currentRange;
    const reqSource = VALID_SOURCES.has(input?.sourceFilter) ? input.sourceFilter : currentSource;
    refreshTelemetry({ range: reqRange, sourceFilter: reqSource, broadcast: false });
    if (!quotaState || Date.now() - (quotaState.fetchedAtMs || 0) > settings.quotaRefreshSeconds * 1000) {
      void refreshQuota();
    }
    return buildSnapshot();
  });

  const d2 = orca.panels.handle('quota.refresh', async input => {
    if (VALID_RANGES.has(input?.range)) currentRange = input.range;
    if (VALID_SOURCES.has(input?.sourceFilter)) currentSource = input.sourceFilter;
    refreshTelemetry({ broadcast: false });
    await refreshQuota({ broadcast: false });
    const snap = buildSnapshot();
    broadcastState();
    return snap;
  });

  const d3 = orca.panels.handle('telemetry.refresh', async input => {
    const reqRange = VALID_RANGES.has(input?.range) ? input.range : currentRange;
    const reqSource = VALID_SOURCES.has(input?.sourceFilter) ? input.sourceFilter : currentSource;
    refreshTelemetry({ range: reqRange, sourceFilter: reqSource, broadcast: false });
    return buildSnapshot();
  });

  // Register command (also triggered when clicking status bar item)
  const d4 = orca.commands.register('agyMonitor.refresh', async () => {
    refreshTelemetry({ broadcast: false });
    const q = await refreshQuota({ broadcast: true });
    const bar = formatStatusBar(q, telemetryState, settings, orca.locale);
    return `Refreshed: ${bar.text}`;
  });

  // React to agent activity for near-instant token/cache updates
  const d5 = orca.events.on('agent.status.changed', () => {
    if (disposed) return;
    if (agentDebounceTimer) clearTimeout(agentDebounceTimer);
    agentDebounceTimer = setTimeout(() => {
      agentDebounceTimer = null;
      refreshTelemetry();
    }, 800);
    agentDebounceTimer.unref?.();
  });

  const d6 = orca.settings.onDidChange(async () => {
    await loadSettings();
    if (disposed) return;
    restartTimers();
    await pushStatusBar({ force: true });
    refreshTelemetry({ forceBroadcast: true });
  });

  cleanupFns.push(
    () => d1.dispose(),
    () => d2.dispose(),
    () => d3.dispose(),
    () => d4.dispose(),
    () => d5.dispose(),
    () => d6.dispose(),
    () => { if (quotaTimer) { clearInterval(quotaTimer); quotaTimer = null; } },
    () => { if (telemetryTimer) { clearInterval(telemetryTimer); telemetryTimer = null; } },
    () => { if (agentDebounceTimer) { clearTimeout(agentDebounceTimer); agentDebounceTimer = null; } }
  );

  // Initial scan + live quota fetch + start polling
  refreshTelemetry({ broadcast: false });
  void refreshQuota({ broadcast: true });
  restartTimers();
  orca.log('Antigravity Monitor worker activated');
}

export function deactivate() {
  for (const fn of cleanupFns) {
    try { fn(); } catch {}
  }
  cleanupFns = [];
  clearDbCache();
}

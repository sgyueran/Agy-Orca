import { fetchQuota } from './quota.mjs';
import { aggregateTelemetry } from './analytics.mjs';

let cleanupFns = [];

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

function formatStatusBar(quota, telemetry, settings) {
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
      const label = settings.language === 'en' ? 'cache' : '缓存';
      parts.push(`${Math.round(cachePct)}% ${label}`);
    }
  }

  const tooltipLines = ['Antigravity Monitor'];
  if (quota?.groups?.length) {
    for (const g of quota.groups) {
      for (const b of g.buckets || []) {
        const pct = b.remainingPercent != null ? `${b.remainingPercent.toFixed(1)}%` : '--';
        const cd = formatCountdownShort(b.resetTimeMs);
        const win = b.window === 'weekly' ? '7d' : '5h';
        tooltipLines.push(`${g.name} (${win}): ${pct}${cd ? ` · reset ${cd}` : ''}`);
      }
    }
  } else if (quota?.error) {
    tooltipLines.push(`Quota: ${quota.error}`);
  }

  const s = telemetry?.summary;
  if (s && s.requests > 0) {
    const speedParts = [];
    if (s.latestTps != null) speedParts.push(`latest ${s.latestTps} t/s`);
    if (s.avgTps != null) speedParts.push(`avg ${s.avgTps} t/s`);
    if (s.p50TtftMs != null) speedParts.push(`TTFT ${(s.p50TtftMs / 1000).toFixed(2)}s`);
    if (speedParts.length) tooltipLines.push(`Speed: ${speedParts.join(' · ')}`);
    if (s.cacheHitPercent != null) {
      tooltipLines.push(`Cache: ${s.cacheHitPercent}% hit (${formatCompactTokens(s.cacheReadTokens)} read / ${formatCompactTokens(s.inputTokens)} fresh)`);
    }
  }
  if (telemetry?.activeContext) {
    const ctx = telemetry.activeContext;
    tooltipLines.push(`Context: ${formatCompactTokens(ctx.usedTokens)} / ${formatCompactTokens(ctx.maxTokens)} (${ctx.percent}%)`);
  }

  return {
    text: parts.join(' | '),
    tone: quota?.tone || 'neutral',
    tooltip: tooltipLines.join('\n')
  };
}

export default async function activate(orca) {
  cleanupFns = [];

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
  let quotaInFlight = null;
  let quotaTimer = null;
  let telemetryTimer = null;
  let agentDebounceTimer = null;

  async function loadSettings() {
    try {
      const raw = await orca.settings.get();
      if (raw && typeof raw === 'object') {
        settings = {
          language: typeof raw.language === 'string' ? raw.language : 'auto',
          dataSource: typeof raw.dataSource === 'string' ? raw.dataSource : 'all',
          statusBarFormat: raw.statusBarFormat === 'compact' ? 'compact' : 'detailed',
          quotaRefreshSeconds: Math.max(15, Number(raw.quotaRefreshSeconds) || 60),
          telemetryRefreshSeconds: Math.max(2, Number(raw.telemetryRefreshSeconds) || 5)
        };
        currentSource = settings.dataSource;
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

  async function pushStatusBar() {
    if (!orca.host.has('statusBar.update')) return;
    const bar = formatStatusBar(quotaState, telemetryState, settings);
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
    try {
      orca.panels.post('state.updated', buildSnapshot());
    } catch {}
  }

  function refreshTelemetry({ range, sourceFilter, broadcast = true } = {}) {
    if (range) currentRange = range;
    if (sourceFilter) currentSource = sourceFilter;
    try {
      telemetryState = aggregateTelemetry({
        range: currentRange,
        sourceFilter: currentSource
      });
    } catch (err) {
      orca.log(`telemetry scan failed: ${err?.message || err}`);
    }
    void pushStatusBar();
    if (broadcast) broadcastState();
    return telemetryState;
  }

  async function refreshQuota({ broadcast = true } = {}) {
    if (quotaInFlight) return quotaInFlight;
    quotaInFlight = fetchQuota()
      .then(async result => {
        quotaState = result;
        if (result?.groups?.length) {
          try {
            await orca.storage.set('lastQuota', result);
          } catch {}
        }
        await pushStatusBar();
        if (broadcast) broadcastState();
        return result;
      })
      .finally(() => {
        quotaInFlight = null;
      });
    return quotaInFlight;
  }

  function restartTimers() {
    if (quotaTimer) clearInterval(quotaTimer);
    if (telemetryTimer) clearInterval(telemetryTimer);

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
  await loadSettings();
  try {
    const cached = await orca.storage.get('lastQuota');
    if (cached && typeof cached === 'object') {
      quotaState = cached;
    }
  } catch {}

  // Register panel RPC handlers
  const d1 = orca.panels.handle('state.get', async input => {
    const reqRange = typeof input?.range === 'string' ? input.range : currentRange;
    const reqSource = typeof input?.sourceFilter === 'string' ? input.sourceFilter : currentSource;
    refreshTelemetry({ range: reqRange, sourceFilter: reqSource, broadcast: false });
    if (!quotaState || Date.now() - (quotaState.fetchedAtMs || 0) > settings.quotaRefreshSeconds * 1000) {
      void refreshQuota();
    }
    return buildSnapshot();
  });

  const d2 = orca.panels.handle('quota.refresh', async input => {
    if (typeof input?.range === 'string') currentRange = input.range;
    if (typeof input?.sourceFilter === 'string') currentSource = input.sourceFilter;
    refreshTelemetry({ broadcast: false });
    await refreshQuota({ broadcast: false });
    const snap = buildSnapshot();
    broadcastState();
    return snap;
  });

  const d3 = orca.panels.handle('telemetry.refresh', async input => {
    const reqRange = typeof input?.range === 'string' ? input.range : currentRange;
    const reqSource = typeof input?.sourceFilter === 'string' ? input.sourceFilter : currentSource;
    refreshTelemetry({ range: reqRange, sourceFilter: reqSource, broadcast: false });
    return buildSnapshot();
  });

  // Register command (also triggered when clicking status bar item)
  const d4 = orca.commands.register('agyMonitor.refresh', async () => {
    refreshTelemetry({ broadcast: false });
    const q = await refreshQuota({ broadcast: true });
    const bar = formatStatusBar(q, telemetryState, settings);
    return `Refreshed: ${bar.text}`;
  });

  // React to agent activity for near-instant token/cache updates
  const d5 = orca.events.on('agent.status.changed', () => {
    if (agentDebounceTimer) clearTimeout(agentDebounceTimer);
    agentDebounceTimer = setTimeout(() => {
      agentDebounceTimer = null;
      refreshTelemetry();
    }, 800);
  });

  const d6 = orca.settings.onDidChange(async () => {
    await loadSettings();
    restartTimers();
    refreshTelemetry();
  });

  cleanupFns.push(
    () => d1.dispose(),
    () => d2.dispose(),
    () => d3.dispose(),
    () => d4.dispose(),
    () => d5.dispose(),
    () => d6.dispose(),
    () => { if (quotaTimer) clearInterval(quotaTimer); },
    () => { if (telemetryTimer) clearInterval(telemetryTimer); },
    () => { if (agentDebounceTimer) clearTimeout(agentDebounceTimer); }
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
}

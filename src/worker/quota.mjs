import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function resolveAgyBinary({ platform = process.platform, env = process.env, home = homedir() } = {}) {
  const candidates = [];
  if (env.AGY_BIN) candidates.push(env.AGY_BIN);
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || join(home, 'AppData', 'Local');
    candidates.push(join(localAppData, 'agy', 'bin', 'agy.exe'));
    candidates.push('agy.exe');
  } else {
    candidates.push(join(home, '.local', 'bin', 'agy'));
    candidates.push('/usr/local/bin/agy');
    candidates.push('/opt/homebrew/bin/agy');
    candidates.push('agy');
  }

  for (const candidate of candidates) {
    if (candidate.includes('/') || candidate.includes('\\')) {
      if (existsSync(candidate)) return candidate;
    } else {
      return candidate;
    }
  }
  return platform === 'win32' ? 'agy.exe' : 'agy';
}

export function groupKeyOf(name = '', bucketId = '') {
  const combined = `${name} ${bucketId}`;
  if (/argon/i.test(combined)) return 'argon';
  if (/claude|gpt|(?:^|[^a-z0-9])3p(?:$|[^a-z0-9])/i.test(combined)) return 'claude';
  if (/gemini/i.test(combined)) return 'gemini';
  return String(name || bucketId || 'other').toLowerCase().replace(/[^a-z0-9]+/g, '-');
}

function parseResetTimeMs(isoString, remainingFraction, now = Date.now()) {
  if (!isoString) return null;
  const ms = Date.parse(isoString);
  if (!Number.isFinite(ms) || ms <= 86400_000) return null; // epoch 0 = unstarted cycle
  if (remainingFraction >= 1 && ms <= now) return null;
  return ms;
}

export function parseAgyUsageJson(rawText, now = Date.now()) {
  const parsed = JSON.parse(rawText);
  const data = parsed?.command?.data;
  if (!data || !Array.isArray(data.groups)) {
    throw new Error('Unexpected `agy usage --json` response shape');
  }

  const groups = data.groups.map(group => {
    const buckets = (Array.isArray(group.buckets) ? group.buckets : []).map(b => {
      const frac = typeof b.remaining_fraction === 'number' && Number.isFinite(b.remaining_fraction)
        ? Math.max(0, Math.min(1, b.remaining_fraction))
        : null;
      const windowType = b.window === 'weekly' || /weekly/i.test(b.id || '') ? 'weekly' : '5h';
      const resetTimeMs = parseResetTimeMs(b.reset_time, frac ?? 1, now);
      return {
        id: String(b.id || ''),
        name: String(b.name || (windowType === 'weekly' ? 'Weekly Limit' : '5-Hour Limit')),
        window: windowType,
        remainingFraction: frac,
        remainingPercent: frac != null ? Number((frac * 100).toFixed(1)) : null,
        resetTimeMs,
        description: typeof b.description === 'string' ? b.description : ''
      };
    });

    return {
      key: groupKeyOf(group.name, buckets[0]?.id),
      name: String(group.name || 'Models'),
      description: String(group.description || ''),
      buckets
    };
  });

  return finalizeQuotaSnapshot({ groups, fetchedAtMs: now, source: 'agy-cli', error: null });
}

export function readPowertoolsQuotaFallback({ home = homedir(), now = Date.now() } = {}) {
  const samplePath = join(home, '.gemini', 'antigravity', 'plugin_data', 'agy-powertools', 'quota-samples.json');
  if (!existsSync(samplePath)) return null;
  try {
    const samples = JSON.parse(readFileSync(samplePath, 'utf8'));
    if (!Array.isArray(samples) || !samples.length) return null;

    const latestByBucket = new Map();
    let latestSampleAt = 0;
    for (const s of samples) {
      if (!s || typeof s.id !== 'string' || !s.active) continue;
      // Skip stale samples whose quota reset cycle has already elapsed.
      if (Number.isFinite(s.resetTimeMs) && s.resetTimeMs > 86400_000 && s.resetTimeMs <= now) continue;
      const bucketId = s.id.includes('::') ? s.id.slice(s.id.indexOf('::') + 2) : s.id;
      const lastCp = s.pendingCheckpoint || s.checkpoints?.at(-1);
      if (!lastCp || typeof lastCp.fraction !== 'number' || !Number.isFinite(lastCp.fraction)) continue;
      const sampleAt = Number.isFinite(s.lastAt) ? s.lastAt : 0;
      const prev = latestByBucket.get(bucketId);
      if (!prev || sampleAt > prev.lastAt) {
        latestByBucket.set(bucketId, {
          bucketId,
          remainingFraction: Math.max(0, Math.min(1, lastCp.fraction)),
          resetTimeMs: Number.isFinite(s.resetTimeMs) && s.resetTimeMs > now ? s.resetTimeMs : null,
          lastAt: sampleAt
        });
      }
      if (sampleAt > latestSampleAt) latestSampleAt = sampleAt;
    }

    if (!latestByBucket.size) return null;
    const grouped = new Map();
    for (const item of latestByBucket.values()) {
      const key = groupKeyOf('', item.bucketId);
      if (!grouped.has(key)) {
        const name = key === 'gemini'
          ? 'Gemini Models'
          : key === 'claude'
            ? 'Claude and GPT models'
            : key === 'argon'
              ? 'Argon Models'
              : key;
        grouped.set(key, { key, name, description: '', buckets: [] });
      }
      const windowType = /weekly/i.test(item.bucketId) ? 'weekly' : '5h';
      grouped.get(key).buckets.push({
        id: item.bucketId,
        name: windowType === 'weekly' ? 'Weekly Limit Remaining' : 'Five Hour Limit Remaining',
        window: windowType,
        remainingFraction: item.remainingFraction,
        remainingPercent: Number((item.remainingFraction * 100).toFixed(1)),
        resetTimeMs: item.resetTimeMs,
        description: ''
      });
    }

    return finalizeQuotaSnapshot({
      groups: [...grouped.values()],
      fetchedAtMs: latestSampleAt > 0 ? latestSampleAt : now,
      source: 'powertools-cache',
      error: null
    });
  } catch {
    return null;
  }
}

export function finalizeQuotaSnapshot({ groups, fetchedAtMs, source, error }) {
  let lowest5h = null;
  let lowestWeekly = null;
  let lowestAny = null;

  for (const g of groups || []) {
    for (const b of g.buckets || []) {
      if (b.remainingPercent == null) continue;
      if (lowestAny == null || b.remainingPercent < lowestAny) lowestAny = b.remainingPercent;
      if (b.window === '5h' && (lowest5h == null || b.remainingPercent < lowest5h)) lowest5h = b.remainingPercent;
      if (b.window === 'weekly' && (lowestWeekly == null || b.remainingPercent < lowestWeekly)) lowestWeekly = b.remainingPercent;
    }
  }

  let tone = 'neutral';
  if (lowestAny != null) {
    if (lowestAny <= 15) tone = 'danger';
    else if (lowestAny <= 40) tone = 'warning';
    else tone = 'success';
  }

  return {
    groups: groups || [],
    lowest5h,
    lowestWeekly,
    lowestAny,
    tone,
    fetchedAtMs,
    source,
    error
  };
}

export function fetchQuota(options = {}) {
  const bin = resolveAgyBinary(options);
  const timeoutMs = options.timeoutMs || 12_000;
  const fallbackOpts = options.home ? { home: options.home } : {};

  if (options.signal?.aborted) {
    return Promise.resolve(finalizeQuotaSnapshot({ groups: [], fetchedAtMs: Date.now(), source: 'none', error: 'Aborted' }));
  }

  return new Promise(resolve => {
    execFile(
      bin,
      ['usage', '--json'],
      { timeout: timeoutMs, signal: options.signal, windowsHide: true, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const now = Date.now();
        if (options.signal?.aborted || err?.name === 'AbortError' || err?.code === 'ABORT_ERR') {
          resolve(finalizeQuotaSnapshot({ groups: [], fetchedAtMs: now, source: 'none', error: 'Aborted' }));
          return;
        }
        if (!err && stdout) {
          try {
            resolve(parseAgyUsageJson(stdout.trim(), now));
            return;
          } catch (parseErr) {
            const fallback = readPowertoolsQuotaFallback({ ...fallbackOpts, now });
            if (fallback) {
              resolve(fallback);
              return;
            }
            resolve(finalizeQuotaSnapshot({ groups: [], fetchedAtMs: now, source: 'none', error: parseErr.message }));
            return;
          }
        }

        const fallback = readPowertoolsQuotaFallback({ ...fallbackOpts, now });
        if (fallback) {
          resolve(fallback);
          return;
        }

        const msg = (stderr || err?.message || 'Failed to run `agy usage --json`').trim();
        resolve(finalizeQuotaSnapshot({ groups: [], fetchedAtMs: now, source: 'none', error: msg }));
      }
    );
  });
}

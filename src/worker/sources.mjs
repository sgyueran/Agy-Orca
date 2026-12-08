import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function getOrcaAgySessionsRoot({ platform = process.platform, env = process.env, home = homedir() } = {}) {
  if (env.ORCA_AGY_SESSIONS_DIR) return env.ORCA_AGY_SESSIONS_DIR;
  if (platform === 'win32') {
    const appData = env.APPDATA || join(home, 'AppData', 'Roaming');
    return join(appData, 'orca', 'agy-sessions');
  }
  if (platform === 'darwin') {
    return join(home, 'Library', 'Application Support', 'orca', 'agy-sessions');
  }
  const configHome = env.XDG_CONFIG_HOME || join(home, '.config');
  return join(configHome, 'orca', 'agy-sessions');
}

export function discoverDataSources(options = {}) {
  const home = options.home || homedir();
  const env = options.env || process.env;
  const sources = [];

  // 1. Orca-managed Antigravity sessions
  const orcaRoot = getOrcaAgySessionsRoot(options);
  if (existsSync(orcaRoot)) {
    try {
      for (const entry of readdirSync(orcaRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const dir = join(orcaRoot, entry.name);
        const convDir = join(dir, 'conversations');
        if (existsSync(convDir)) {
          sources.push({
            id: `orca:${entry.name}`,
            kind: 'orca',
            label: 'Orca',
            appDataDir: dir,
            conversationsDir: convDir
          });
        }
      }
    } catch {}
  }

  // 2. Antigravity Desktop
  const desktopDir = env.ANTIGRAVITY_APP_DATA_DIR || join(home, '.gemini', 'antigravity');
  const desktopConv = join(desktopDir, 'conversations');
  if (existsSync(desktopConv)) {
    sources.push({
      id: 'desktop',
      kind: 'desktop',
      label: 'Desktop',
      appDataDir: desktopDir,
      conversationsDir: desktopConv
    });
  }

  // 3. Antigravity CLI
  const cliDir = env.ANTIGRAVITY_CLI_DATA_DIR || join(home, '.gemini', 'antigravity-cli');
  const cliConv = join(cliDir, 'conversations');
  if (existsSync(cliConv)) {
    sources.push({
      id: 'cli',
      kind: 'cli',
      label: 'CLI',
      appDataDir: cliDir,
      conversationsDir: cliConv
    });
  }

  return sources;
}

const DB_FILE_RE = /^([a-zA-Z0-9][a-zA-Z0-9_-]{0,127})\.db$/;

export function listConversationDbFiles(sources, { maxAgeMs = 30 * 86400_000, now = Date.now() } = {}) {
  const files = [];
  const cutoff = maxAgeMs > 0 ? now - maxAgeMs : 0;

  for (const src of sources) {
    let entries;
    try {
      entries = readdirSync(src.conversationsDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const match = DB_FILE_RE.exec(entry.name);
      if (!match) continue;
      const dbPath = join(src.conversationsDir, entry.name);
      let mtimeMs = 0;
      try {
        mtimeMs = statSync(dbPath).mtimeMs;
        const walPath = `${dbPath}-wal`;
        if (existsSync(walPath)) {
          const walMtime = statSync(walPath).mtimeMs;
          if (walMtime > mtimeMs) mtimeMs = walMtime;
        }
      } catch {
        continue;
      }
      if (cutoff > 0 && mtimeMs < cutoff) continue;
      files.push({
        conversationId: match[1],
        dbPath,
        mtimeMs,
        sourceKind: src.kind,
        sourceLabel: src.label,
        appDataDir: src.appDataDir
      });
    }
  }

  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return files;
}

import { copyFileSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const distDir = join(root, 'dist');
const workerSrcDir = join(root, 'src', 'worker');
const uiSrcDir = join(root, 'src', 'ui');

rmSync(distDir, { recursive: true, force: true });
mkdirSync(distDir, { recursive: true });

for (const entry of readdirSync(workerSrcDir, { withFileTypes: true })) {
  if (!entry.isFile() || !entry.name.endsWith('.mjs')) continue;
  const targetName = entry.name === 'main.mjs' ? 'worker.mjs' : entry.name;
  copyFileSync(join(workerSrcDir, entry.name), join(distDir, targetName));
}

copyFileSync(join(uiSrcDir, 'panel.html'), join(distDir, 'panel.html'));

console.log('Built dist/worker.mjs and dist/panel.html');

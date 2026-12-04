// Author: Preston Lee

/**
 * Publish doc/wiki/ to the GitHub wiki (preston/stakeout.wiki).
 *
 * Clones or updates the wiki into tmp/stakeout.wiki, copies the markdown
 * pages and images, then commits and pushes when something changed.
 *
 *   npm run publish-wiki
 */

import { execFileSync } from 'node:child_process';
import { cp, mkdir, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SOURCE = path.join(ROOT, 'doc/wiki');
const DEST = path.join(ROOT, 'tmp/stakeout.wiki');
const REMOTE = 'https://github.com/preston/stakeout.wiki.git';

function git(args) {
  execFileSync('git', args, {
    cwd: DEST,
    stdio: 'inherit',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
}

async function exists(target) {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

async function syncWiki() {
  const entries = await readdir(SOURCE, { withFileTypes: true });
  for (const entry of entries) {
    const from = path.join(SOURCE, entry.name);
    const to = path.join(DEST, entry.name);
    await rm(to, { recursive: true, force: true });
    await cp(from, to, { recursive: true });
  }
}

async function main() {
  await mkdir(path.dirname(DEST), { recursive: true });
  if (!(await exists(path.join(DEST, '.git')))) {
    if (await exists(DEST)) await rm(DEST, { recursive: true, force: true });
    execFileSync('git', ['clone', REMOTE, DEST], {
      stdio: 'inherit',
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
  } else {
    git(['pull', '--ff-only']);
  }

  const imageNames = await readdir(path.join(SOURCE, 'images')).catch(() => []);
  if (!imageNames.some((name) => name.endsWith('.png'))) {
    console.warn('doc/wiki/images has no PNGs yet. Published pages will show broken images until capture and promote.');
  }

  await syncWiki();
  git(['add', '-A']);
  const status = execFileSync('git', ['status', '--porcelain'], { cwd: DEST, encoding: 'utf8' });
  if (!status.trim()) {
    console.log('Wiki already matches doc/wiki/. Nothing to publish.');
    return;
  }

  git(['commit', '-m', 'Publish documentation from doc/wiki.']);
  git(['push']);
  console.log('Published doc/wiki/ to the GitHub wiki.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

// Author: Preston Lee

/**
 * Copy captured PNGs from private/screenshots/ into doc/wiki/images/.
 * Those copies are meant to be committed with the wiki pages.
 *
 *   npm run promote-wiki-screenshots
 */

import { cp, mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SOURCE = path.join(ROOT, 'private/screenshots');
const DEST = path.join(ROOT, 'doc/wiki/images');

async function main() {
  let names;
  try {
    names = (await readdir(SOURCE)).filter((name) => name.endsWith('.png')).sort();
  } catch (error) {
    if (error?.code === 'ENOENT') {
      console.error(`No capture folder at ${SOURCE}. Run npm run capture-screenshots first.`);
      process.exit(1);
    }
    throw error;
  }

  if (names.length === 0) {
    console.error(`No PNGs in ${SOURCE}. Run npm run capture-screenshots first.`);
    process.exit(1);
  }

  await mkdir(DEST, { recursive: true });
  for (const name of names) {
    await cp(path.join(SOURCE, name), path.join(DEST, name));
    console.log(`✓ ${name}`);
  }
  console.log(`\nCopied ${names.length} screenshot(s) to ${DEST}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

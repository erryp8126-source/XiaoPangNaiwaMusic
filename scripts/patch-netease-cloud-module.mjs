import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const cloud = require.resolve('netease-cloud-music-api-alger/module/cloud.js');
const source = readFileSync(cloud, 'utf8');
const eagerImport = "const mm = require('music-metadata')";
const lazyImport = "const { parseBuffer } = await import('music-metadata')";
const parseCall = 'const metadata = await mm.parseBuffer(';

// The upstream package loads every route at startup. Defer this ESM dependency
// until an upload actually needs it so Lambda can start with require(ESM) disabled.
if (!source.includes(lazyImport)) {
  if (!source.startsWith(eagerImport) || !source.includes(parseCall)) {
    throw new Error('Unexpected NetEase cloud module. Review its metadata loader.');
  }
  writeFileSync(
    cloud,
    source.replace(/^const mm = require\('music-metadata'\)\r?\n/, '')
      .replace(parseCall, `${lazyImport}\n    const metadata = await parseBuffer(`)
  );
}

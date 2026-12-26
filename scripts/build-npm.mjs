/* 檔案用途：建置跨 Node.js 與 Bun 的 npm/npx 發佈產物；所在層：建置腳本；主要關聯：src/bin.ts、src/index.ts、package.json。 */
import { spawnSync } from 'node:child_process';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const cliOut = resolve(rootDir, 'dist/cli.mjs');
const indexOut = resolve(rootDir, 'dist/index.mjs');

function runBunBuild(entry, outfile) {
  // 以 argv 陣列呼叫 bun build，避免經過 shell 造成路徑注入或引號差異。
  const result = spawnSync('bun', ['build', entry, '--target=node', '--format=esm', `--outfile=${outfile}`], {
    cwd: rootDir,
    encoding: 'utf8',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    process.stderr.write(result.stderr || result.stdout || `bun build failed for ${entry}\n`);
    process.exit(result.status ?? 1);
  }
}

runBunBuild('src/bin.ts', 'dist/cli.mjs');
runBunBuild('src/index.ts', 'dist/index.mjs');

let cliSource = readFileSync(cliOut, 'utf8');
// 確保首行固定為 Node shebang，避免殘留 #!/usr/bin/env bun 導致無 Bun 環境執行失敗。
if (cliSource.startsWith('#!')) {
  cliSource = cliSource.replace(/^#![^\r\n]*(?:\r?\n)?/, '#!/usr/bin/env node\n');
} else {
  cliSource = `#!/usr/bin/env node\n${cliSource}`;
}
if (cliSource.includes('__require.main')) {
  throw new Error('dist/cli.mjs contains forbidden __require.main (Node ESM incompatible)');
}
if (cliSource.includes('#!/usr/bin/env bun')) {
  throw new Error('dist/cli.mjs still contains #!/usr/bin/env bun shebang');
}
writeFileSync(cliOut, cliSource, 'utf8');
chmodSync(cliOut, 0o755);

const indexSource = readFileSync(indexOut, 'utf8');
if (indexSource.includes('__require.main')) {
  throw new Error('dist/index.mjs contains forbidden __require.main (Node ESM incompatible)');
}

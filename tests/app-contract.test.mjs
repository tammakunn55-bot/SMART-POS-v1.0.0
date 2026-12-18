import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(new URL('..', import.meta.url).pathname);
const html = readFileSync(resolve(root, 'index.html'), 'utf8');
const app = readFileSync(resolve(root, 'src/app.js'), 'utf8');
const sql = readFileSync(resolve(root, 'SMART-POS-v1.0.0-FULL-INSTALL.sql'), 'utf8').toLowerCase();
const worker = readFileSync(resolve(root, 'service-worker.js'), 'utf8');

test('Every static app element referenced by app.js exists in index.html', () => {
  const refs = [...app.matchAll(/\$\('([^']+)'\)/g)].map(match => match[1]);
  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]));
  const dynamic = new Set(['modal-close','data-form','form-error','barcode-reader','scanner-close','sync-fail-close','sync-fail-list','receipt-print']);
  const missing = [...new Set(refs)].filter(id => !ids.has(id) && !dynamic.has(id));
  assert.deepEqual(missing, []);
});

test('Every RPC called by the new app is declared and granted in the SQL contract', () => {
  const names = [...app.matchAll(/\.rpc\(['"]([a-z0-9_]+)['"]/gi)].map(match => match[1]);
  for (const name of new Set(names)) {
    assert.match(sql, new RegExp(`create or replace function public\\.${name}\\(`), `${name} declaration missing`);
    assert.match(sql, new RegExp(`grant execute on function public\\.${name}\\(`), `${name} grant missing`);
  }
});

test('PWA shell precache references files that exist', () => {
  const assetsBlock = worker.match(/const CORE_ASSETS = \[([\s\S]*?)\];/);
  assert.ok(assetsBlock);
  const assets = [...assetsBlock[1].matchAll(/'([^']+)'/g)].map(match => match[1]);
  for (const asset of assets) {
    const relative = asset === './' ? 'index.html' : asset.replace(/^\.\//, '');
    assert.ok(existsSync(resolve(root, relative)), `precache asset missing: ${asset}`);
  }
});

test('Clean rewrite does not load the previous monolithic HTML or legacy runtime layers', () => {
  assert.doesNotMatch(html, /index\(7\)\.html|Compatibility Bridge|Enterprise Management Repair Layer|Grouping and Table Patch|window\.showView|cycleSaleCategory/);
  assert.match(html, /src\/app\.js/);
});

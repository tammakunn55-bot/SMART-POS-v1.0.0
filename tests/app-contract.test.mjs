import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const read = f => readFileSync(new URL(f, root), 'utf8');
const html = read('index.html'), app = read('src/app.js'), worker = read('service-worker.js');
const sources = readdirSync(new URL('src/', root), { recursive: true }).filter(f => f.endsWith('.js'));
const sql = ['supabase_setup_sql.txt', ...readdirSync(root).filter(f => f.startsWith('PATCH'))].map(read).join('\n').toLowerCase();

test('element ids used by app.js exist in index.html or are created by code', () => {
  const all = html + sources.map(f => read('src/' + f)).join('\n');
  const ids = new Set([...all.matchAll(/\bid=["']([^"'$]+)["']|\.id = ["']([^"']+)["']/g)].map(m => m[1] || m[2]));
  assert.deepEqual([...app.matchAll(/\$\('([^']+)'\)/g)].map(m => m[1]).filter(id => !ids.has(id)), []);
});

test('every RPC called by the app is declared in the SQL files', () => {
  for (const f of sources) for (const [, name] of read('src/' + f).matchAll(/\.rpc\(\s*['"](\w+)['"]/g))
    assert.match(sql, new RegExp(`function\\s+(public\\.)?${name}\\s*\\(`), `${name} missing`);
});

test('service worker shell matches the files on disk', () => {
  const block = worker.match(/const SHELL = \[([\s\S]*?)\];/)[1];
  const shell = [...block.matchAll(/'\.\/([^']*)'/g)].map(m => m[1]).filter(Boolean);
  for (const f of shell) assert.ok(existsSync(new URL(f, root)), `precache asset missing: ${f}`);
  for (const f of sources) assert.ok(shell.includes('src/' + f.replaceAll('\\', '/')), `not cached: ${f}`);
});

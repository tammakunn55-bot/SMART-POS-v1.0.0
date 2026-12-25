import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SCHEMA_VERSION } from '../src/core/config.js';

const sql = readFileSync(new URL('../supabase_setup_sql.txt', import.meta.url), 'utf8').toLowerCase();

test('schema version matches the app', () => {
  assert.match(sql, new RegExp(`pos_schema_version\\(\\)[\\s\\S]*?return ${SCHEMA_VERSION};`));
});

test('setup has no shift or daily-register objects', () => {
  assert.doesNotMatch(sql, /create table[^(]*shifts|ensure_daily_register|close_shift/);
});

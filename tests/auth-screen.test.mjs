import test from 'node:test';
import assert from 'node:assert/strict';
import { bindAuthControls, loadSavedAuthConfig } from '../src/features/auth-screen.js';

function makeDom() {
  const nodes = Object.fromEntries(['save-config','sign-in','cfg-url','cfg-key','auth-email','auth-password'].map(id => [id, { value:'', disabled:false, onclick:null }]));
  return id => nodes[id];
}

test('auth controls are bound before local data loading and show save/login errors', async () => {
  const $ = makeDom();
  const messages = [];
  const calls = [];
  bindAuthControls({
    $, saveSupabaseConfig: async (url,key) => { calls.push(['save',url,key]); },
    signIn: async (email,password) => { calls.push(['login',email,password]); throw new Error('login failed'); },
    loadLocalState: async () => calls.push(['load']),
    startApp: async () => calls.push(['start']),
    showMessage: (message,isError) => messages.push([message,isError])
  });
  $('cfg-url').value='https://example.supabase.co'; $('cfg-key').value='public-key';
  await $('save-config').onclick();
  assert.equal(messages.at(-1)[0], 'บันทึกการตั้งค่าในเครื่องแล้ว กรุณากดเข้าสู่ระบบ');
  $('auth-email').value='owner@example.com'; $('auth-password').value='123456';
  await $('sign-in').onclick();
  assert.deepEqual(messages.at(-1), ['login failed', true]);
  assert.equal($('sign-in').disabled, false);
});

test('saved config loading reports IndexedDB failure without unbinding auth buttons', async () => {
  const $ = makeDom();
  const errors = [];
  const result = await loadSavedAuthConfig({
    $, getSupabaseConfig: async () => ({url:'https://example.supabase.co',key:'public-key'}),
    loadLocalState: async () => { throw new Error('IndexedDB unavailable'); },
    showMessage: (message,isError) => errors.push([message,isError])
  });
  assert.equal(result, false);
  assert.equal(errors[0][1], true);
});

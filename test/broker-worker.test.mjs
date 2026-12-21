import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { executeBroker, attachBrokerChannel, M365_CLIENT_ID } from '../broker-worker.mjs';

const request = operation => ({
  operation, clientId: '0ec893e0-5785-4de6-99da-4ed124e5296c',
  authority: 'https://login.microsoftonline.com/organizations',
  scopes: ['42c8f7bd-c7a8-4ba9-bc1c-91edfb716247/.default'],
  correlationId: 'test-correlation', accountId: 'test-native',
});
const account = { homeAccountId: 'test-home', nativeAccountId: 'test-native', username: 'PRIVATE_ACCOUNT' };
const credential = { accessToken: 'test-access-token', account, expiresOn: new Date('2030-01-01') };

function plugin(overrides = {}) {
  return () => ({ NativeBrokerPlugin: class {
    isBrokerAvailable = true;
    getAllAccounts = async () => [account];
    acquireTokenSilent = async () => credential;
    acquireTokenInteractive = async () => credential;
    constructor() { Object.assign(this, overrides); }
  } });
}

test('repository-owned broker selects the Copilot public client and rejects the former CLI client', async () => {
  assert.equal(M365_CLIENT_ID, '0ec893e0-5785-4de6-99da-4ed124e5296c');
  for (const invalid of [null, {}, { ...request('silent'), accountId: '' },
    { ...request('silent'), clientId: 'aebc6443-996d-45c2-90f0-388ff96faa56' },
    { ...request('silent'), clientId: 'different-client' },
    { ...request('interactive'), authority: 'https://untrusted.example' },
    { ...request('accounts'), scopes: ['different-resource'] },
    { ...request('accounts'), correlationId: null }]) {
    assert.deepEqual(await executeBroker(invalid, () => { throw Error('Must not load'); }),
      { kind: 'error', code: 'failed' });
  }
});

test('accounts and credentials contain only binding identifiers and bounded credential fields', async () => {
  const accounts = await executeBroker(request('accounts'), plugin());
  assert.deepEqual(accounts, { kind: 'accounts', accounts: [{
    homeAccountId: 'test-home', nativeAccountId: 'test-native',
  }] });
  for (const operation of ['interactive', 'silent']) {
    const result = await executeBroker(request(operation), plugin());
    assert.equal(result.kind, 'credential');
    assert.equal(result.credential.accessToken, credential.accessToken);
    assert.equal(result.credential.expiresAt, credential.expiresOn.getTime());
    assert(!JSON.stringify(result).includes('PRIVATE_ACCOUNT'));
  }
});

test('silent renewal pins the account while interactive uses the native default prompt and window', async () => {
  await executeBroker(request('silent'), plugin({
    acquireTokenSilent: async value => {
      assert.equal(value.accountId, 'test-native');
      assert.equal(value.forceRefresh, false);
      assert.equal(value.prompt, undefined);
      return credential;
    },
  }));
  await executeBroker({ ...request('interactive'), accountId: undefined, forceRefresh: true }, plugin({
    acquireTokenInteractive: async (value, window) => {
      assert.equal(value.accountId, undefined);
      assert.equal(value.forceRefresh, true);
      assert.equal(value.prompt, undefined);
      assert(Buffer.isBuffer(window));
      return credential;
    },
  }));
});

test('null credentials, missing expiry and missing account remain invalid for parent admission', async () => {
  assert.deepEqual(await executeBroker(request('silent'), plugin({
    acquireTokenSilent: async () => null,
  })), { kind: 'credential', credential: null });
  const result = await executeBroker(request('interactive'), plugin({
    acquireTokenInteractive: async () => ({ accessToken: 'test-token', account: null, expiresOn: null }),
  }));
  assert.deepEqual(result.credential, { accessToken: 'test-token', account: null, expiresAt: null });
});

test('load, availability, cancellation, interaction-required and unknown errors stay classified', async () => {
  assert.deepEqual(await executeBroker(request('accounts'), () => { throw Error('PRIVATE_LOAD'); }),
    { kind: 'error', code: 'load-failed' });
  assert.deepEqual(await executeBroker(request('accounts'), plugin({ isBrokerAvailable: false })),
    { kind: 'error', code: 'unavailable' });
  for (const [errorCode, code] of [
    ['user_cancelled', 'cancelled'], ['user_canceled', 'cancelled'],
    ['user_cancel', 'cancelled'], ['user_canceled_error', 'cancelled'],
    ['interaction_required', 'auth-required'], ['PRIVATE_ERROR_CODE', 'failed'], [undefined, 'failed'],
  ]) {
    const reply = await executeBroker(request('silent'), plugin({
      acquireTokenSilent: async () => { throw { errorCode }; },
    }));
    assert.deepEqual(reply, { kind: 'error', code });
  }
});

test('private IPC settles after send and fails closed on disconnect or send error', async () => {
  for (const sendError of [undefined, new Error('test-send-failure')]) {
    const channel = new EventEmitter();
    let reply;
    const exit = new Promise(resolve => { channel.exit = resolve; });
    channel.send = (value, callback) => { reply = value; callback(sendError); };
    attachBrokerChannel(channel, '/nonexistent-test-module');
    channel.emit('message', request('accounts'));
    assert.equal(await exit, sendError ? 1 : 0);
    assert.deepEqual(reply, { kind: 'error', code: 'load-failed' });
  }
  const channel = new EventEmitter();
  let status;
  channel.exit = value => { status = value; };
  attachBrokerChannel(channel, '/unused');
  channel.emit('disconnect');
  assert.equal(status, 1);
});

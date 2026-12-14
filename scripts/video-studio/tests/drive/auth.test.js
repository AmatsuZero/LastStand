import test from 'node:test';
import assert from 'node:assert/strict';
import { authorize, loadClient, SCOPE } from '../../src/drive/auth.js';
import { google } from 'googleapis';

test('installed app requests only drive.file and binds code to state, redirect and PKCE', async () => {
  const client = new google.auth.OAuth2('test', 'fake');
  let saved;
  let redirect;
  client.getToken = async options => {
    assert.equal(options.redirect_uri, redirect);
    assert.ok(options.codeVerifier.length >= 43);
    assert.equal(options.code, 'sample');
    return { tokens: { refresh_token: 'fake-token', scope: SCOPE } };
  };
  const browser = async address => {
    const params = new URL(address).searchParams;
    assert.equal(params.get('scope'), 'https://www.googleapis.com/auth/drive.file');
    assert.equal(params.get('code_challenge_method'), 'S256');
    assert.equal(params.get('access_type'), 'offline');
    redirect = params.get('redirect_uri');
    assert.match(redirect, /^http:\/\/127\.0\.0\.1:\d+\//);
    await fetch(redirect + '?code=sample&state=' + params.get('state'));
  };
  assert.equal(await authorize(client, { browser, save: token => { saved = token; } }), undefined);
  assert.equal(saved, 'fake-token');
});

test('denial, forged callback, excess scope and token errors never save credentials or disclose secrets', async () => {
  for (const scenario of ['denied', 'state', 'wide', 'error']) {
    const client = new google.auth.OAuth2('test', 'fake');
    let saved = false;
    let exchanges = 0;
    client.getToken = async () => {
      exchanges++;
      if (scenario === 'error') throw new Error('sensitive-code');
      return { tokens: { refresh_token: 'sensitive-token', scope: SCOPE + ' broader' } };
    };
    const browser = async address => {
      const params = new URL(address).searchParams;
      const state = scenario === 'state' ? 'wrong' : params.get('state');
      const result = scenario === 'denied' ? 'error=access_denied' : 'code=sensitive-code';
      await fetch(params.get('redirect_uri') + '?' + result + '&state=' + state);
    };
    await assert.rejects(authorize(client, { browser, save: () => { saved = true; } }),
      error => /authorization/i.test(error.message) && !/sensitive/.test(error.message));
    assert.equal(exchanges, ['denied', 'state'].includes(scenario) ? 0 : 1);
    assert.equal(saved, false);
  }
});

test('client configuration must live outside the repository', () => {
  assert.throws(() => loadClient(process.cwd(), 'package.json'), /outside/);
});

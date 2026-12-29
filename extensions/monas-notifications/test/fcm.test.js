import assert from 'node:assert/strict';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { FcmClient, readServiceAccount, signedJwt } from '../fcm.js';

// Clé jetable, générée à chaque exécution.
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const KEY = {
  project_id: 'projet-test',
  client_email: 'test@example.com',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
};

const reply = (status, body) => ({ ok: status < 400, status, json: async () => body });

/** Faux réseau : [onSend] répond aux envois, les appels sont enregistrés. */
function clientWith(onSend, { dryRun = false } = {}) {
  const calls = { token: 0, sent: [] };
  const clock = { now: 1_000_000 };
  const client = new FcmClient({
    loadKey: async () => KEY,
    dryRun,
    now: () => clock.now,
    fetch: async (url, options) => {
      if (url.includes('oauth2')) {
        calls.token += 1;
        return reply(200, { access_token: `jeton-${calls.token}`, expires_in: 3600 });
      }
      const body = JSON.parse(options.body);
      calls.sent.push({ url, body, authorization: options.headers.Authorization });
      return onSend(body.message);
    },
  });
  return { client, calls, clock };
}

test('le JWT est signé par la clé et limité à l’envoi de messages', () => {
  const [header, claims, signature] = signedJwt(KEY, 1000).split('.');
  const valid = createVerify('RSA-SHA256')
    .update(`${header}.${claims}`)
    .verify(publicKey, signature, 'base64url');
  assert.equal(valid, true);
  const decoded = JSON.parse(Buffer.from(claims, 'base64url'));
  assert.equal(decoded.scope, 'https://www.googleapis.com/auth/firebase.messaging');
  assert.equal(decoded.exp, 4600);
});

test('un seul jeton Google pour un lot, renouvelé avant expiration', async () => {
  const { client, calls, clock } = clientWith(() => reply(200, {}));
  await client.sendAll(Array.from({ length: 45 }, (_, i) => ({ token: `t${i}` })));
  assert.equal(calls.token, 1);
  assert.equal(calls.sent.length, 45);
  assert.match(calls.sent[0].url, /projects\/projet-test\/messages:send$/);
  clock.now += 3_400_000;
  await client.sendAll([{ token: 'x' }]);
  assert.equal(calls.token, 2);
});

test('distingue envoyé, appareil disparu et échec', async () => {
  const { client } = clientWith((message) => {
    if (message.token === 'ok') return reply(200, {});
    if (message.token === 'mort') {
      return reply(404, { error: { details: [{ errorCode: 'UNREGISTERED' }] } });
    }
    if (message.token === 'coupure') throw new TypeError('fetch failed');
    return reply(500, { error: { status: 'INTERNAL' } });
  });
  const results = await client.sendAll(['ok', 'mort', 'coupure', 'ko'].map((token) => ({ token })));
  assert.deepEqual(results.map((r) => r.status), ['sent', 'unregistered', 'failed', 'failed']);
  assert.equal(results[3].reason, '500 INTERNAL');
});

test('mode essai : Firebase valide sans livrer', async () => {
  const { client, calls } = clientWith(() => reply(200, {}), { dryRun: true });
  await client.sendAll([{ token: 'a' }]);
  assert.equal(calls.sent[0].body.validate_only, true);
});

test('les erreurs de clé ne citent jamais le contenu du fichier', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'cle-'));
  try {
    const path = join(folder, 'cle.json');
    await writeFile(path, 'SECRET-A-NE-PAS-AFFICHER');
    await assert.rejects(readServiceAccount(path), (error) => {
      assert.doesNotMatch(error.message, /SECRET/);
      return true;
    });
    await assert.rejects(readServiceAccount(join(folder, 'absent.json')), /illisible \(ENOENT\)/);
    await assert.rejects(readServiceAccount(undefined), /FIREBASE_KEY_PATH/);
  } finally {
    await rm(folder, { recursive: true });
  }
});

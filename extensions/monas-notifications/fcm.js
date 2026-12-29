// Client Firebase Cloud Messaging (API HTTP v1), sans dépendance à installer.
//
// La clé du compte de service est lue dans un fichier monté en lecture seule.
// Ni la clé, ni le jeton Google, ni les tokens des appareils ne doivent
// apparaître dans les logs ou dans un message d'erreur.

import { createSign } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const TOKEN_URI = 'https://oauth2.googleapis.com/token';
const TIMEOUT_MS = 10_000;

export async function readServiceAccount(path) {
  if (!path) throw new Error('FIREBASE_KEY_PATH non défini');
  let content;
  try {
    content = await readFile(path, 'utf8');
  } catch (error) {
    throw new Error(`clé Firebase illisible (${error.code})`);
  }
  let key;
  try {
    key = JSON.parse(content);
  } catch {
    // Le message d'origine cite un extrait du fichier : ne pas le relayer.
    throw new Error('clé Firebase : JSON invalide');
  }
  if (!key.private_key || !key.client_email || !key.project_id) {
    throw new Error('clé Firebase incomplète');
  }
  return key;
}

const base64url = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

export function signedJwt(key, nowSeconds) {
  const unsigned = [
    base64url({ alg: 'RS256', typ: 'JWT' }),
    base64url({
      iss: key.client_email,
      scope: SCOPE,
      aud: TOKEN_URI,
      iat: nowSeconds,
      exp: nowSeconds + 3600,
    }),
  ].join('.');
  let signature;
  try {
    signature = createSign('RSA-SHA256').update(unsigned).sign(key.private_key, 'base64url');
  } catch {
    throw new Error('clé Firebase : signature impossible');
  }
  return `${unsigned}.${signature}`;
}

export class FcmClient {
  constructor({ loadKey, dryRun = false, fetch = globalThis.fetch, now = () => Date.now() }) {
    this.loadKey = loadKey;
    this.dryRun = dryRun;
    this.fetch = fetch;
    this.now = now;
    this.session = null;
    this.pending = null;
  }

  /** Projet et jeton Google, gardés en mémoire jusqu'à 5 min avant l'expiration. */
  async authorize() {
    if (this.session && this.now() < this.session.expiresAt - 300_000) return this.session;
    this.pending ??= this.requestSession().finally(() => {
      this.pending = null;
    });
    return this.pending;
  }

  async requestSession() {
    const key = await this.loadKey();
    const response = await this.fetch(TOKEN_URI, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: signedJwt(key, Math.floor(this.now() / 1000)),
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || !body.access_token) {
      throw new Error(`Google refuse la clé Firebase (${response.status} ${body.error ?? ''})`);
    }
    this.session = {
      projectId: key.project_id,
      token: body.access_token,
      expiresAt: this.now() + (body.expires_in ?? 3600) * 1000,
    };
    return this.session;
  }

  /** Résultat : { status: 'sent' | 'unregistered' | 'failed', reason? }. */
  async send(message) {
    const { projectId, token } = await this.authorize();
    try {
      const response = await this.fetch(
        `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ message, ...(this.dryRun ? { validate_only: true } : {}) }),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        },
      );
      if (response.ok) return { status: 'sent' };
      if (response.status === 401) this.session = null;
      const { error } = await response.json().catch(() => ({}));
      const code = error?.details?.find((detail) => detail.errorCode)?.errorCode;
      if (code === 'UNREGISTERED') return { status: 'unregistered' };
      return { status: 'failed', reason: `${response.status} ${code ?? error?.status ?? ''}`.trim() };
    } catch (error) {
      return { status: 'failed', reason: error?.name ?? 'erreur réseau' };
    }
  }

  /** Envoie [messages] par lots de [concurrency], résultats dans le même ordre. */
  async sendAll(messages, concurrency = 20) {
    if (messages.length === 0) return [];
    // Clé absente ou refusée : une seule erreur, et non une par message.
    await this.authorize();
    const results = [];
    for (let i = 0; i < messages.length; i += concurrency) {
      const batch = messages.slice(i, i + concurrency);
      results.push(...(await Promise.all(batch.map((message) => this.send(message)))));
    }
    return results;
  }
}

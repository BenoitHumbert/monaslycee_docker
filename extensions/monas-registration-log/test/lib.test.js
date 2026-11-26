import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  RecentRows,
  SnapshotStore,
  buildActivityRow,
  buildRow,
  createActionFor,
  cut,
  deleteActionFor,
  normalizeRole,
  parseClient,
  isAutomaticOperation,
  updateActionsFor,
} from '../lib.js';

const PUBLIC_URL = 'https://monascollegeapp.bhdev.org';

test('app mobile à jour : modèle, OS, version et identifiant', () => {
  const client = parseClient({
    userAgent: 'MonAS-Lycee/3.6.0 (iPhone 13; iOS 18.1; id=3F2A9C1E-1111-2222-3333-444455556666)',
    publicUrl: PUBLIC_URL,
  });
  assert.equal(client.source, 'mobile_app');
  assert.equal(client.device, 'iPhone 13, iOS 18.1');
  assert.equal(client.app_version, '3.6.0');
  assert.equal(client.device_id, '3F2A9C1E-1111-2222-3333-444455556666');
});

test('app mobile Android sans identifiant', () => {
  const client = parseClient({ userAgent: 'MonAS-Lycee/3.6.0+52 (Samsung SM-A515F; Android 13)' });
  assert.equal(client.source, 'mobile_app');
  assert.equal(client.device, 'Samsung SM-A515F, Android 13');
  assert.equal(client.app_version, '3.6.0+52');
  assert.equal(client.device_id, null);
});

test('ancienne app mobile : modèle inconnu', () => {
  const client = parseClient({ userAgent: 'Dart/3.13 (dart:io)' });
  assert.equal(client.source, 'mobile_app');
  assert.match(client.device, /ancienne version/);
  assert.equal(client.app_version, null);
});

test('backoffice dans Chrome sur macOS', () => {
  const client = parseClient({
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    origin: 'https://monascollege.bhdev.org',
    publicUrl: PUBLIC_URL,
  });
  assert.equal(client.source, 'backoffice');
  assert.equal(client.device, 'Chrome 131, macOS');
});

test('backoffice dans Edge sur Windows, Firefox, Safari iPad, ChromeOS', () => {
  const edge = parseClient({
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.2849.80',
  });
  assert.equal(edge.device, 'Edge 130, Windows');
  const firefox = parseClient({
    userAgent: 'Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0',
  });
  assert.equal(firefox.device, 'Firefox 132, Linux');
  const ipad = parseClient({
    userAgent:
      'Mozilla/5.0 (iPad; CPU OS 17_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.1 Mobile/15E148 Safari/604.1',
  });
  assert.equal(ipad.device, 'Safari 17, iPadOS 17.1');
  const chromebook = parseClient({
    userAgent:
      'Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36',
  });
  assert.equal(chromebook.device, 'Chrome 129, ChromeOS');
});

test("administration Directus : même origine que l'API", () => {
  const client = parseClient({
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/131.0.0.0 Safari/537.36',
    origin: 'https://monascollegeapp.bhdev.org',
    publicUrl: PUBLIC_URL,
  });
  assert.equal(client.source, 'directus_admin');
});

test('sans accountability : système', () => {
  const client = parseClient({ hasAccountability: false });
  assert.equal(client.source, 'system');
});

test('User-Agent inconnu : conservé tel quel', () => {
  const client = parseClient({ userAgent: 'curl/8.4.0' });
  assert.equal(client.source, 'other');
  assert.equal(client.device, 'curl/8.4.0');
  assert.equal(client.user_agent, 'curl/8.4.0');
});

test('rôles : identifiant, puis nom, puis admin', () => {
  assert.equal(normalizeRole({ roleId: 'b1b8e24b-9cb5-47d9-9a95-2cf0908a064c' }), 'student');
  assert.equal(normalizeRole({ roleId: '4ab25a1a-1dc0-4648-b376-b69e93477c7e' }), 'super_teacher');
  assert.equal(normalizeRole({ roleId: 'inconnu', roleName: 'Teacher' }), 'teacher');
  assert.equal(normalizeRole({ roleName: 'Administrator' }), 'admin');
  assert.equal(normalizeRole({ roleName: 'Autre', isAdmin: true }), 'admin');
  assert.equal(normalizeRole({ roleName: 'Autre' }), 'Autre');
  assert.equal(normalizeRole({}), 'unknown');
});

test('création : inscription journalisée, invitation envoyée ignorée', () => {
  assert.equal(createActionFor({ is_with_invitation: true }), null);
  assert.equal(createActionFor({ is_with_invitation: false }), 'registration');
  assert.equal(createActionFor({ is_with_invitation: null }), 'registration');
});

test('suppression : invitation non acceptée annulée, sinon désinscription', () => {
  assert.equal(deleteActionFor({ is_with_invitation: true, invitation_status: null }), 'invitation_cancelled');
  assert.equal(deleteActionFor({ is_with_invitation: true, invitation_status: 'declined' }), 'invitation_cancelled');
  assert.equal(deleteActionFor({ is_with_invitation: true, invitation_status: 'accepted' }), 'unregistration');
  assert.equal(deleteActionFor({ is_with_invitation: false }), 'unregistration');
});

test('modification : seuls les changements de réponse sont journalisés', () => {
  assert.deepEqual(
    updateActionsFor({ invitation_status: null }, { invitation_status: 'accepted' }),
    ['invitation_accepted'],
  );
  assert.deepEqual(
    updateActionsFor({ invitation_status: 'accepted' }, { invitation_status: 'declined' }),
    ['invitation_declined'],
  );
  assert.deepEqual(
    updateActionsFor({ invitation_status: 'accepted' }, { invitation_status: 'accepted' }),
    [],
  );
  // Le lycée n'a pas de champ is_absent : un changement d'absence ne produit rien.
  assert.deepEqual(
    updateActionsFor({ invitation_status: null, is_absent: false }, { invitation_status: null, is_absent: true }),
    [],
  );
  assert.deepEqual(updateActionsFor(undefined, { invitation_status: 'accepted' }), []);
});

test('ligne de journal : copie des noms et de la date', () => {
  const row = buildRow(
    {
      registration_id: 42,
      student_id: 'stu',
      student_last_name: ' Martin ',
      student_first_name: 'Léa',
      student_year_of_birth: 2013,
      student_gender: 'fille',
      student_classe: '5e B',
      activity_id: 'act',
      activity_title: 'Escalade',
      activity_date: '2026-11-18',
      activity_category: 'lf',
      school_id: 'sch',
      school_name: 'Lycée Jean Moulin',
    },
    {
      action: 'registration',
      actor: { actor_id: 'stu', actor_last_name: 'Martin', actor_first_name: 'Léa', actor_role: 'student' },
      client: { source: 'mobile_app', device: 'iPhone 13, iOS 18.1', app_version: '3.6.0', device_id: 'X', user_agent: 'ua' },
    },
  );
  assert.equal(row.school, 'sch');
  assert.equal(row.student_last_name, 'Martin');
  assert.equal(row.activity_date, '2026-11-18');
  assert.equal(row.cause, null);
  assert.equal(row.actor_role, 'student');
  assert.equal(row.device_id, 'X');
});

test('ligne de journal : date JS et valeurs absentes', () => {
  const row = buildRow({ activity_date: new Date(2026, 10, 18) }, { action: 'account_deleted' });
  assert.equal(row.activity_date, '2026-11-18');
  assert.equal(row.actor_role, 'system');
  assert.equal(row.source, 'other');
  assert.equal(row.student_id, null);
});

test('cut : coupe et vide', () => {
  assert.equal(cut('  '), null);
  assert.equal(cut(null), null);
  assert.equal(cut('abcdef', 3), 'abc');
});

test('mémoire courte : take retire, les entrées expirent', () => {
  let now = 0;
  const store = new SnapshotStore(1000, () => now);
  store.set('a', 1);
  assert.equal(store.take('a'), 1);
  assert.equal(store.take('a'), undefined);
  store.set('b', 2);
  now = 2000;
  assert.equal(store.take('b'), undefined);
  store.set('c', 3);
  now = 4000;
  store.set('d', 4);
  assert.equal(store.size, 1);
});

test('ligne d\'activité : sans élève, avec le nombre d\'inscrits', () => {
  const row = buildActivityRow(
    {
      activity_id: 'act-1',
      activity_title: '  Escalade ',
      activity_date: '2026-11-18',
      activity_category: 'lf',
      school_id: 'school-1',
      school_name: 'Les septs couronnes',
    },
    {
      action: 'activity_deleted',
      cause: 'sport_day_deleted',
      registrationCount: '12',
      actor: { actor_id: 't-1', actor_first_name: 'Paul', actor_last_name: 'Dupont', actor_role: 'teacher' },
      client: { source: 'backoffice', device: 'Chrome 131, macOS' },
    },
  );
  assert.equal(row.action, 'activity_deleted');
  assert.equal(row.cause, 'sport_day_deleted');
  assert.equal(row.registration_count, 12);
  assert.equal(row.activity_title, 'Escalade');
  assert.equal(row.activity_date, '2026-11-18');
  assert.equal(row.school, 'school-1');
  assert.equal(row.student_id, null);
  assert.equal(row.student_last_name, null);
  assert.equal(row.registration_id, null);
  assert.equal(row.actor_role, 'teacher');
  assert.equal(row.source, 'backoffice');

  const created = buildActivityRow({ activity_id: 'act-2' }, { action: 'activity_created', actor: null, client: null });
  assert.equal(created.registration_count, null);
  assert.equal(created.cause, null);
  assert.equal(created.actor_role, 'system');
});

test('suppression automatique : sans utilisateur connecté', () => {
  assert.equal(isAutomaticOperation(undefined), true);
  assert.equal(isAutomaticOperation(null), true);
  assert.equal(isAutomaticOperation({ admin: true, user: null }), true, 'Flow planifié');
  assert.equal(isAutomaticOperation({ user: 'stu-1', role: 'r' }), false, 'élève');
  assert.equal(isAutomaticOperation({ user: 't-1', role: 'r' }), false, 'enseignant');
});

test('désinscriptions récentes : retirées par activité et par auteur, puis expirées', () => {
  let now = 0;
  const recent = new RecentRows(30_000, () => now);
  recent.add('act-1', { logId: 1, actorId: 't-1', action: 'unregistration' });
  recent.add('act-1', { logId: 2, actorId: 'stu-9', action: 'unregistration' });
  recent.add('act-2', { logId: 3, actorId: 't-1', action: 'invitation_cancelled' });

  const taken = recent.take('act-1', (item) => item.actorId === 't-1');
  assert.deepEqual(taken.map((item) => item.logId), [1]);
  assert.equal(recent.size, 2, "la désinscription de l'élève reste");
  assert.deepEqual(recent.take('act-1', (item) => item.actorId === 't-1'), []);

  now = 30_001;
  assert.deepEqual(recent.take('act-2'), [], 'expirée');
  assert.deepEqual(recent.take('inconnue'), []);
  recent.sweep();
  assert.equal(recent.size, 0);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  Batcher,
  activityMessage,
  allowedTargets,
  broadcastMessage,
  canInvite,
  canNotify,
  conditionsFor,
  invitationMessage,
  isSameSchool,
  roleOf,
  topicForGroup,
  uniqueByToken,
} from '../lib.js';

const SCHOOL = '102f8ffb-3e6e-479d-8558-572a5823acd2';

test('droits : enseignants pour rédiger et pour inviter', () => {
  const actor = (role) => ({ role, school: SCHOOL });
  assert.equal(canNotify(actor('teacher')), true);
  assert.equal(canNotify(actor('super_teacher')), true);
  assert.equal(canNotify(actor('student')), false);
  assert.equal(canNotify(null), false);
  assert.equal(canInvite(actor('teacher')), true);
  assert.equal(canInvite(actor('super_teacher')), true);
  assert.equal(canInvite(actor('student')), false);
  assert.equal(canInvite(actor(roleOf('rôle-inconnu'))), false);
  assert.equal(roleOf('df250ef1-9df8-48d4-9567-aafab1977f7b'), 'teacher');
});

test('lycée : un compte sans établissement ne correspond à rien', () => {
  assert.equal(isSameSchool({ school: SCHOOL }, SCHOOL), true);
  assert.equal(isSameSchool({ school: SCHOOL }, 'autre'), false);
  assert.equal(isSameSchool({ school: null }, null), false);
});

test('topicForGroup : ni accent ni espace', () => {
  assert.equal(topicForGroup('Sport partagé'), 'sport_partage');
  assert.equal(topicForGroup("  Section d'Été "), 'section_d_ete');
  assert.equal(topicForGroup('cœur'), 'coeur');
  assert.equal(topicForGroup('6A'), '6a');
});

test('cibles : ne garde que les catégories et groupes du lycée', () => {
  const requested = `'${SCHOOL}' in topics && ('lf' in topics || 'sport_partage' in topics || 'autre-lycee' in topics || 'bf' in topics)`;
  assert.deepEqual(allowedTargets(requested, ['Sport partagé']), ['lf', 'sport_partage']);
  // Nom brut, tel que l'app l'écrit aujourd'hui.
  assert.deepEqual(allowedTargets("'sport partagé' in topics", ['Sport partagé']), ['sport_partage']);
  assert.deepEqual(allowedTargets("'volleyball' in topics", ['Volleyball']), ['volleyball']);
  assert.deepEqual(allowedTargets("'x' in topics || !('lf' in topicz)", []), []);
  assert.deepEqual(allowedTargets(null, ['Danse']), []);
});

test('conditions : 4 cibles au plus en plus du lycée', () => {
  assert.deepEqual(conditionsFor(SCHOOL, ['lf', 'lg']), [
    `'${SCHOOL}' in topics && ('lf' in topics || 'lg' in topics)`,
  ]);
  assert.equal(conditionsFor(SCHOOL, ['a', 'b', 'c', 'd', 'e']).length, 2);
  assert.deepEqual(conditionsFor(SCHOOL, []), []);
});

test('message par topic : image et sous-titre facultatifs', () => {
  const message = broadcastMessage({ title: 'Cross', subtitle: null, image_url: '' }, 'cond');
  assert.deepEqual(message.notification, { title: 'Cross' });
  assert.equal('android' in message, false);
  const withImage = broadcastMessage({ title: 'Cross', image_url: 'https://x.test/a.png' }, 'c');
  assert.equal(withImage.android.notification.image, 'https://x.test/a.png');
  assert.equal(withImage.apns.fcm_options.image, 'https://x.test/a.png');
});

test("message d'activité", () => {
  assert.deepEqual(activityMessage({ title: 'T', subtitle: 'S', activity: 'a1' }, 'tok'), {
    token: 'tok',
    notification: { title: 'T', body: 'S' },
    data: { type: 'activity_notification', activity_id: 'a1' },
  });
});

test("message d'invitation : accord, date en français, données de navigation", () => {
  const activity = { id: 'a1', title: 'Judo', sport_day: 'd1', date: '2026-11-15' };
  const message = invitationMessage(activity, { token: 'tok', gender: 'fille' });
  assert.equal(message.notification.title, 'Judo - 15 novembre 2026');
  assert.match(message.notification.body, /invitée/);
  assert.equal(message.data.activity_id, 'a1');
  assert.equal(message.data.sport_day_id, 'd1');
  assert.match(invitationMessage(activity, { token: 't', gender: 'garçon' }).notification.body, /invité /);
});

test('un envoi par appareil', () => {
  assert.deepEqual(uniqueByToken([{ token: 'a' }, { token: 'a' }, { token: null }, { token: 'b' }]), [
    { token: 'a' },
    { token: 'b' },
  ]);
});

test('Batcher : un seul traitement par clé', async () => {
  const calls = [];
  const batcher = new Batcher((key, items) => calls.push([key, items]), 5);
  batcher.add('k', 1);
  batcher.add('k', 2);
  batcher.add('autre', 3);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(calls, [['k', [1, 2]], ['autre', [3]]]);
});

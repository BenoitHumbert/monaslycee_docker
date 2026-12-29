// Logique pure des notifications, sans dépendance à Directus ni au réseau :
// testée par `node --test test/` dans ce dossier.

/** Rôles Directus (localhost et prod, cf. lib/1_interfaces/generic/const.dart). */
const ROLE_IDS = {
  // Localhost
  'b1b8e24b-9cb5-47d9-9a95-2cf0908a064c': 'student',
  '62f238ad-58f7-4653-8022-2c77c320dc67': 'teacher',
  'e8209956-39e2-4914-ad8f-eb1b6462cb40': 'super_teacher',
  // Production
  'e6d70cf8-2c2e-4d74-a427-477d7818f4c2': 'student',
  'df250ef1-9df8-48d4-9567-aafab1977f7b': 'teacher',
  '4ab25a1a-1dc0-4648-b376-b69e93477c7e': 'super_teacher',
};

const NOTIFIERS = new Set(['teacher', 'super_teacher']);
const INVITERS = NOTIFIERS;

/** Rôle connu, ou null : un rôle inconnu n'a aucun droit d'envoi. */
export function roleOf(roleId) {
  return ROLE_IDS[roleId] ?? null;
}

/** Peut rédiger une notification (catégories, groupes, activité). */
export function canNotify(actor) {
  return Boolean(actor && (actor.isAdmin || NOTIFIERS.has(actor.role)));
}

/** Son ajout d'un élève à une activité sur invitation prévient l'élève. */
export function canInvite(actor) {
  return Boolean(actor && (actor.isAdmin || INVITERS.has(actor.role)));
}

/** L'auteur agit-il dans son lycée ? Un administrateur agit partout. */
export function isSameSchool(actor, schoolId) {
  if (actor?.isAdmin) return true;
  return Boolean(actor?.school) && actor.school === schoolId;
}

// ------------------------------------------------------------------- Topics

const CATEGORY_TOPICS = ['lf', 'lg', 'info'];

const UNACCENTED = {
  à: 'a', â: 'a', ä: 'a', á: 'a', ã: 'a', å: 'a',
  ç: 'c',
  é: 'e', è: 'e', ê: 'e', ë: 'e',
  î: 'i', ï: 'i', í: 'i', ì: 'i',
  ñ: 'n',
  ô: 'o', ö: 'o', ó: 'o', ò: 'o', õ: 'o',
  ù: 'u', û: 'u', ü: 'u', ú: 'u',
  ÿ: 'y', ý: 'y',
  œ: 'oe', æ: 'ae',
};

/**
 * Topic Firebase d'un groupe : sans accent ni espace, que Firebase refuse.
 * L'app doit s'abonner au même nom : toute différence priverait le groupe de
 * ses notifications.
 */
export function topicForGroup(groupName) {
  let topic = '';
  for (const character of String(groupName ?? '').toLowerCase().trim()) {
    topic += UNACCENTED[character] ?? (/[a-zA-Z0-9\-_.~%]/.test(character) ? character : '_');
  }
  return topic;
}

/**
 * Cibles retenues dans la condition envoyée par l'app : uniquement les
 * catégories et les groupes du lycée. Le reste (autre lycée, topic
 * inventé) est ignoré. L'app écrit le nom brut du groupe (« sport partagé »)
 * ou son topic (« sport_partage ») : les deux sont acceptés.
 */
export function allowedTargets(requestedCondition, groupNames) {
  const allowed = new Set([...CATEGORY_TOPICS, ...groupNames.map(topicForGroup)]);
  allowed.delete('');
  const requested = [...String(requestedCondition ?? '').matchAll(/'([^']+)' in topics/g)];
  return [...new Set(requested.map((match) => topicForGroup(match[1])))].filter((topic) =>
    allowed.has(topic),
  );
}

/** Condition Firebase : l'appareil suit le lycée ET une des cibles. */
export function conditionFor(schoolId, targets) {
  return `'${schoolId}' in topics && (${targets.map((t) => `'${t}' in topics`).join(' || ')})`;
}

/**
 * Firebase accepte 5 topics par condition : le lycée et 4 cibles. Au-delà,
 * l'envoi est découpé ; un élève membre de deux groupes placés dans deux lots
 * reçoit alors deux fois la notification.
 */
export function conditionsFor(schoolId, targets) {
  const conditions = [];
  for (let i = 0; i < targets.length; i += 4) {
    conditions.push(conditionFor(schoolId, targets.slice(i, i + 4)));
  }
  return conditions;
}

// ----------------------------------------------------------------- Messages

function notificationPart(title, body) {
  return body ? { title, body } : { title };
}

/** Notification d'une catégorie ou d'un groupe (ancien Flow « notification push »). */
export function broadcastMessage(notification, condition) {
  const image = /^https?:\/\//.test(notification.image_url ?? '') ? notification.image_url : null;
  return {
    condition,
    notification: notificationPart(notification.title, notification.subtitle),
    ...(image ? { android: { notification: { image } } } : {}),
    apns: {
      payload: { aps: { badge: 1, sound: 'default' } },
      ...(image ? { fcm_options: { image } } : {}),
    },
  };
}

/** Notification envoyée aux participants d'une activité. */
export function activityMessage(notification, token) {
  return {
    token,
    notification: notificationPart(notification.title, notification.subtitle),
    data: { type: 'activity_notification', activity_id: String(notification.activity) },
  };
}

/** « 2026-11-15 » donne « 15 novembre 2026 ». */
export function frenchDate(isoDate) {
  const date = new Date(`${isoDate}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('fr-FR', { dateStyle: 'long', timeZone: 'UTC' }).format(date);
}

/** Invitation à une activité. L'app s'appuie sur [data] pour ouvrir l'activité. */
export function invitationMessage(activity, { token, gender }) {
  const title = [activity.title, frenchDate(activity.date)].filter(Boolean).join(' - ');
  const invited = gender === 'fille' ? 'invitée' : 'invité';
  return {
    token,
    notification: {
      title,
      body: `Tu as été ${invited} à cette activité. Appuie pour voir les détails.`,
    },
    data: {
      type: 'activity_invitation',
      activity_id: String(activity.id),
      activity_title: String(activity.title ?? ''),
      sport_day_id: String(activity.sport_day ?? ''),
      activity_date: String(activity.date ?? ''),
    },
  };
}

/** Un seul envoi par appareil, même s'il figure plusieurs fois dans la base. */
export function uniqueByToken(devices) {
  return [...new Map(devices.filter((d) => d.token).map((d) => [d.token, d])).values()];
}

/**
 * Regroupe les invitations créées une par une par Directus : inviter une
 * classe entière fait une seule recherche d'appareils au lieu de trente.
 */
export class Batcher {
  constructor(flush, delayMs = 500) {
    this.flush = flush;
    this.delayMs = delayMs;
    this.batches = new Map();
  }

  add(key, item) {
    const batch = this.batches.get(key);
    if (batch) {
      batch.push(item);
      return;
    }
    this.batches.set(key, [item]);
    setTimeout(() => {
      const items = this.batches.get(key);
      this.batches.delete(key);
      this.flush(key, items);
    }, this.delayMs);
  }
}

/** Refus lisible par Directus (réponse 403), sans dépendre de @directus/errors. */
export class ForbiddenError extends Error {
  constructor(reason) {
    super(reason);
    this.name = 'DirectusError';
    this.code = 'FORBIDDEN';
    this.status = 403;
    this.extensions = { reason };
  }
}

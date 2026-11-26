// Logique pure du journal des actions (MonAS Lycée), sans dépendance à Directus :
// testée par `node --test test/` dans ce dossier.

/**
 * Rôles Directus du lycée (localhost et prod, cf. lib/1_interfaces/generic/const.dart
 * de l'app). Le lycée n'a ni secrétaire ni personnel éducatif.
 */
const ROLE_IDS = {
  // Localhost
  'b1b8e24b-9cb5-47d9-9a95-2cf0908a064c': 'student',
  '62f238ad-58f7-4653-8022-2c77c320dc67': 'teacher',
  'e8209956-39e2-4914-ad8f-eb1b6462cb40': 'super_teacher',
  // Production (monaslyceedirectus.bhdev.org)
  'e6d70cf8-2c2e-4d74-a427-477d7818f4c2': 'student',
  'df250ef1-9df8-48d4-9567-aafab1977f7b': 'teacher',
  '4ab25a1a-1dc0-4648-b376-b69e93477c7e': 'super_teacher',
};

const ROLE_NAMES = {
  student: 'student',
  teacher: 'teacher',
  super_teacher: 'super_teacher',
  secretary: 'secretary',
  school_manager: 'school_manager',
  administrator: 'admin',
};

/** Rôle normalisé de l'auteur d'une action. */
export function normalizeRole({ roleId, roleName, isAdmin } = {}) {
  if (roleId && ROLE_IDS[roleId]) return ROLE_IDS[roleId];
  const byName = roleName ? ROLE_NAMES[String(roleName).trim().toLowerCase()] : undefined;
  if (byName) return byName;
  if (isAdmin) return 'admin';
  return roleName ? cut(String(roleName), 64) : 'unknown';
}

/** Coupe une chaîne à [max] caractères ; null si vide. */
export function cut(value, max = 255) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (text.length === 0) return null;
  return text.length > max ? text.slice(0, max) : text;
}

function sameOrigin(a, b) {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

function browserOf(ua) {
  const rules = [
    [/Edg(?:e|A|iOS)?\/(\d+)/, 'Edge'],
    [/OPR\/(\d+)/, 'Opera'],
    [/SamsungBrowser\/(\d+)/, 'Samsung Internet'],
    [/Firefox\/(\d+)/, 'Firefox'],
    [/FxiOS\/(\d+)/, 'Firefox'],
    [/CriOS\/(\d+)/, 'Chrome'],
    [/Chrome\/(\d+)/, 'Chrome'],
    [/Version\/(\d+)[\d.]*.*Safari\//, 'Safari'],
  ];
  for (const [regex, name] of rules) {
    const match = regex.exec(ua);
    if (match) return `${name} ${match[1]}`;
  }
  return null;
}

function osOf(ua) {
  let match;
  if ((match = /iPhone OS (\d+)(?:_(\d+))?/.exec(ua))) {
    return `iOS ${match[1]}${match[2] ? `.${match[2]}` : ''}`;
  }
  if ((match = /iPad.*OS (\d+)(?:_(\d+))?/.exec(ua))) {
    return `iPadOS ${match[1]}${match[2] ? `.${match[2]}` : ''}`;
  }
  if ((match = /Android (\d+(?:\.\d+)?)/.exec(ua))) return `Android ${match[1]}`;
  if (/CrOS/.test(ua)) return 'ChromeOS';
  if (/Windows NT/.test(ua)) return 'Windows';
  if (/Mac OS X/.test(ua)) return 'macOS';
  if (/Linux/.test(ua)) return 'Linux';
  return null;
}

/**
 * Origine et appareil d'une requête, à partir de son en-tête User-Agent.
 *
 * Contrat avec l'app mobile :
 *   MonAS-Lycee/<version> (<modèle>; <OS> <version OS>; id=<identifiant>)
 */
export function parseClient({ userAgent, origin, publicUrl, hasAccountability = true } = {}) {
  const ua = userAgent ? String(userAgent) : '';
  const base = {
    source: 'other',
    device: null,
    app_version: null,
    device_id: null,
    user_agent: cut(ua, 1024),
  };
  if (!hasAccountability) return { ...base, source: 'system' };

  const mobile = /^MonAS-Lycee\/([^\s(]+)\s*(?:\(([^)]*)\))?/.exec(ua);
  if (mobile) {
    const parts = (mobile[2] ?? '').split(';').map((part) => part.trim()).filter(Boolean);
    const idPart = parts.find((part) => part.startsWith('id='));
    const deviceParts = parts.filter((part) => !part.startsWith('id='));
    return {
      ...base,
      source: 'mobile_app',
      device: cut(deviceParts.join(', ')) ?? 'Modèle inconnu',
      app_version: cut(mobile[1], 64),
      device_id: idPart ? cut(idPart.slice(3)) : null,
    };
  }

  if (/^Dart\//.test(ua)) {
    return { ...base, source: 'mobile_app', device: "Modèle inconnu (ancienne version de l'app)" };
  }

  if (/Mozilla\//.test(ua)) {
    const device = [browserOf(ua), osOf(ua)].filter(Boolean).join(', ') || 'Navigateur inconnu';
    const isDirectusAdmin = origin && publicUrl && sameOrigin(origin, publicUrl);
    return { ...base, source: isDirectusAdmin ? 'directus_admin' : 'backoffice', device: cut(device) };
  }

  return { ...base, device: cut(ua) };
}

/** Action journalisée quand une inscription disparaît. */
export function deleteActionFor(row) {
  if (row?.is_with_invitation && row?.invitation_status !== 'accepted') {
    return 'invitation_cancelled';
  }
  return 'unregistration';
}

/**
 * Action journalisée à la création d'une inscription, ou null : les
 * invitations envoyées ne sont pas journalisées (la ligne « activité créée »
 * suffit), seules les réponses des élèves le sont.
 */
export function createActionFor(row) {
  return row?.is_with_invitation ? null : 'registration';
}

/**
 * Création ou suppression faite sans utilisateur connecté : Flow (comptes
 * inactifs depuis 180 jours, journées ou activités) ou script. Non
 * journalisée, quel que soit le réglage « Emit Events » du Flow.
 */
export function isAutomaticOperation(accountability) {
  return !accountability?.user;
}

/** Actions journalisées quand une inscription passe de [before] à [after]. */
export function updateActionsFor(before, after) {
  const actions = [];
  if (!before || !after) return actions;
  if (after.invitation_status !== before.invitation_status) {
    if (after.invitation_status === 'accepted') actions.push('invitation_accepted');
    if (after.invitation_status === 'declined') actions.push('invitation_declined');
  }
  return actions;
}

function isoDate(value) {
  if (!value) return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    const pad = (n) => String(n).padStart(2, '0');
    return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
  }
  return String(value).slice(0, 10);
}

/**
 * Ligne de registration_log.
 * [row] : inscription photographiée (voir REGISTRATION_COLUMNS dans index.js).
 */
export function buildRow(row, { action, cause = null, actor, client }) {
  return {
    action,
    cause,
    school: row.school_id ?? null,
    school_name: cut(row.school_name),
    registration_id: row.registration_id ?? null,
    student_id: row.student_id ?? null,
    student_last_name: cut(row.student_last_name),
    student_first_name: cut(row.student_first_name),
    student_year_of_birth: row.student_year_of_birth ?? null,
    student_gender: cut(row.student_gender, 32),
    student_classe: cut(row.student_classe, 64),
    actor_id: actor?.actor_id ?? null,
    actor_last_name: cut(actor?.actor_last_name),
    actor_first_name: cut(actor?.actor_first_name),
    actor_role: actor?.actor_role ?? 'system',
    activity_id: row.activity_id ?? null,
    activity_title: cut(row.activity_title),
    activity_date: isoDate(row.activity_date),
    activity_category: cut(row.activity_category, 64),
    source: client?.source ?? 'other',
    device: client?.device ?? null,
    app_version: client?.app_version ?? null,
    device_id: client?.device_id ?? null,
    user_agent: client?.user_agent ?? null,
  };
}

/**
 * Ligne de registration_log pour une activité (création ou suppression),
 * sans élève. [activity] : voir activities() dans index.js.
 */
export function buildActivityRow(
  activity,
  { action, cause = null, registrationCount = null, actor, client },
) {
  return {
    ...buildRow(
      {
        school_id: activity.school_id,
        school_name: activity.school_name,
        activity_id: activity.activity_id,
        activity_title: activity.activity_title,
        activity_date: activity.activity_date,
        activity_category: activity.activity_category,
      },
      { action, cause, actor, client },
    ),
    registration_count: registrationCount === null ? null : Number(registrationCount),
  };
}

/**
 * Mémoire courte entre un filter (avant l'opération) et son action (après sa
 * réussite). Une opération qui échoue ne déclenche pas d'action : son entrée
 * expire.
 */
export class SnapshotStore {
  constructor(ttlMs = 60_000, now = () => Date.now()) {
    this.ttlMs = ttlMs;
    this.now = now;
    this.entries = new Map();
  }

  set(key, value) {
    this.sweep();
    this.entries.set(key, { value, at: this.now() });
  }

  /** Renvoie l'entrée et la retire. */
  take(key) {
    const entry = this.entries.get(key);
    this.entries.delete(key);
    if (!entry || this.now() - entry.at > this.ttlMs) return undefined;
    return entry.value;
  }

  sweep() {
    const limit = this.now() - this.ttlMs;
    for (const [key, entry] of this.entries) {
      if (entry.at < limit) this.entries.delete(key);
    }
  }

  get size() {
    return this.entries.size;
  }
}

/**
 * Lignes du journal écrites récemment, par clé (ici : l'activité).
 *
 * Le backoffice supprime une activité en deux requêtes : d'abord toutes ses
 * inscriptions, puis l'activité. Les désinscriptions sont écrites tout de
 * suite (rien n'est perdu si Directus s'arrête), et retirées si la même
 * personne supprime l'activité dans les [ttlMs] qui suivent.
 */
export class RecentRows {
  constructor(ttlMs = 30_000, now = () => Date.now()) {
    this.ttlMs = ttlMs;
    this.now = now;
    this.entries = new Map();
  }

  add(key, item) {
    this.sweep();
    const list = this.entries.get(key) ?? [];
    list.push({ item, at: this.now() });
    this.entries.set(key, list);
  }

  /** Retire et renvoie les éléments encore valides de [key] qui vérifient [predicate]. */
  take(key, predicate = () => true) {
    const list = this.entries.get(key);
    if (!list) return [];
    const limit = this.now() - this.ttlMs;
    const taken = [];
    const kept = [];
    for (const entry of list) {
      if (entry.at < limit) continue;
      (predicate(entry.item) ? taken : kept).push(entry);
    }
    if (kept.length > 0) this.entries.set(key, kept);
    else this.entries.delete(key);
    return taken.map((entry) => entry.item);
  }

  sweep() {
    const limit = this.now() - this.ttlMs;
    for (const [key, list] of this.entries) {
      const kept = list.filter((entry) => entry.at >= limit);
      if (kept.length > 0) this.entries.set(key, kept);
      else this.entries.delete(key);
    }
  }

  get size() {
    let total = 0;
    for (const list of this.entries.values()) total += list.length;
    return total;
  }
}

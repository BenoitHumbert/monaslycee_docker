// Journal des actions MonAS Lycée (traçabilité juridique).
//
// Écrit une ligne dans `registration_log` (table créée par la migration
// 20261116Z-registration-log.js) quelle que soit l'app d'origine (app mobile,
// backoffice, administration Directus) :
// - inscription, désinscription, invitation annulée (élève retiré à la main) ;
// - réponse d'un élève à une invitation ;
// - activité créée ; activité supprimée, avec le nombre d'élèves inscrits ;
// - journée supprimée : une ligne « activité supprimée » par activité ;
// - compte d'élève supprimé par l'élève ou par un enseignant.
//
// Volontairement NON journalisés (journal lisible, conservé 6 semaines) :
// - les absences : le lycée n'a pas de champ `is_absent` ;
// - les invitations envoyées : la ligne « activité créée » suffit ;
// - les désinscriptions emportées par la suppression d'une activité, d'une
//   journée, d'un calendrier ou d'un compte. Le backoffice supprime d'abord
//   les inscriptions d'une activité, puis l'activité : ces désinscriptions,
//   écrites entre-temps, sont retirées et comptées dans la ligne
//   « activité supprimée » (voir RecentRows) ;
// - la suppression d'un calendrier, de ses journées et de ses activités ;
// - toute création ou suppression automatique, faite sans utilisateur
//   connecté (Flow, script) : comptes inactifs depuis 180 jours (anciens
//   élèves), journées ou activités créées ou supprimées par un Flow.
//
// Principe :
// - un *filter* s'exécute AVANT l'opération : il photographie les lignes qui
//   vont changer ou disparaître (élève, activité, journée, lycée) ;
// - une *action* s'exécute APRÈS la réussite de l'opération : elle écrit le
//   journal. Une opération refusée ou échouée n'écrit donc rien.
//
// Aucune erreur du journal ne doit bloquer une inscription : tout est dans des
// try/catch, et les erreurs partent dans les logs de Directus.

import {
  RecentRows,
  SnapshotStore,
  buildActivityRow,
  buildRow,
  createActionFor,
  deleteActionFor,
  isAutomaticOperation,
  normalizeRole,
  parseClient,
  updateActionsFor,
} from './lib.js';

const LOG_TABLE = 'registration_log';
const REGISTRATIONS = 'activity_directus_users';

/** Inscriptions avec tout ce qu'il faut copier dans le journal. */
function registrations(db) {
  return db(`${REGISTRATIONS} as adu`)
    .leftJoin('directus_users as u', 'u.id', 'adu.directus_users_id')
    .leftJoin('activity as a', 'a.id', 'adu.activity_id')
    .leftJoin('sport_day as sd', 'sd.id', 'a.sport_day')
    .leftJoin('calendar as c', 'c.id', 'sd.calendar')
    .leftJoin('school as s', 's.id', db.raw('coalesce(c.school, u.school)'))
    .select(
      'adu.id as registration_id',
      'adu.invitation_status',
      'u.id as student_id',
      'u.last_name as student_last_name',
      'u.first_name as student_first_name',
      'u.year_of_birth as student_year_of_birth',
      'u.gender as student_gender',
      'u.classe as student_classe',
      'a.id as activity_id',
      'a.title as activity_title',
      'a.is_with_invitation',
      'sd.id as sport_day_id',
      'c.id as calendar_id',
      'c.category as activity_category',
      's.id as school_id',
      's.name as school_name',
      db.raw(`to_char("sd"."date", 'YYYY-MM-DD') as activity_date`),
    );
}

/** Activités avec leur journée, leur calendrier, leur lycée et le nombre d'inscrits. */
function activities(db) {
  return db('activity as a')
    .leftJoin('sport_day as sd', 'sd.id', 'a.sport_day')
    .leftJoin('calendar as c', 'c.id', 'sd.calendar')
    .leftJoin('school as s', 's.id', 'c.school')
    .select(
      'a.id as activity_id',
      'a.title as activity_title',
      'sd.id as sport_day_id',
      'c.category as activity_category',
      's.id as school_id',
      's.name as school_name',
      db.raw(`to_char("sd"."date", 'YYYY-MM-DD') as activity_date`),
      // Élèves inscrits : une invitation en attente ou refusée ne compte pas.
      db
        .from(`${REGISTRATIONS} as adu`)
        .count('*')
        .whereRaw('adu.activity_id = a.id')
        .whereRaw(`(a.is_with_invitation is not true or adu.invitation_status = 'accepted')`)
        .as('registration_count'),
    );
}

export default ({ filter, action }, { database, logger, env }) => {
  const store = new SnapshotStore(60_000);
  // Désinscriptions récentes, par activité (voir RecentRows dans lib.js).
  const recentUnregistrations = new RecentRows(30_000);
  const publicUrl = env?.PUBLIC_URL;

  const logError = (where, error) => {
    logger.error(`[registration-log] ${where} : ${error?.message ?? error}`);
  };

  /** Auteur de la requête, lu dans la base AVANT l'opération. */
  async function actorOf(db, accountability) {
    if (!accountability?.user) {
      return { actor_id: null, actor_last_name: null, actor_first_name: null, actor_role: 'system' };
    }
    const row = await db('directus_users as u')
      .leftJoin('directus_roles as r', 'r.id', 'u.role')
      .where('u.id', accountability.user)
      .first('u.first_name', 'u.last_name', 'u.role as role_id', 'r.name as role_name');
    return {
      actor_id: accountability.user,
      actor_last_name: row?.last_name ?? null,
      actor_first_name: row?.first_name ?? null,
      actor_role: normalizeRole({
        roleId: row?.role_id ?? accountability.role,
        roleName: row?.role_name,
        isAdmin: accountability.admin === true,
      }),
    };
  }

  function clientOf(accountability) {
    return parseClient({
      userAgent: accountability?.userAgent,
      origin: accountability?.origin,
      publicUrl,
      hasAccountability: Boolean(accountability),
    });
  }

  /** Écrit les lignes et renvoie leurs identifiants, dans le même ordre. */
  async function write(rows) {
    if (rows.length === 0) return [];
    const inserted = await database(LOG_TABLE).insert(rows).returning('id');
    return inserted.map((row) => (typeof row === 'object' ? row.id : row));
  }

  /**
   * Retire du journal les désinscriptions que [actorId] vient d'écrire pour
   * [activityId] juste avant de supprimer l'activité, et renvoie combien
   * d'élèves inscrits elles représentaient.
   */
  async function absorbUnregistrations(activityId, actorId) {
    const taken = recentUnregistrations.take(String(activityId), (item) => item.actorId === actorId);
    if (taken.length === 0) return 0;
    await database(LOG_TABLE)
      .whereIn('id', taken.map((item) => item.logId))
      .delete();
    return taken.filter((item) => item.action === 'unregistration').length;
  }

  // ------------------------------------------------------------ Inscriptions

  // Inscription créée (les invitations envoyées ne sont pas journalisées).
  action(`${REGISTRATIONS}.items.create`, async (meta, context) => {
    try {
      const row = await registrations(database).where('adu.id', meta.key).first();
      if (!row) return;
      const logged = createActionFor(row);
      if (!logged) return;
      const actor = await actorOf(database, context?.accountability);
      await write([
        buildRow(row, { action: logged, actor, client: clientOf(context?.accountability) }),
      ]);
    } catch (error) {
      logError('création', error);
    }
  });

  // Réponse à une invitation : état avant…
  filter(`${REGISTRATIONS}.items.update`, async (payload, meta, context) => {
    try {
      if (!payload || !('invitation_status' in payload)) return;
      const db = context?.database ?? database;
      const before = await db(REGISTRATIONS)
        .whereIn('id', meta.keys)
        .select('id', 'invitation_status');
      for (const row of before) store.set(`update:${row.id}`, row);
    } catch (error) {
      logError('modification (avant)', error);
    }
  });

  // … et après.
  action(`${REGISTRATIONS}.items.update`, async (meta, context) => {
    try {
      const befores = new Map();
      for (const key of meta.keys ?? []) {
        const before = store.take(`update:${key}`);
        if (before) befores.set(String(key), before);
      }
      if (befores.size === 0) return;
      const afters = await registrations(database).whereIn('adu.id', [...befores.keys()]);
      const actor = await actorOf(database, context?.accountability);
      const client = clientOf(context?.accountability);
      const rows = [];
      for (const after of afters) {
        const before = befores.get(String(after.registration_id));
        for (const logged of updateActionsFor(before, after)) {
          rows.push(buildRow(after, { action: logged, actor, client }));
        }
      }
      await write(rows);
    } catch (error) {
      logError('modification', error);
    }
  });

  // Désinscription ou invitation annulée (suppression directe d'une
  // inscription, pas une cascade).
  filter(`${REGISTRATIONS}.items.delete`, async (keys, meta, context) => {
    try {
      const db = context?.database ?? database;
      const rows = await registrations(db).whereIn('adu.id', keys);
      if (rows.length === 0) return;
      const actor = await actorOf(db, context?.accountability);
      const client = clientOf(context?.accountability);
      for (const row of rows) {
        store.set(`delete:${REGISTRATIONS}:${row.registration_id}`, { row, actor, client });
      }
    } catch (error) {
      logError('suppression (avant)', error);
    }
  });

  action(`${REGISTRATIONS}.items.delete`, async (meta) => {
    try {
      const rows = [];
      for (const key of meta.keys ?? []) {
        const snapshot = store.take(`delete:${REGISTRATIONS}:${key}`);
        if (!snapshot) continue;
        rows.push(
          buildRow(snapshot.row, {
            action: deleteActionFor(snapshot.row),
            actor: snapshot.actor,
            client: snapshot.client,
          }),
        );
      }
      const ids = await write(rows);
      rows.forEach((row, index) => {
        if (row.activity_id == null || ids[index] == null) return;
        recentUnregistrations.add(String(row.activity_id), {
          logId: ids[index],
          actorId: row.actor_id,
          action: row.action,
        });
      });
    } catch (error) {
      logError('suppression', error);
    }
  });

  // --------------------------------------------------------------- Activités

  // Activité créée par un enseignant. Une activité créée par un Flow, seule
  // ou avec sa journée, n'est pas journalisée.
  action('activity.items.create', async (meta, context) => {
    try {
      if (isAutomaticOperation(context?.accountability)) return;
      const activity = await activities(database).where('a.id', meta.key).first();
      if (!activity) return;
      const actor = await actorOf(database, context?.accountability);
      await write([
        buildActivityRow(activity, {
          action: 'activity_created',
          actor,
          client: clientOf(context?.accountability),
        }),
      ]);
    } catch (error) {
      logError("création d'activité", error);
    }
  });

  // Activité supprimée : une ligne, avec le nombre d'élèves inscrits. Les
  // inscriptions emportées par la cascade ne sont pas journalisées.
  filter('activity.items.delete', async (keys, meta, context) => {
    try {
      if (isAutomaticOperation(context?.accountability)) return;
      const db = context?.database ?? database;
      const rows = await activities(db).whereIn('a.id', keys);
      if (rows.length === 0) return;
      const actor = await actorOf(db, context?.accountability);
      const client = clientOf(context?.accountability);
      for (const activity of rows) {
        store.set(`delete:activity:${activity.activity_id}`, { activity, actor, client });
      }
    } catch (error) {
      logError("suppression d'activité (avant)", error);
    }
  });

  action('activity.items.delete', async (meta) => {
    try {
      const rows = [];
      for (const key of meta.keys ?? []) {
        const snapshot = store.take(`delete:activity:${key}`);
        if (!snapshot) continue;
        const absorbed = await absorbUnregistrations(key, snapshot.actor.actor_id);
        rows.push(
          buildActivityRow(snapshot.activity, {
            action: 'activity_deleted',
            registrationCount: Number(snapshot.activity.registration_count ?? 0) + absorbed,
            actor: snapshot.actor,
            client: snapshot.client,
          }),
        );
      }
      await write(rows);
    } catch (error) {
      logError("suppression d'activité", error);
    }
  });

  // Journée supprimée : une ligne « activité supprimée » par activité, comme
  // si l'enseignant les avait supprimées une à une. Une journée vide n'écrit
  // rien. (Un calendrier supprimé emporte ses journées dans PostgreSQL, sans
  // événement Directus : rien n'est journalisé.)
  filter('sport_day.items.delete', async (keys, meta, context) => {
    try {
      if (isAutomaticOperation(context?.accountability)) return;
      const db = context?.database ?? database;
      const rows = await activities(db).whereIn('a.sport_day', keys);
      if (rows.length === 0) return;
      const actor = await actorOf(db, context?.accountability);
      const client = clientOf(context?.accountability);
      const byDay = new Map();
      for (const activity of rows) {
        const day = String(activity.sport_day_id);
        if (!byDay.has(day)) byDay.set(day, []);
        byDay.get(day).push(activity);
      }
      for (const [day, dayActivities] of byDay) {
        store.set(`delete:sport_day:${day}`, { activities: dayActivities, actor, client });
      }
    } catch (error) {
      logError('suppression de journée (avant)', error);
    }
  });

  action('sport_day.items.delete', async (meta) => {
    try {
      const rows = [];
      for (const key of meta.keys ?? []) {
        const snapshot = store.take(`delete:sport_day:${key}`);
        if (!snapshot) continue;
        for (const activity of snapshot.activities) {
          const absorbed = await absorbUnregistrations(activity.activity_id, snapshot.actor.actor_id);
          rows.push(
            buildActivityRow(activity, {
              action: 'activity_deleted',
              cause: 'sport_day_deleted',
              registrationCount: Number(activity.registration_count ?? 0) + absorbed,
              actor: snapshot.actor,
              client: snapshot.client,
            }),
          );
        }
      }
      await write(rows);
    } catch (error) {
      logError('suppression de journée', error);
    }
  });

  // ------------------------------------------------------------------ Comptes

  // Compte d'élève supprimé par l'élève ou par un enseignant : une seule
  // ligne. L'auteur est lu avant : il peut s'agir de l'élève lui-même, dont
  // le compte n'existera plus après. Les suppressions automatiques (comptes
  // inactifs, anciens élèves) ne sont pas journalisées.
  filter('users.delete', async (keys, meta, context) => {
    try {
      if (isAutomaticOperation(context?.accountability)) return;
      const db = context?.database ?? database;
      const users = await db('directus_users as u')
        .leftJoin('school as s', 's.id', 'u.school')
        .whereIn('u.id', keys)
        .select(
          'u.id as student_id',
          'u.last_name as student_last_name',
          'u.first_name as student_first_name',
          'u.year_of_birth as student_year_of_birth',
          'u.gender as student_gender',
          'u.classe as student_classe',
          'u.role as role_id',
          's.id as school_id',
          's.name as school_name',
        );
      if (users.length === 0) return;
      const actor = await actorOf(db, context?.accountability);
      const client = clientOf(context?.accountability);
      for (const user of users) {
        if (normalizeRole({ roleId: user.role_id }) !== 'student') continue;
        store.set(`delete:users:${user.student_id}`, { user, actor, client });
      }
    } catch (error) {
      logError('suppression de compte (avant)', error);
    }
  });

  action('users.delete', async (meta) => {
    try {
      const rows = [];
      for (const key of meta.keys ?? []) {
        const snapshot = store.take(`delete:users:${key}`);
        if (!snapshot) continue;
        const { user, actor, client } = snapshot;
        rows.push(buildRow(user, { action: 'account_deleted', actor, client }));
      }
      await write(rows);
    } catch (error) {
      logError('suppression de compte', error);
    }
  });
};

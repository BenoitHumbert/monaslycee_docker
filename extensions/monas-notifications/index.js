// Envoi des notifications push par le serveur.
//
// La clé du compte de service Firebase n'existe que sur le serveur, dans un
// fichier monté en lecture seule (FIREBASE_KEY_PATH). L'app mobile et le
// backoffice ne font qu'écrire dans Directus ; l'envoi en découle :
//
// - notification créée avec un `topic` : push aux catégories et aux groupes
//   cochés, limités à ceux du lycée de l'auteur ;
// - notification créée avec une `activity` : push aux participants de cette
//   activité, relus dans la base ;
// - élève ajouté par un membre du personnel à une activité sur invitation :
//   push d'invitation à cet élève.
//
// Principe :
// - un *filter* s'exécute AVANT l'enregistrement : il refuse un auteur sans
//   droit, et remplace le lycée, la cible et les destinataires reçus par
//   ceux que le serveur a calculés ;
// - une *action* s'exécute APRÈS l'enregistrement : elle envoie les push. Un
//   échec d'envoi est écrit dans les logs et ne bloque jamais l'opération.
//
// NOTIFICATIONS_DRY_RUN=true : Firebase vérifie les messages sans les livrer.
// À garder en local, où la base peut contenir de vrais lycées.

import { FcmClient, readServiceAccount } from './fcm.js';
import {
  Batcher,
  ForbiddenError,
  activityMessage,
  allowedTargets,
  broadcastMessage,
  canInvite,
  canNotify,
  conditionFor,
  conditionsFor,
  invitationMessage,
  isSameSchool,
  roleOf,
  uniqueByToken,
} from './lib.js';

const REGISTRATIONS = 'activity_directus_users';

export default ({ filter, action }, { database, logger, env }) => {
  const fcm = new FcmClient({
    loadKey: () => readServiceAccount(env.FIREBASE_KEY_PATH),
    dryRun: String(env.NOTIFICATIONS_DRY_RUN) === 'true',
  });

  const logError = (where, error) => {
    logger.error(`[notifications] ${where} : ${error?.message ?? error}`);
  };

  // ----------------------------------------------------------------- Lectures

  async function actorOf(db, accountability) {
    const user = await db('directus_users')
      .where('id', accountability.user)
      .first('id', 'role', 'school');
    if (!user) return null;
    return {
      id: user.id,
      role: roleOf(user.role),
      school: user.school,
      isAdmin: accountability.admin === true,
    };
  }

  function activityOf(db, id) {
    return db('activity as a')
      .leftJoin('sport_day as sd', 'sd.id', 'a.sport_day')
      .leftJoin('calendar as c', 'c.id', 'sd.calendar')
      .where('a.id', id)
      .first(
        'a.id',
        'a.title',
        'a.sport_day',
        'a.is_with_invitation',
        'c.school',
        db.raw(`to_char("sd"."date", 'YYYY-MM-DD') as "date"`),
      );
  }

  function participantsOf(db, activityId) {
    return db(REGISTRATIONS)
      .where('activity_id', activityId)
      .whereNotNull('directus_users_id')
      .distinct()
      .pluck('directus_users_id');
  }

  async function targetsOf(db, schoolId, topic) {
    const groupNames = await db('group').where('school', schoolId).pluck('name');
    return allowedTargets(topic, groupNames);
  }

  /** Appareils de [userIds], sans ceux de l'auteur [actorId]. */
  async function devicesOf(userIds, actorId) {
    const devices = await database('device as d')
      .join('directus_users as u', 'u.id', 'd.user')
      .whereIn('d.user', userIds)
      .select('d.token', 'u.gender');
    const own = actorId ? await database('device').where('user', actorId).pluck('token') : [];
    return uniqueByToken(devices).filter((device) => !own.includes(device.token));
  }

  // ------------------------------------------------------------------- Envois

  async function deliver(label, messages) {
    const results = await fcm.sendAll(messages);
    const dead = messages
      .filter((message, i) => message.token && results[i].status === 'unregistered')
      .map((message) => message.token);
    if (dead.length > 0) await database('device').whereIn('token', dead).delete();

    const sent = results.filter((result) => result.status === 'sent').length;
    logger.info(
      `[notifications] ${label} : ${sent}/${messages.length} envoyé(s), ${dead.length} appareil(s) retiré(s)`,
    );
    const reasons = new Set(results.filter((r) => r.status === 'failed').map((r) => r.reason));
    if (reasons.size > 0) logError(label, `échecs Firebase (${[...reasons].join(', ')})`);
  }

  // ------------------------------------------------- Notifications rédigées

  filter('notification.items.create', async (payload, meta, context) => {
    const accountability = context?.accountability;
    // Opération interne à Directus (Flow, script) : pas d'auteur à contrôler.
    if (!accountability) return payload;

    const db = context.database ?? database;
    const actor = accountability.user ? await actorOf(db, accountability) : null;
    if (!canNotify(actor)) throw new ForbiddenError("Envoi de notification non autorisé.");

    const school = actor.isAdmin ? (payload.school ?? actor.school) : actor.school;
    if (!school) throw new ForbiddenError('Aucun établissement associé à ce compte.');

    const checked = { ...payload, school };
    // Reçu des anciennes versions de l'app : ne doit plus être stocké.
    if ('access_token' in checked) checked.access_token = null;

    if (payload.activity) {
      const activity = await activityOf(db, payload.activity);
      if (!activity || activity.school !== school) {
        throw new ForbiddenError("Cette activité n'appartient pas à l'établissement.");
      }
      checked.topic = null;
      checked.recipients = await participantsOf(db, activity.id);
      return checked;
    }

    if (payload.topic) {
      const targets = await targetsOf(db, school, payload.topic);
      if (targets.length === 0) {
        throw new ForbiddenError("Aucun destinataire valide dans l'établissement.");
      }
      checked.topic = conditionFor(school, targets);
    }
    if (Array.isArray(payload.recipients) && payload.recipients.length > 0) {
      // Ancienne version de l'app : liste fournie sans l'activité. Elle est
      // limitée au lycée, et aucun push ne part (voir l'action).
      checked.recipients = await db('directus_users')
        .whereIn('id', payload.recipients)
        .where('school', school)
        .pluck('id');
    }
    return checked;
  });

  filter('notification.items.update', (payload) => {
    if (payload && 'access_token' in payload) return { ...payload, access_token: null };
    return payload;
  });

  action('notification.items.create', async (meta, context) => {
    try {
      const notification = await database('notification').where('id', meta.key).first();
      if (!notification) return;

      if (notification.activity) {
        const userIds = await participantsOf(database, notification.activity);
        const devices = await devicesOf(userIds, context?.accountability?.user);
        await deliver(
          "notification d'activité",
          devices.map((device) => activityMessage(notification, device.token)),
        );
      } else if (notification.topic && notification.school) {
        const targets = await targetsOf(database, notification.school, notification.topic);
        await deliver(
          'notification par catégorie ou groupe',
          conditionsFor(notification.school, targets).map((condition) =>
            broadcastMessage(notification, condition),
          ),
        );
      }
    } catch (error) {
      logError('notification', error);
    }
  });

  // ------------------------------------------------------------- Invitations

  const invitations = new Batcher(async (key, items) => {
    try {
      const { activityId, accountability } = items[0];
      const actor = await actorOf(database, accountability);
      if (!canInvite(actor)) return;
      const activity = await activityOf(database, activityId);
      if (!activity?.is_with_invitation || !isSameSchool(actor, activity.school)) return;

      // Relu dans la base : une invitation déjà retirée ou acceptée d'office
      // ne prévient personne.
      const userIds = await database(REGISTRATIONS)
        .whereIn('id', items.map((item) => item.registrationId))
        .whereNull('invitation_status')
        .whereNotNull('directus_users_id')
        .distinct()
        .pluck('directus_users_id');
      const devices = await devicesOf(userIds, actor.id);
      await deliver(
        'invitation',
        devices.map((device) => invitationMessage(activity, device)),
      );
    } catch (error) {
      logError('invitation', error);
    }
  });

  action(`${REGISTRATIONS}.items.create`, (meta, context) => {
    const accountability = context?.accountability;
    const activityId = meta.payload?.activity_id;
    if (!accountability?.user || typeof activityId !== 'string') return;
    invitations.add(`${activityId}:${accountability.user}`, {
      registrationId: meta.key,
      activityId,
      accountability,
    });
  });

  // --------------------------------------------------------------- Appareils

  // Chacun n'enregistre que son propre appareil : sinon, n'importe qui
  // recevrait les notifications destinées à un élève.
  filter('device.items.create', (payload, meta, context) => {
    const accountability = context?.accountability;
    if (!accountability || accountability.admin) return payload;
    if (!accountability.user) throw new ForbiddenError('Connexion obligatoire.');
    return { ...payload, user: accountability.user };
  });

  // Un token désigne une installation de l'app : il quitte le compte qui
  // utilisait ce téléphone auparavant.
  action('device.items.create', async (meta) => {
    try {
      const device = await database('device').where('id', meta.key).first('token', 'user');
      if (!device?.token || !device.user) return;
      await database('device')
        .where('token', device.token)
        .whereNot('user', device.user)
        .delete();
    } catch (error) {
      logError('appareil', error);
    }
  });
};

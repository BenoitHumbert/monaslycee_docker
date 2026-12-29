// Envoi des notifications par le serveur (extension `monas-notifications`).
//
// - champ `notification.activity` : l'app indique l'activité, le serveur en
//   déduit les destinataires ;
// - champ `notification.recipients` : créé s'il manque (il existe en local, mais
//   pas en production le 29/12/2026) ; l'app y lit les notifications ciblées ;
// - Flow « push notifications » désactivé : il envoyait avec un jeton Google
//   fourni par l'app, et ferait double emploi avec l'extension ;
// - jetons Google stockés dans `notification.access_token` effacés ;
// - `device` : chacun ne lit, ne modifie et ne supprime que ses propres appareils, et un
//   visiteur non connecté ne peut plus en créer.
//
// Idempotente : peut être rejouée sans erreur.

const OWN_DEVICES = JSON.stringify({ user: { _eq: '$CURRENT_USER' } });

/** Flows qui appellent Firebase. */
function firebaseFlows(trx) {
  return trx('directus_operations')
    .where('type', 'request')
    .whereRaw('options::text like ?', ['%fcm.googleapis.com%'])
    .distinct('flow');
}

export async function up(knex) {
  await knex.transaction(async (trx) => {
    if (!(await trx.schema.hasColumn('notification', 'activity'))) {
      await trx.schema.alterTable('notification', (t) => {
        t.uuid('activity').references('id').inTable('activity').onDelete('SET NULL');
      });
    }
    if (!(await trx.schema.hasColumn('notification', 'recipients'))) {
      await trx.schema.alterTable('notification', (t) => {
        t.json('recipients').defaultTo('[]');
      });
    }
    const recipients = { collection: 'notification', field: 'recipients' };
    if (!(await trx('directus_fields').where(recipients).first())) {
      await trx('directus_fields').insert({
        ...recipients,
        special: 'cast-json',
        interface: 'input-code',
        readonly: false,
        hidden: false,
        width: 'full',
        required: false,
      });
    }
    const field = { collection: 'notification', field: 'activity' };
    if (!(await trx('directus_fields').where(field).first())) {
      await trx('directus_fields').insert({
        ...field,
        special: 'm2o',
        interface: 'select-dropdown-m2o',
        readonly: false,
        hidden: false,
        width: 'full',
        note: 'Activité dont les participants reçoivent la notification',
        required: false,
      });
    }
    const relation = { many_collection: 'notification', many_field: 'activity' };
    if (!(await trx('directus_relations').where(relation).first())) {
      await trx('directus_relations').insert({
        ...relation,
        one_collection: 'activity',
        one_deselect_action: 'nullify',
      });
    }

    await trx('directus_flows')
      .whereIn('id', firebaseFlows(trx))
      .update({ status: 'inactive' });
    await trx('notification').whereNotNull('access_token').update({ access_token: null });

    await trx('directus_permissions')
      .where('collection', 'device')
      .whereIn('action', ['read', 'update', 'delete'])
      .update({ permissions: OWN_DEVICES });
    // Une policy publique est attachée sans rôle ni utilisateur.
    const publicPolicies = trx('directus_access')
      .whereNull('role')
      .whereNull('user')
      .select('policy');
    await trx('directus_permissions')
      .where('collection', 'device')
      .whereIn('policy', publicPolicies)
      .delete();
  });
}

// Les droits sur `device` et les jetons effacés ne sont pas rétablis : l'état
// d'avant était une faille. `recipients` est conservé : il contient les
// destinataires des notifications déjà envoyées.
export async function down(knex) {
  await knex.transaction(async (trx) => {
    await trx('directus_flows').whereIn('id', firebaseFlows(trx)).update({ status: 'active' });
    const relation = { many_collection: 'notification', many_field: 'activity' };
    await trx('directus_relations').where(relation).delete();
    await trx('directus_fields').where({ collection: 'notification', field: 'activity' }).delete();
    if (await trx.schema.hasColumn('notification', 'activity')) {
      await trx.schema.alterTable('notification', (t) => t.dropColumn('activity'));
    }
  });
}

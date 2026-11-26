// Journal des actions : lignes « activité » et conservation de 6 semaines.
//
// - Ajoute `registration_count` : nombre d'élèves inscrits au moment où une
//   activité est supprimée (les désinscriptions en cascade ne sont plus
//   écrites, voir extensions/monas-registration-log).
// - Ajoute un index sur `date_created` pour la purge quotidienne des lignes de
//   plus de 6 semaines (scripts/purge_directus_activity_secure.sh).
// - Met à jour les notes des champs `action` et `cause`, et de la collection.
//
// Idempotente : peut être rejouée sans erreur.

const TABLE = 'registration_log';

const ACTION_NOTE =
  'registration, unregistration, invitation_accepted, invitation_declined, invitation_cancelled, ' +
  'account_deleted, activity_created, activity_deleted';
const CAUSE_NOTE = 'Sur activity_deleted : sport_day_deleted (journée supprimée)';
const COLLECTION_NOTE =
  'Journal des actions (traçabilité). Écrit par le serveur, en lecture seule, conservé 6 semaines.';

const OLD_ACTION_NOTE =
  'registration, unregistration, invitation_sent, invitation_accepted, invitation_declined, ' +
  'invitation_cancelled, account_deleted';
const OLD_CAUSE_NOTE =
  'Désinscription automatique : activity_deleted, sport_day_deleted, calendar_deleted, account_deleted';
const OLD_COLLECTION_NOTE =
  'Journal des actions (traçabilité). Écrit par le serveur, en lecture seule.';

export async function up(knex) {
  await knex.transaction(async (trx) => {
    if (!(await trx.schema.hasColumn(TABLE, 'registration_count'))) {
      await trx.schema.alterTable(TABLE, (t) => {
        t.integer('registration_count');
      });
    }

    await trx.raw(
      `CREATE INDEX IF NOT EXISTS registration_log_date_idx ON ${TABLE} (date_created)`,
    );

    // `directus_fields.searchable` n'existe qu'à partir de Directus 11.x récents
    // (absente en 11.3.5, version du lycée) : ne l'écrire que si elle existe.
    const hasSearchable = await trx.schema.hasColumn('directus_fields', 'searchable');
    const field = await trx('directus_fields')
      .where({ collection: TABLE, field: 'registration_count' })
      .first();
    if (!field) {
      const { max } = await trx('directus_fields').where({ collection: TABLE }).max('sort as max').first();
      await trx('directus_fields').insert({
        collection: TABLE,
        field: 'registration_count',
        interface: 'input',
        display: null,
        readonly: true,
        hidden: false,
        sort: (max ?? 0) + 1,
        width: 'half',
        note: "Élèves inscrits au moment de la suppression de l'activité",
        required: false,
        ...(hasSearchable ? { searchable: true } : {}),
      });
    }

    await trx('directus_fields').where({ collection: TABLE, field: 'action' }).update({ note: ACTION_NOTE });
    await trx('directus_fields').where({ collection: TABLE, field: 'cause' }).update({ note: CAUSE_NOTE });
    await trx('directus_collections').where({ collection: TABLE }).update({ note: COLLECTION_NOTE });
  });
}

export async function down(knex) {
  await knex.transaction(async (trx) => {
    await trx('directus_fields').where({ collection: TABLE, field: 'registration_count' }).delete();
    if (await trx.schema.hasColumn(TABLE, 'registration_count')) {
      await trx.schema.alterTable(TABLE, (t) => {
        t.dropColumn('registration_count');
      });
    }
    await trx.raw('DROP INDEX IF EXISTS registration_log_date_idx');
    await trx('directus_fields').where({ collection: TABLE, field: 'action' }).update({ note: OLD_ACTION_NOTE });
    await trx('directus_fields').where({ collection: TABLE, field: 'cause' }).update({ note: OLD_CAUSE_NOTE });
    await trx('directus_collections').where({ collection: TABLE }).update({ note: OLD_COLLECTION_NOTE });
  });
}

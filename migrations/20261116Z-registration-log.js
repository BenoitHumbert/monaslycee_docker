// Journal des actions MonAS Lycée (traçabilité juridique).
//
// Crée la table `registration_log`, l'enregistre dans Directus (collection et
// champs en lecture seule) et donne aux enseignants le droit de lire les
// lignes de leur lycée. Les lignes sont écrites uniquement par l'extension
// `extensions/monas-registration-log` : aucun rôle n'a le droit d'en créer,
// d'en modifier ou d'en supprimer.
//
// La table n'a AUCUNE clé étrangère : supprimer une activité, un calendrier ou
// un compte ne doit jamais effacer le journal. Les noms sont copiés au moment
// de l'action.
//
// Idempotente : peut être rejouée sans erreur.

const TABLE = 'registration_log';

// Rôles enseignant et super-enseignant du lycée (lib/1_interfaces/generic/const.dart
// de l'app). Les identifiants diffèrent entre localhost et la prod : les deux
// sont listés, seuls ceux qui existent dans la base reçoivent la permission.
const TEACHER_ROLES = [
  // Localhost
  '62f238ad-58f7-4653-8022-2c77c320dc67', // teacher
  'e8209956-39e2-4914-ad8f-eb1b6462cb40', // super_teacher
  // Production (monaslyceedirectus.bhdev.org)
  'df250ef1-9df8-48d4-9567-aafab1977f7b', // teacher
  '4ab25a1a-1dc0-4648-b376-b69e93477c7e', // super_teacher
];

// [champ, interface, display, largeur, note]
const FIELDS = [
  ['id', 'input', null, 'half', null],
  ['date_created', 'datetime', 'datetime', 'half', "Date et heure de l'action"],
  ['action', 'input', 'raw', 'half', 'registration, unregistration, invitation_sent, invitation_accepted, invitation_declined, invitation_cancelled, account_deleted'],
  ['cause', 'input', 'raw', 'half', 'Désinscription automatique : activity_deleted, sport_day_deleted, calendar_deleted, account_deleted'],
  ['school', 'input', null, 'half', null],
  ['school_name', 'input', null, 'half', null],
  ['student_id', 'input', null, 'half', null],
  ['student_last_name', 'input', null, 'half', null],
  ['student_first_name', 'input', null, 'half', null],
  ['student_year_of_birth', 'input', null, 'half', null],
  ['student_gender', 'input', null, 'half', null],
  ['student_classe', 'input', null, 'half', null],
  ['actor_id', 'input', null, 'half', "Auteur de l'action"],
  ['actor_last_name', 'input', null, 'half', null],
  ['actor_first_name', 'input', null, 'half', null],
  ['actor_role', 'input', null, 'half', 'student, teacher, super_teacher, admin, system'],
  ['activity_id', 'input', null, 'half', null],
  ['activity_title', 'input', null, 'half', null],
  ['activity_date', 'datetime', 'datetime', 'half', 'Date de la journée'],
  ['activity_category', 'input', null, 'half', 'Catégorie du calendrier'],
  ['registration_id', 'input', null, 'half', 'Identifiant de la ligne activity_directus_users'],
  ['source', 'input', null, 'half', 'mobile_app, backoffice, directus_admin, system, other'],
  ['device', 'input', null, 'half', 'Modèle et système, ou navigateur et système'],
  ['app_version', 'input', null, 'half', null],
  ['device_id', 'input', null, 'half', "Identifiant unique de l'appareil (app mobile)"],
  ['user_agent', 'input-multiline', null, 'full', 'En-tête User-Agent brut'],
];

export async function up(knex) {
  await knex.transaction(async (trx) => {
    if (!(await trx.schema.hasTable(TABLE))) {
      await trx.schema.createTable(TABLE, (t) => {
        t.increments('id').primary();
        t.timestamp('date_created', { useTz: true }).notNullable().defaultTo(trx.fn.now());
        t.string('action', 64).notNullable();
        t.string('cause', 64);
        t.uuid('school');
        t.string('school_name');
        t.uuid('student_id');
        t.string('student_last_name');
        t.string('student_first_name');
        t.integer('student_year_of_birth');
        t.string('student_gender', 32);
        t.string('student_classe', 64);
        t.uuid('actor_id');
        t.string('actor_last_name');
        t.string('actor_first_name');
        t.string('actor_role', 64);
        t.uuid('activity_id');
        t.string('activity_title');
        t.date('activity_date');
        t.string('activity_category', 64);
        t.integer('registration_id');
        t.string('source', 32);
        t.string('device');
        t.string('app_version', 64);
        t.string('device_id');
        t.text('user_agent');
      });
    }
    await trx.raw(`
      CREATE INDEX IF NOT EXISTS registration_log_school_date_idx
        ON ${TABLE} (school, date_created DESC)
    `);

    await trx.raw(
      `INSERT INTO directus_collections (collection, icon, note, sort_field, accountability, hidden, singleton)
       VALUES (?, 'history_edu', ?, NULL, NULL, false, false)
       ON CONFLICT (collection) DO NOTHING`,
      [TABLE, 'Journal des actions (traçabilité). Écrit par le serveur, en lecture seule.'],
    );

    // `directus_fields.searchable` n'existe qu'à partir de Directus 11.x récents
    // (absente en 11.3.5, version du lycée) : ne l'écrire que si elle existe.
    const hasSearchable = await trx.schema.hasColumn('directus_fields', 'searchable');
    for (const [index, [field, iface, display, width, note]] of FIELDS.entries()) {
      const exists = await trx('directus_fields').where({ collection: TABLE, field }).first();
      if (exists) continue;
      await trx('directus_fields').insert({
        collection: TABLE,
        field,
        interface: iface,
        display,
        readonly: true,
        hidden: false,
        sort: index + 1,
        width,
        note,
        required: false,
        ...(hasSearchable ? { searchable: true } : {}),
      });
    }

    // Lecture seule, limitée au lycée de l'enseignant connecté.
    const policies = await trx('directus_access')
      .distinct('policy')
      .whereIn('role', TEACHER_ROLES)
      .whereNotNull('policy');
    for (const { policy } of policies) {
      const exists = await trx('directus_permissions')
        .where({ policy, collection: TABLE, action: 'read' })
        .first();
      if (exists) continue;
      await trx('directus_permissions').insert({
        policy,
        collection: TABLE,
        action: 'read',
        permissions: JSON.stringify({ school: { _eq: '$CURRENT_USER.school' } }),
        validation: null,
        presets: null,
        fields: '*',
      });
    }
  });
}

export async function down(knex) {
  await knex.transaction(async (trx) => {
    await trx('directus_permissions').where({ collection: TABLE }).delete();
    await trx('directus_fields').where({ collection: TABLE }).delete();
    await trx('directus_collections').where({ collection: TABLE }).delete();
    await trx.schema.dropTableIfExists(TABLE);
  });
}

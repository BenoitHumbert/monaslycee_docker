# Mettre en production le journal des actions (MonAS Lycée)

Ce guide installe sur le serveur de production le journal des actions : qui inscrit ou désinscrit quel élève, qui crée ou supprime une activité, depuis quel appareil. Les lignes sont conservées 6 semaines.

Durée : environ 30 minutes. Le service est coupé moins d'une minute, pendant le redémarrage de Directus.
Moment conseillé : le soir ou le week-end.

---

## Ce qui change sur le serveur

| Élément | Rôle |
|---|---|
| `migrations/20261116Z-registration-log.js` | Crée la table `registration_log` et donne aux enseignants (teacher et super_teacher) le droit de la lire, pour leur lycée seulement. |
| `migrations/20261117Z-registration-log-activities.js` | Ajoute le nombre d'élèves inscrits et un index pour la purge. |
| `extensions/monas-registration-log/` | Le programme qui écrit le journal à chaque action. |
| `compose.yml` | Nouveau volume `./migrations:/directus/migrations`, nouveau service `cron-purger`, et healthchecks corrigés de `directus` et `caddy` (ils étaient toujours « unhealthy »). |
| `dockerfile_cron`, `scripts/cronjob`, `scripts/purge_directus_activity_secure.sh` | Purge chaque nuit à 4 h : `directus_activity` au-delà de 30 jours, `registration_log` au-delà de 42 jours. |
| Champ `allow_log_details` de `school` | Montre ou cache aux enseignants les détails de l'appareil. **À créer à la main** (étape 4). |

Les deux migrations s'appliquent **toutes seules** au démarrage de Directus.

Les absences ne sont pas journalisées : le lycée n'a pas de champ `is_absent`.

---

## Étape 0 : vérifications avant de commencer (lecture seule)

Sur le serveur, dans le dossier `monaslycee_docker` :

```bash
git branch --show-current          # attendu : prod
git status --short                 # attendu : seulement « M secrets/… » (les vrais secrets du serveur)
uname -m                           # attendu : x86_64 (cron-purger télécharge supercronic pour amd64)
grep -nE "build|image:|DB_DATABASE|DB_USER|PUBLIC_URL" compose.yml directus/Dockerfile
docker compose exec -T database psql -U directus -d directus -c "SELECT id, name FROM directus_roles;"
```

> **Secrets du serveur.** Dans git, les fichiers `secrets/*.txt` contiennent de faux secrets ; les vrais ont été écrits directement sur le serveur. C'est pourquoi `git status` les affiche comme modifiés : c'est normal, et `git pull` les conserve tant qu'aucun commit ne touche `secrets/`.
> Sur le serveur, ne lancez **jamais** `git checkout .`, `git restore`, `git reset --hard` ou `git stash` : ces commandes remettraient les faux secrets, et Directus ne pourrait plus se connecter à la base.
>
> Si `git status` affiche d'autres fichiers modifiés, arrêtez-vous et regardez-les (`git diff <fichier>`) avant de continuer.

Les identifiants des rôles doivent être ceux écrits dans `extensions/monas-registration-log/lib.js` (`ROLE_IDS`) et dans `migrations/20261116Z-registration-log.js` (`TEACHER_ROLES`) :

| Rôle | Production attendue |
|---|---|
| student | `e6d70cf8-2c2e-4d74-a427-477d7818f4c2` |
| teacher | `df250ef1-9df8-48d4-9567-aafab1977f7b` |
| super_teacher | `4ab25a1a-1dc0-4648-b376-b69e93477c7e` |

**S'ils diffèrent, arrêtez-vous** : corrigez les deux fichiers sur le Mac, commitez, puis recommencez. Si les rôles sont faux, les enseignants voient un journal vide, sans message d'erreur.

Vérifiez aussi les Flows :

```bash
docker compose exec -T database psql -U directus -d directus -c "SELECT name, status, accountability FROM directus_flows;"
```

Un Flow qui crée ou supprime des activités **en se connectant avec un compte utilisateur** serait journalisé au nom de ce compte. Les Flows sans utilisateur (suppression des comptes inactifs, par exemple) sont ignorés.

Enfin, regardez ce que la première purge va supprimer dans `directus_activity` :

```bash
docker compose exec -T database psql -U directus -d directus -c \
  "SELECT count(*) AS a_purger, min(timestamp) AS plus_ancien
     FROM directus_activity WHERE timestamp < NOW() - INTERVAL '30 days';"
```

Si cette purge n'a jamais tourné sur ce serveur, le nombre peut être élevé : la première nuit supprime toutes ces lignes, **et les révisions qui en dépendent** (`directus_revisions`). La sauvegarde de l'étape 2.2 les conserve.

---

## Étape 1 : sur le Mac, envoyer les fichiers sur GitHub

```bash
cd "$HOME/Library/Mobile Documents/com~apple~CloudDocs/Documents/Programmation/Serveurs/Docker/monaslycee_docker"
git status
```

> `data/`, `caddy/data/` et `caddy/config/` sont désormais ignorés par git. Par prudence, ajoutez quand même les fichiers un par un plutôt qu'avec `git add .`.

```bash
git switch main
git merge journal-actions
git push github main
git switch prod
git merge main
git push github prod
```

---

## Étape 2 : sur le serveur

**2.1** Notez l'état actuel :

```bash
docker compose ps
```

**2.2** Sauvegardez la base. C'est obligatoire, et cela ne coupe pas le service :

```bash
docker compose exec -T database pg_dump -U directus directus > backup_avant_journal_$(date +%Y%m%d).sql
ls -lh backup_avant_journal_*.sql
```

Le fichier doit peser plusieurs Mo. S'il fait 0 octet, arrêtez-vous.

**2.3** Récupérez les nouveaux fichiers :

```bash
git status        # doit afficher « On branch prod », et seulement secrets/ comme modifié
git pull
ls extensions/monas-registration-log migrations scripts
```

**2.4** Démarrez le tout. `--build` construit l'image de `cron-purger` :

```bash
docker compose up -d --build
```

> Utilisez bien `up -d` et **pas** `restart` : `compose.yml` a changé.

---

## Étape 3 : vérifier

**3.1** Les services tournent :

```bash
docker compose ps
```

`directus` et `cron-purger` doivent être « Up », et non « Restarting ». Après une minute environ, `directus` et `caddy` doivent afficher « (healthy) ».

**3.2** Les migrations sont appliquées, et l'extension ne signale pas d'erreur :

```bash
docker compose exec -T database psql -U directus -d directus -c \
  "SELECT version FROM directus_migrations WHERE version LIKE '2026111%';"
docker compose logs --tail 100 directus | grep -i "registration-log\|migration"
```

Attendu : deux lignes, `20261116Z` et `20261117Z`, et aucune erreur `[registration-log]`.

**3.3** La table et le droit de lecture des enseignants existent :

```bash
docker compose exec -T database psql -U directus -d directus -c \
  "SELECT count(*) AS droits FROM directus_permissions WHERE collection = 'registration_log';"
```

Attendu : `droits` = 2 (teacher et super_teacher). **0 = rôles faux** (voir l'étape 0).

**3.4** Le journal s'écrit vraiment. Dans le backoffice, connecté en enseignant, créez une activité de test, puis supprimez-la. Ensuite :

```bash
docker compose exec -T database psql -U directus -d directus -c \
  "SELECT id, date_created, action, activity_title, actor_last_name, source, device
     FROM registration_log ORDER BY id DESC LIMIT 5;"
```

Attendu : une ligne `activity_created`, puis une ligne `activity_deleted`, à votre nom, avec `source = backoffice`.

Pour retirer ces deux lignes de test tout de suite :

```bash
docker compose exec -T database psql -U directus -d directus -c \
  "DELETE FROM registration_log WHERE id IN (<id1>, <id2>);"
```

**3.5** La purge fonctionne :

```bash
docker compose exec cron-purger /usr/local/bin/purge_directus_activity_secure.sh
```

Attendu, à la fin : `registration_log : 0 ligne(s) de plus de 42 jours supprimée(s)`.

Le lendemain, vérifiez que la purge a tourné. Le conteneur est à l'heure UTC : « 4 h » correspond à 5 h à Paris en hiver et à 6 h en été.

```bash
docker compose exec cron-purger tail -5 /var/log/purge_directus_activity.log
```

---

## Étape 4 : le réglage `allow_log_details`

Ce booléen de `school` décide si les enseignants voient les **détails de l'appareil** : modèle du téléphone, système, version de l'app et identifiant.

- `false` ou vide (par défaut) : détails masqués à l'écran, dans le CSV et dans le PDF.
- `true` : détails visibles partout.

Le serveur enregistre ces détails dans tous les cas.

**4.1** Le champ existe-t-il ?

```bash
docker compose exec -T database psql -U directus -d directus -c \
  "SELECT column_name FROM information_schema.columns
    WHERE table_name = 'school' AND column_name = 'allow_log_details';"
```

**4.2** S'il n'existe pas, créez-le dans l'administration Directus : **Paramètres**, puis **Modèle de données**, puis **school**, puis **Créer un champ**. Choisissez **Interrupteur**, avec la clé `allow_log_details` et la valeur par défaut **désactivée**.

**4.3** Vérifiez que les enseignants peuvent le lire :

```bash
docker compose exec -T database psql -U directus -d directus -c \
  "SELECT pol.name, p.fields FROM directus_permissions p
     JOIN directus_policies pol ON pol.id = p.policy
    WHERE p.collection = 'school' AND p.action = 'read';"
```

Pour `teacher_role` et `super_teacher_role`, `fields` doit contenir `*` ou `allow_log_details`. Sinon, ajoutez le champ dans **Contrôle d'accès**, ligne **school**, colonne **Lecture**.

---

## En cas de problème

**Directus redémarre en boucle**

1. Lisez l'erreur : `docker compose logs --tail 50 directus`.
2. Pour couper seulement le journal :
   - mettez un `#` devant `- ./migrations:/directus/migrations` dans `compose.yml` ;
   - déplacez l'extension hors du dossier : `mkdir -p ../en_attente && mv extensions/monas-registration-log ../en_attente/` ;
   - relancez `docker compose up -d directus`.

L'app et le backoffice fonctionnent normalement sans le journal.

**La sauvegarde de l'étape 2.2** ne sert qu'en dernier recours : une restauration écrase les données saisies depuis.

---

## Après le serveur

1. **Le backoffice web** : nouvelle version avec l'écran « Journal des actions ».
2. **L'app mobile** : nouvelle version sur les stores. Tant que les élèves ne l'ont pas installée, leurs actions apparaissent avec « Modèle inconnu (ancienne version de l'app) ».

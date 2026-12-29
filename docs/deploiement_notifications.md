# Mettre en production l'envoi des notifications par le serveur (MonAS Lycée)

Directus envoie lui-même les notifications push, avec une clé Firebase qui ne quitte pas le serveur.

Coupure du service : moins d'une minute, au redémarrage de Directus.
Moment conseillé : pendant les vacances, ou le soir.

**Ordre à respecter : serveur, puis backoffice, puis app mobile.**

Connectez-vous avec `monaslyceeuser`, puis passez en `root` avec `sudo -s` : les commandes du serveur sont prévues pour `root`. Le dossier du projet appartient à `monaslyceeuser` : seul `git` est lancé à son nom.

> Dans Git, les fichiers `secrets/*.txt` contiennent de faux secrets ; les vrais ont été écrits directement sur le serveur. Sur le serveur, ne lancez **jamais** `git checkout .`, `git restore`, `git reset --hard` ou `git stash`.

---

## Ce qui change sur le serveur

| Élément | Rôle |
|---|---|
| `extensions/monas-notifications/` | Vérifie l'auteur, calcule les destinataires et envoie les push. |
| `migrations/20261228Z-server-notifications.js` | Ajoute les champs `activity` et `recipients` à `notification`, désactive le Flow « push notifications », et limite chacun à ses propres appareils. S'applique toute seule au démarrage. |
| `compose.yml` | Monte la clé Firebase dans le conteneur, en lecture seule. |
| `/etc/monas/firebase-lycee.json` | La clé. **Hors du dépôt, à déposer à la main (étape 2).** |

> **Le fichier de la clé doit exister avant l'étape 4.** Sans lui, Directus ne démarre pas.

---

## Étape 1 : contrôles avant de commencer (lecture seule)

```bash
bash <<'FIN' 2>&1 | tee /root/controle_avant_notifications.txt
cd /home/monaslyceeuser/directus/monaslycee_docker || exit 1
sql() { docker compose exec -T database psql -U directus -d directus -P pager=off -c "$1" </dev/null; }
echo "== 1. Git"
runuser -u monaslyceeuser -- env HOME=/home/monaslyceeuser git status -sb
runuser -u monaslyceeuser -- env HOME=/home/monaslyceeuser git log -1 --oneline
echo "== 2. Services et place disque"
docker compose ps --format 'table {{.Service}}\t{{.Image}}\t{{.Status}}'
df -h /home | tail -1
echo "== 3. Roles"
sql "SELECT id, name FROM directus_roles ORDER BY name;"
echo "== 4. Colonnes de notification"
sql "SELECT column_name FROM information_schema.columns WHERE table_name = 'notification' ORDER BY 1;"
echo "== 5. Droits sur device et notification"
sql "SELECT pol.name, p.collection, p.action, p.fields, p.permissions FROM directus_permissions p JOIN directus_policies pol ON pol.id = p.policy WHERE p.collection IN ('device', 'notification') ORDER BY 2, 1, 3;"
echo "== 6. Flows qui appellent Firebase"
sql "SELECT DISTINCT f.name, f.status FROM directus_flows f JOIN directus_operations o ON o.flow = f.id WHERE o.options::text LIKE '%fcm.googleapis.com%';"
FIN
```

| Contrôle | Attendu |
|---|---|
| 1. Git | branche `prod`, et seulement des fichiers `secrets/` modifiés (`directus/uploads/` non suivi est normal) |
| 2. Services | `directus`, `database` et `caddy` « Up », sans « Restarting » ; au moins 2 Go libres |
| 3. Rôles | élève `e6d70cf8…`, enseignant `df250ef1…`, super enseignant `4ab25a1a…` |
| 4. Colonnes | `topic`, `school`, `category` et `access_token` présents |
| 5. Droits | `create` sur `device` pour les trois rôles ; `*` dans `fields` pour `notification`, en `create` et en `read` |
| 6. Flows | une seule ligne, « push notifications » |

**Au moindre écart, arrêtez-vous.** Si `fields` est une liste au lieu de `*`, il faudra y ajouter `activity` et `recipients` après la migration.

---

## Étape 2 : déposer la clé sur le serveur

Utilisez une clé réservée à la production, différente de celle du Mac : chacune peut ainsi être supprimée sans toucher à l'autre.

**2.1** Google Cloud, projet du lycée : **IAM et administration > Comptes de service > `monas-notifications` > Clés > Ajouter une clé > Créer une clé > JSON**.

**2.2** Renommez le fichier téléchargé `firebase-lycee.json`, puis déposez-le avec Cyberduck dans `/home/monaslyceeuser`.

**2.3** Sur le serveur, rangez-le, puis effacez la copie :

```bash
install -d -m 700 /etc/monas &&
install -o 1000 -g 1000 -m 400 /home/monaslyceeuser/firebase-lycee.json /etc/monas/firebase-lycee.json &&
rm /home/monaslyceeuser/firebase-lycee.json
ls -ln /etc/monas/
```

Attendu : `-r--------`, propriétaire `1000`, environ 2 Ko.

**2.4** Sur le Mac, supprimez le fichier de `Téléchargements` et videz la corbeille. N'envoyez jamais ce fichier par e-mail ou messagerie.

---

## Étape 3 : sauvegarder la base

```bash
cd /home/monaslyceeuser/directus/monaslycee_docker
( umask 077; docker compose exec -T database pg_dump -U directus directus </dev/null > /root/backup_avant_notifications.sql )
ls -lh /root/backup_avant_notifications.sql
tail -5 /root/backup_avant_notifications.sql | grep "dump complete"
```

Attendu : plusieurs Mo, et la ligne `PostgreSQL database dump complete`. Sinon, arrêtez-vous.

---

## Étape 4 : mettre à jour Directus

**4.1 Sur le Mac**, juste avant la mise à jour du serveur :

```bash
cd "$HOME/Library/Mobile Documents/com~apple~CloudDocs/Documents/Programmation/Serveurs/Docker/monaslycee_docker"
git switch prod &&
git merge --ff-only notifications-serveur &&
git push github prod
```

> Envoyer seulement `compose.yml` ne suffit pas : l'extension et la migration sont lues dans le dépôt.

**4.2 Sur le serveur**, récupérez les fichiers :

```bash
cd /home/monaslyceeuser/directus/monaslycee_docker
runuser -u monaslyceeuser -- env HOME=/home/monaslyceeuser git pull --ff-only
ls extensions migrations
docker compose config -q && echo "compose.yml : OK"
test -s /etc/monas/firebase-lycee.json && echo "cle presente" || echo "ARRET : cle absente"
```

Attendu : `monas-notifications`, `20261228Z-server-notifications.js`, `compose.yml : OK` et `cle presente`.

**4.3** Relancez Directus. Utilisez bien `up -d` et pas `restart`, car `compose.yml` a changé :

```bash
docker compose up -d --no-deps directus
for i in $(seq 60); do docker compose exec -T directus wget -qO- http://127.0.0.1:8055/server/ping </dev/null 2>/dev/null | grep -q pong && echo "Directus repond" && break; sleep 2; done
```

---

## Étape 5 : vérifier

**5.1** Ce bloc n'envoie aucune notification :

```bash
bash <<'FIN'
cd /home/monaslyceeuser/directus/monaslycee_docker || exit 1
docker compose exec -T directus node --input-type=module -e "
import { FcmClient, readServiceAccount } from '/directus/extensions/monas-notifications/fcm.js';
await new FcmClient({ loadKey: () => readServiceAccount(process.env.FIREBASE_KEY_PATH) }).authorize();
console.log('Cle acceptee par Google');" </dev/null
docker compose exec -T database psql -U directus -d directus -P pager=off \
  -c "SELECT version FROM directus_migrations WHERE version = '20261228Z';" \
  -c "SELECT column_name FROM information_schema.columns WHERE table_name = 'notification' AND column_name IN ('activity', 'recipients') ORDER BY 1;" \
  -c "SELECT DISTINCT f.name, f.status FROM directus_flows f JOIN directus_operations o ON o.flow = f.id WHERE o.options::text LIKE '%fcm.googleapis.com%';" \
  -c "SELECT count(*) AS jetons_restants FROM notification WHERE access_token IS NOT NULL;" \
  -c "SELECT pol.name, p.action, p.permissions FROM directus_permissions p JOIN directus_policies pol ON pol.id = p.policy WHERE p.collection = 'device' ORDER BY 1, 2;" </dev/null
docker compose ps
docker compose logs --since 5m --no-log-prefix directus | tail -20
FIN
```

Attendu : `Cle acceptee par Google`, une ligne `20261228Z`, les deux colonnes `activity` et `recipients`, le Flow `inactive`, `0` jeton restant, et `$CURRENT_USER` sur toutes les lignes `read` de `device`.

**5.2** Le résultat doit aussi montrer une ligne `delete` sur `device` pour les trois rôles : l'app en a besoin pour retirer l'appareil à la déconnexion. S'il en manque une, ajoutez-la dans l'administration Directus : **Paramètres > Contrôle d'accès**, puis pour chacune des politiques élève, enseignant et super enseignant : ligne `device`, colonne **Supprimer**, **Utiliser les droits personnalisés**, règle `user` égal à `$CURRENT_USER`.

**5.3** Test réel, **dans un lycée de test sans vrais élèves**. L'extension n'envoie rien aux appareils de l'auteur : connectez un élève de test sur le téléphone, et l'enseignant dans le backoffice.

1. Créez une activité sur invitation et invitez uniquement cet élève.
2. Le téléphone doit recevoir l'invitation en quelques secondes.
3. Supprimez l'activité de test.

**5.4** Erreurs d'envoi éventuelles :

```bash
docker compose logs --since 15m directus | grep '\[notifications\]' || echo "aucune erreur"
```

En production, seules les erreurs sont écrites (`LOG_LEVEL: 'error'`). C'est donc la réception sur le téléphone qui fait foi.

---

## Étape 6 : le backoffice, puis l'app

Branche `notifications-serveur` dans les deux projets. Vérifiez d'abord que `const.dart` vise la production, et augmentez le numéro de version.

**6.1 Backoffice.** Compilez, contrôlez, puis publiez comme d'habitude :

```bash
flutter build web --release
grep -rl "BEGIN PRIVATE KEY" build/web || echo "aucune clé : OK"
grep -q "localhost:8057" build/web/main.dart.js && echo "ARRÊT : vise le serveur local" || echo "production : OK"
```

**6.2 App mobile.** Publiez la nouvelle version sur les stores.

**6.3** Dans le lycée de test, envoyez une notification à une catégorie, une à un groupe dont le nom contient un accent ou une apostrophe, et une depuis une activité.

**6.4** Prévenez les enseignants : ils doivent mettre l'app à jour pour envoyer des notifications.

---

## En cas de problème

| Symptôme | Cause probable |
|---|---|
| Directus ne démarre pas, `bind source path` ou `firebase-lycee.json` dans l'erreur | Clé absente ou mal nommée : reprendre l'étape 2 |
| `clé Firebase illisible (EACCES)` | Mauvais propriétaire du fichier : reprendre 2.3 |
| `Google refuse la clé Firebase` | Clé supprimée, compte désactivé, ou horloge du serveur décalée |
| `échecs Firebase (403 …)` | Rôle d'envoi manquant sur `monas-notifications` |
| Un enseignant reçoit 403 en envoyant | Rôle inconnu de l'extension, compte sans lycée, ou groupe inconnu |
| Rien n'arrive, aucune erreur | Notifications refusées sur le téléphone, appareil non enregistré, ou envoi vers l'appareil de l'auteur |

**Directus redémarre en boucle.** Lisez l'erreur avec `docker compose logs --tail 50 directus`. Si elle parle de migration, ne supprimez rien et demandez de l'aide. Sinon, retirez seulement l'extension :

```bash
mv extensions/monas-notifications ../monas-notifications_desactivee
docker compose up -d --no-deps --force-recreate directus
```

Directus fonctionne alors sans notifications.

**La sauvegarde de l'étape 3** ne sert qu'en dernier recours : la restaurer écrase les données saisies depuis. Elle contient des données d'élèves : supprimez-la après quelques jours sans problème.

---

## Remplacer la clé plus tard

1. Créez une nouvelle clé pour `monas-notifications` et refaites l'étape 2.
2. Relancez : `docker compose up -d --no-deps --force-recreate directus`.
3. Refaites le contrôle 5.1.
4. Supprimez l'ancienne clé dans Google Cloud, seulement après.

# Plugin Slack — compte rendu d'implémentation

> Branche `feat/connectors-v2`, 2026-12-10. Références : [slack.md](slack.md) (analyse),
> [socle-implementation.md](socle-implementation.md) (contrat v2 final), `docs/plugins.md` §6.
> Décision appliquée : chaque connecteur est un **plugin installable** ; le plugin officiel vit dans
> `plugins/slack/` et n'est pas compilé dans l'image.

## 1. Commits

| Commit | Contenu |
|---|---|
| `7c6e7c2` | **Socle** (séparé, rétrocompatible) : `failure()` transmis par la garde des plugins + raisons d'erreur dans `GET /roles/:id/connectors/status` et dans l'UI ; refus volontaires (`connectorRefusal: true`) non comptés comme plantages ; types SDK |
| `1c27173` | `plugins/slack/` (code, tests, README), projet Vitest `plugins`, ESLint, docs `plugins.md` §6.6/§10, exemple `slack-bridge`, CHANGELOG |
| `aa31ae5` | ce compte rendu |

### 1.1 Pourquoi un commit socle

Deux manques du contrat v2 empêchaient de faire proprement ce que demande le cahier des charges :

1. **Statut d'erreur avec message clair.** Le registre savait lire `provider.failure()` (ajouté pour
   Discord intégré), mais `guardConnectorProvider` reconstruit l'objet d'un plugin à partir de listes
   de méthodes : `failure` n'y figurait pas, donc un plugin ne pouvait **pas** expliquer son statut
   `error`. Et même pour Discord, la raison n'était exposée nulle part (ni route, ni UI).
   Correctif : `failure` ajouté aux méthodes synchrones transmises (repli `null` si elle lève),
   `connectorStatusForRole` renvoie `errors` (raisons distinctes, 3 au plus, 300 caractères), la carte
   de connexion les affiche en rouge.
2. **Refus d'un id forgé (§6.5).** La doc demandait de « throw » ; or toute exception d'un plugin est
   comptée par la garde (5 en 60 s = plugin mis en quarantaine) et l'agent ne recevait qu'un message
   générique (« plugin connector react failed »). Un agent qui répète un mauvais `thread_id` aurait
   coupé Slack pour toutes les équipes. Correctif : une erreur marquée `connectorRefusal: true`
   traverse la garde sans être comptée, avec son message (`ConnectorRefusedError`) ; l'outil MCP
   répond par exemple `CONNECTOR_SEND_FAILED: THREAD_NOT_IN_CHANNEL: …`.

Tests ajoutés : `connector-send-seam.test.ts` (failure transmis, failure qui lève, refus non compté vs
plantage compté), `connectors-v2-spawner.test.ts` (raisons dans le statut du rôle),
`ConnectorListEditor.test.tsx` (bandeau d'erreur).

## 2. Ce qui est fait

### Structure

```
plugins/slack/
  plugin.json      type `slack` (appToken, botToken : password ; channelId), capacité `connectors`,
                   config plugin : ackReaction (défaut oui), catchUpLimit (défaut 50, 1–200)
  package.json     @slack/socket-mode ^3.2.0, @slack/web-api ^8.7.0, undici ^8 ; devDep @swarm-os/plugin-sdk
  index.js         activation : import dynamique des SDK, adaptateur de logs, fabriques injectées
  lib/util.js      ids, refus, délais, caches bornés, erreur Slack → raison claire
  lib/format.js    Markdown → mrkdwn, rendu entrant, emojis, Block Kit (cartes, notifications)
  lib/app.js       SlackApp : UNE socket par app token, routage, approbations, rattrapage, chien de garde
  lib/pool.js      SlackAppPool : Map<appToken, SlackApp>, compte de références
  lib/provider.js  SlackConnectorProvider (contrat v2)
  test/            6 fichiers Vitest, SDK simulés
  README.md        installation, app Slack (manifest), configuration, dépannage (français)
```

JavaScript ESM sans build, typé par JSDoc. Les SDK Slack ne sont chargés qu'à l'activation, via des
fabriques injectées (`createSocket`, `createWeb`) : les tests n'en ont pas besoin et `pnpm test` tourne
sans rien installer sous `plugins/`. Un `node_modules` absent fait échouer l'activation avec un message
explicite.

### Fonctionnalités (cahier des charges)

1. **Type `slack`** : `appToken`, `botToken`, `channelId` ; l'alias `channel` (rôles `slack-bridge`)
   est accepté en lecture. Accès, inbound, notify et approvals ne sont **pas** dupliqués : ce sont
   les champs communs gérés par l'hôte. Le préfixe des jetons (`xapp-`, `xoxb-`) et la forme de l'id
   de canal sont vérifiés : une connexion mal configurée est liée en `error` avec la raison, sans
   lever d'exception (une exception compterait comme plantage).
2. **Pool par app token** : `SlackAppPool` crée une `SlackApp` (une `SocketModeClient`) par app token ;
   chaque connexion (`orchId:connectorId`) y est rattachée ; la socket s'arrête avec la dernière
   connexion. Routage par canal (`byChannel`), et **fan-out** à toutes les connexions du canal.
   Démarrage partagé (`startPromise`) : deux abonnements simultanés n'ouvrent qu'une socket.
   Un client Web par bot token, `auth.test` une seule fois par jeton.
3. **Entrant** : `message` et `app_mention` (dédoublonnés par `canal:ts`, et par `event_id` pour les
   renvois de Slack), ack de chaque enveloppe en premier. Ignorés : bot lui-même, `bot_id`, `app_id`,
   `bot_profile`, `hidden`, et tous les sous-types sauf `file_share`, `thread_broadcast`, `me_message`.
   Rejet précoce par `isAuthorAllowed` avant tout `users.info`. `authorId` = id Slack `U…`/`W…` ;
   nom via `users.info` (cache 1 h, repli sur l'id). Origine : `messageId` = `ts`, `threadId` =
   `thread_ts`. Pièces jointes : nom, type, taille, `url_private` dans le texte et dans `attachments`,
   jamais de jeton. ⏳ (`hourglass_flowing_sand`) une seule fois, seulement si l'hôte a livré.
   Rendu : `<@U…>` → `@nom`, `<#C…|x>` → `#x`, `<url|label>` → `label (url)`, entités décodées,
   shortcodes courants → Unicode (« :white_check_mark: » décide une approbation par réponse).
4. **Sortant** : `send` (mrkdwn, `thread_ts`, `unfurl_*: false`), `react` (⏳ 👀 🔄 🙏 🎉 → noms
   Slack, `already_reacted` = succès), `createThread` (réponse sous `fromMessageId`, ou nouveau message
   racine dont le `ts` devient le fil). Découpage par l'hôte à `maxMessageLength: 3900`.
   Mentions : `&`, `<`, `>` échappés partout, donc `<!channel>`, `<!here>`, `<!everyone>`,
   `<!subteam^…>` ne pingent jamais ; `@here` écrit en clair reçoit une espace de largeur nulle ; seuls
   `<@U…>` et `<#C…>` passent. **Validation des ids** : un `thread_id`, `reply_to` ou `message_id`
   doit être un `ts` du canal lié (cache des `ts` vus, sinon `conversations.replies` sur le canal) ;
   sinon refus `THREAD_NOT_IN_CHANNEL` / `MESSAGE_NOT_IN_CHANNEL`. `reply_to` répond dans le fil du
   message visé. Une erreur Slack devient un refus lisible (`SLACK_NOT_IN_CHANNEL: …`) et marque la
   connexion en erreur quand elle est cassée.
5. **Notifications** : pièce jointe colorée (barre de couleur comme l'embed Discord) contenant des
   blocs : titre, message, champs (équipe, session, statut, code de sortie, raison, catégorie, budget).
   Après le détachement de l'équipe (`orchestrator.ended`), la config du `binding` est utilisée.
   `false` si rien n'est livré (l'hôte se replie).
6. **Approbations** :
   - carte Block Kit : texte de l'hôte converti en mrkdwn (section ≤ 2 900 caractères), boutons
     `swarm_approval:approve` (primary), `approve_always`, `deny` (danger), `value` = approvalId,
     ligne de contexte avec le repli (réactions, réponse dans le fil) ;
   - `socket.on('interactive')` : **ack immédiat**, puis `tryResolveApproval({ via: 'button',
     approvalId, messageId, actionId, authorId, authorName })` ; liste blanche et corrélation faites par
     le résolveur de l'hôte ; cliqueur refusé → message éphémère ; carte inconnue → éphémère ;
   - repli : `reaction_added` ✅ ♾️ ❌ (`white_check_mark`, `infinity`, `x`) et réponse dans le fil de la
     carte (une réponse consommée ne va jamais au lead ; confirmation postée dans le fil) ;
   - règlement : `chat.update` remplace les boutons par « ✅ Approuvé par X », « ❌ Refusé par X » ou
     « ♾️ Approuvé (ne plus demander) par X » ; une 2ᵉ décision → éphémère « déjà traitée » ;
     `settleApproval` (décidé ailleurs) remplace aussi les boutons, par le texte de l'hôte ;
   - `render: 'none'` (connexion `inbound: false`) : carte informative, sans bouton.
7. **Fiabilité** : statut `connecting` / `ready` / `error` combinant la socket et les vérifications de la
   connexion (`auth.test`, `conversations.info`, `is_member`, archivé) ; `failure()` donne la raison
   (jeton invalide ou révoqué, mauvais type de jeton, scope manquant nommé, bot absent du canal, canal
   introuvable, réseau). Erreur corrigible (scope ajouté, bot invité) revérifiée toutes les 5 min, et
   tout de suite quand le bot rejoint le canal (`channel_join` de notre bot). Démarrage en échec :
   jeton invalide → pas de nouvelle tentative ; sinon backoff 5 s → 5 min. **Chien de garde** (30 s) :
   la reconnexion du SDK peut abandonner sur une erreur réseau (rejet non géré dans le SDK) ; non
   connecté depuis 90 s et rien en cours → nouveau `start()`. Rate limits : `WebClient` attend
   `Retry-After` (`rejectRateLimitedCalls: false`, 2 relances) ; `apps.connections.open` limité à
   3 relances. **Rattrapage** : à chaque `connected` qui suit une perte de connexion,
   `conversations.history` depuis le dernier `ts` vu de chaque connexion (initialisé à l'abonnement),
   borné par `catchUpLimit`, rejoué dans l'ordre par le même pipeline (doublons éliminés). Chaque
   gestionnaire est dans un try/catch ; appels Slack bornés à 20 s ; aucun `throw` vers le SDK ni
   l'hôte, hors refus volontaires.
8. **Tester** : `auth.test` (bot token), `apps.connections.open` (app token, voir écart 1),
   `conversations.info` et appartenance → `OK — bot @swarm-os · workspace acme · #ops`, ou la raison.
9. **README.md** en français : installation (git + subdir, `.tgz`, dossier + scan), manifest,
   xapp + `connections:write`, installation, `/invite`, id du canal, configuration et liste blanche,
   utilisation, réglages, dépannage, limites.
10. **Tests** : voir §4. `plugins/vitest.config.ts` ajouté aux projets de la racine.
11. **Docs** : `docs/plugins.md` §6.3 (`failure`), §6.5 (refus), §6.6 et §10 (`plugins/slack`),
    `CONTRIBUTING.md`, description de `slack-bridge` (exemple v1 minimal, renvoie vers `plugins/slack`),
    CHANGELOG « Unreleased ».

### Manifest final

Identique au manifest validé par l'analyse (aucun scope ajouté) :
`chat:write, channels:history, groups:history, channels:read, groups:read, app_mentions:read,
reactions:write, reactions:read, users:read, files:read` ; événements `message.channels,
message.groups, app_mention, reaction_added` ; interactivité activée ; Socket Mode ; pas de rotation
de jetons. App token : `connections:write`. Pas de `files:write` (aucun envoi de fichier).

## 3. Écarts et décisions

1. **« auth.test sur les deux tokens »** : un app-level token n'est accepté que par
   `apps.connections.*` et `apps.manifest.*` (et `apps.event.authorizations.list`). Le bouton Tester
   vérifie donc l'app token par `apps.connections.open`, qui prouve aussi le scope `connections:write`.
   L'URL renvoyée (à usage unique) n'est jamais ouverte. Tier 1 : environ un appel par minute.
2. **Socle modifié** (commit séparé, §1.1) : `failure()` et refus non comptés.
3. **Dépendance `undici` déclarée, en `^7.16.0`** (révisé, §6) : c'est une *peer dependency*
   obligatoire de `@slack/socket-mode` 3.x (plage `^7 || ^8`). undici 7 couvre tout Node ≥ 22, comme
   l'hôte ; undici 8 exigerait Node ≥ 22.19. `engines` du plugin : `>=22`.
4. **Pas d'outil MCP propre au plugin** : les outils génériques `connector.*` couvrent tout ;
   `slack.fetch_file` (téléchargement d'une pièce jointe avec le bot token) reste à faire si besoin.
5. **Slack Connect** : pas de filtre `user_team` spécifique ; la liste blanche (ids `U…`) suffit, sauf
   en `allowAll` (déconseillé dans le README).
6. **Rattrapage** limité à l'historique du canal (messages racine et réponses diffusées) ; une réponse
   dans un ancien fil pendant la coupure n'est pas rattrapée ; aucun rattrapage après redémarrage du
   serveur (le dernier `ts` vu est en mémoire, pour ne jamais rejouer d'anciens messages à une équipe
   neuve).
7. **Type `slack` partagé avec l'exemple `slack-bridge`** : l'exemple garde son type pour ne pas rendre
   orphelines les connexions existantes. Un seul des deux peut être activé : le second est refusé en
   422 depuis `ccf717d` (§6). Avant ce correctif, le second prenait le type sans rien dire. Le plugin
   officiel lit le champ `channel` des anciennes connexions.
8. **Texte de règlement après rechargement du plugin** : l'en-tête de la carte est gardé en mémoire ;
   après un rechargement, une carte encore ouverte est réglée avec un en-tête générique.
9. **Même app, plusieurs workspaces** : acceptée, un bot token par workspace, routage par **id de
   canal** (§7, N1 : un canal Slack Connect partagé garde un seul id). Un bot token d'une **autre**
   app que l'app token est refusé (§6, I4). Enterprise Grid : non testé.

## 4. Tests

| Fichier | Couvre |
|---|---|
| `test/pool.test.js` | 2 connexions même app token / 2 canaux → 1 socket, routage par canal ; 2 app tokens → 2 sockets ; fan-out même canal + ⏳ une fois ; unsubscribe libère la référence, la dernière arrête la socket, réouverture ; ré-abonnement sans fuite ; changement de token ; stopAll ; abonnements simultanés → 1 start |
| `test/inbound.test.js` | authorId, nom résolu, ts ; cache users.info ; fils ; garde anti-boucle (bot, bot_id, app_id, bot_profile, sous-types, hidden) ; file_share sans jeton ; message + app_mention + renvoi dédoublonnés ; ack systématique ; rejet précoce ; ⏳ seulement si livré / désactivable ; échecs users.info / ⏳ / push contenus ; rendu du balisage |
| `test/outbound.test.js` | mrkdwn + mentions neutralisées ; fil ; reply_to → fil racine ; refus `THREAD_NOT_IN_CHANNEL` (id de canal, texte, autre canal) ; connexion non liée → null ; erreur Slack → refus clair + connexion en erreur ; emojis ; `MESSAGE_NOT_IN_CHANNEL` ; already_reacted ; createThread (ancré, libre) ; notify (vivant, après détachement, échec → false) |
| `test/approvals.test.js` | carte Block Kit (3 boutons, value, styles, contexte) ; carte informative ; boutons → résolveur, ack, « Approuvé par X » ; refus/approve_always ; cliqueur hors liste → éphémère ; 2ᵉ clic → « déjà traitée » ; carte inconnue ; payloads étrangers ; réactions (bot ignoré, emoji non décisionnel ignoré) ; réponse dans le fil (consommée, confirmée, pas transmise au lead) ; réponse non décisionnelle transmise ; settleApproval |
| `test/status.test.js` | ready ; app token invalide (pas de tempête de relances) ; bot token invalide ; scope manquant nommé ; bot absent du canal puis rétabli par `channel_join` ; config invalide sans exception + alias `channel` ; erreur réseau → « retrying » puis connexion ; chien de garde ; rattrapage (borné, ordonné, sans doublon, bots filtrés) ; pas de rattrapage au 1ᵉʳ `connected` ; échec de `history` contenu ; Tester (ok et chaque cause) |
| `test/format.test.js` | conversions mrkdwn, échappement et mentions, code et tableaux, rendu entrant, emojis, ligne de décision, plafonds Block Kit, notifications, fichiers, comparaison de `ts`, raisons d'erreur |

### 4.1 Exécution

- `pnpm typecheck` (via `corepack pnpm -r run typecheck`) : OK (server, web, plugin-sdk).
  JSDoc du plugin vérifié à part avec `tsc --checkJs` (tsconfig jetable, types réels des SDK Slack) :
  0 erreur.
- `pnpm lint` : 0 erreur, les 8 avertissements de référence (`react-hooks/exhaustive-deps`).
- Projet `plugins` : 6 fichiers, 76 tests verts.
- Suites serveur des connecteurs et web : voir §4.2.
- **Installation réelle** (méthode « dir », serveur local sur un répertoire de données temporaire) :
  scan → plugin `disabled` ; enable (`connectors`) → `installing` puis `enabled`, `node_modules`
  installé (`@slack/socket-mode`, `@slack/web-api`, `undici`…) ; `GET /connector-types` liste `slack`
  (apiVersion 2, schéma, `canValidate`) ; « Tester » avec des jetons factices →
  `Slack: the bot token is invalid (invalid_auth)` (vrai appel à l'API Slack) ; rôle avec deux
  connexions Slack factices + équipe → `GET /roles/:id/connectors/status` :
  `error` « Slack: the bot token is invalid (invalid_auth) » et `error` « Slack: the app token must
  start with xapp- … » ; log `slack.socket_start_failed` « the app token is invalid (invalid_auth) » ;
  désactivation puis réactivation du plugin : connexions `unbound` puis re-liées en `error` ; aucun
  plantage, aucun `unhandledRejection`, serveur sain. Deux contournements propres à Windows, **hors
  plugin** : `npm.exe` de test (l'hôte lance `execFile('npm')` sans shell, ce qui échoue sous Windows :
  `spawn npm ENOENT`, échec déjà présent dans la référence `plugins-installer`) et faux binaire
  `claude` (pour qu'un lead « tourne » sans lancer d'agent). Tous les processus ont été arrêtés.

### 4.2 Suites serveur et web (lots `--maxWorkers=2`)

| Lot | Résultat |
|---|---|
| `plugins` + `examples` | plugins : 6 fichiers, 76 tests verts. examples : 4 fichiers en échec, tous de référence (Windows : `gemini-api` `paths` 13, `model-lists` 1, `tools` 1 ; `novelai` `paths` 12) |
| serveur `modules/{plugins,discord,roles,approvals,notify,mcp,spawner}` | 42 fichiers, 486 verts, 1 échec de référence (`codegraph-tools`, chemins Windows) |
| serveur intégration `connectors*`, `connectors-v2-*`, `roles*`, `plugins*` | 11 fichiers, 102 verts, 4 échecs de référence (`plugins-installer`, `spawn npm ENOENT`) |
| web `ConnectorListEditor`, `RoleDialog` | 2 fichiers, 36 verts |

Aucun `vitest run` global ; aucun processus laissé actif.

## 5. Plan de test manuel avec de vrais jetons

Prérequis : un workspace Slack de test, l'app créée avec le manifest du README, `xapp-` et `xoxb-`, un
canal public `#swarm-test` et un canal privé `#swarm-priv` où le bot est invité, l'id `U…` de deux
comptes (A autorisé, B non autorisé).

1. **Installation** : méthode git (`subdir: plugins/slack`) une fois la branche publiée, ou
   dossier + scan. Enable → `INSTALLING` → `ENABLED`. *Connector types* montre « Slack (Socket Mode) ».
2. **Tester** : sans `/invite` → « not a member … /invite » ; après `/invite` → `OK — bot @swarm-os ·
   workspace … · #swarm-test`. App token erroné → « the app token is invalid ».
3. **Connexion + liste blanche** : rôle avec une connexion Slack (`#swarm-test`), liste = id de A.
   Lancer une équipe. Statut `ready`. Log `slack.socket_connected`.
4. **Entrant** : A écrit → ⏳ sur le message ; `team.read_inbox` : `source.kind = 'slack'`,
   `author_id = U…(A)`, `message_id = ts`. A répond dans un fil → `thread_id = thread_ts`. A mentionne
   `@swarm-os` → reçu une seule fois. B écrit → pas de ⏳, rien dans l'inbox (log
   `slack.author_not_allowed`). Un fichier → listé avec son lien `url_private`.
5. **Sortant** : le lead appelle `connector.send` avec du Markdown (`**gras**`, liste, bloc de code,
   lien, `<!channel>`, `@here`) → rendu mrkdwn, **aucune notification de canal**.
   `connector.send({ thread_id })` → dans le fil. `thread_id` = un `ts` de `#swarm-priv` →
   `THREAD_NOT_IN_CHANNEL`. `connector.react` 👀 → réaction `:eyes:`.
   `connector.create_thread({ name, from_message_id })` → message 🧵 dans le fil.
   Message long (> 3 900) → plusieurs messages, blocs de code fermés.
6. **Pool** : deux rôles (ou deux connexions d'un rôle) sur `#swarm-test` et `#swarm-priv` avec le
   **même** app token, deux équipes → un seul `slack.socket_connected`. Chaque canal arrive à la bonne
   équipe, et **tous** les messages arrivent (aucun « un sur deux »). Deux connexions sur le même
   canal → les deux leads reçoivent le message. Arrêter une équipe : l'autre continue ; arrêter la
   dernière → log `slack.pool.app_stopping_last_unsubscribed`.
7. **Approbations** : session en mode `default` qui demande une permission → carte avec 3 boutons.
   B clique → message éphémère de refus, carte inchangée. A clique *Approuver* → boutons remplacés
   par « ✅ Approuvé par A », la session continue. Nouvelle demande : A réagit ❌ → « ❌ Refusé par A ».
   Nouvelle demande : A répond `oui` dans le fil → confirmation dans le fil, carte réglée, rien dans
   l'inbox du lead. Nouvelle demande décidée depuis le web → la carte Slack affiche « ✔️ Approbation
   approuvée … ». Connexion `inbound` décochée → carte informative sans bouton.
8. **Notifications** : arrêter l'équipe → « ■ Équipe terminée » (barre verte si arrêt propre) ;
   session en attente → « ⏸ Session en attente ».
9. **Fiabilité** : couper le réseau 2 minutes pendant qu'A écrit 3 messages → à la reconnexion, log
   `slack.catch_up` (count 3) et les 3 messages arrivent dans l'ordre, une seule fois. Retirer le bot
   du canal (`/kick`) puis envoyer depuis le lead → `SLACK_NOT_IN_CHANNEL`, statut `error` avec
   « /invite » ; `/invite @swarm-os` → `ready` sans redémarrage. Retirer `channels:read` puis réinstaller
   l'app → au prochain abonnement, statut `error` « missing scope channels:read » ; remettre le scope
   et réinstaller → `ready` en 5 min au plus. Sans `users:read`, les messages arrivent toujours (nom =
   id).
10. **Désactivation** : désactiver le plugin → connexions `unbound`, la socket est fermée (plus de
    `slack.socket_connected` actif) ; réactiver → reliées à chaud.

## 6. Correctifs après relecture et vérification (2026-12-10)

Rapports : relecture du plugin et du socle `7c6e7c2` (I1–I6, M1–M11), vérification
installation/Docker (conflit de type `slack`). Les tests de reproduction du relecteur sont devenus
`plugins/slack/test/review.test.js` (21 tests).

| Point | Correctif | Commit | Tests |
|---|---|---|---|
| **Socle M7** | refus `connectorRefusal` honoré seulement pour `send` / `react` / `createThread` ; message transmis à l'agent borné à 500 caractères ; un `failure()` qui ne renvoie pas une chaîne est ignoré (registre et route de statut) | `b6a062f` | `connector-send-seam.test.ts` |
| **Conflit de type** (vérification) | le registre garde le plugin propriétaire d'un type ; un AUTRE plugin qui déclare ce type lève `ConnectorTypeConflictError` → activation refusée en 422, `last_error` nomme le propriétaire, qui garde son type ; le même plugin peut se ré-enregistrer (rechargement) | `ccf717d` | `connector-registry.test.ts`, `connectors.test.ts` (les deux ordres d'activation) |
| **I6 (socle)** | décision par bouton ou réaction : le `messageId` fourni doit être une carte de CETTE connexion | `c388587` | `channel-approvals.test.ts` |
| **I1** | fenêtres de rattrapage figées dans `onConnected()` avant tout événement, connexions rattrapées en parallèle | `c3ad478` | `review.test.js` |
| **I2** | rattrapage aussi à la première connexion qui suit des démarrages en échec, depuis l'abonnement | `c3ad478` | `review.test.js` |
| **M1** | avertissement `slack.catch_up_truncated` quand `catchUpLimit` est atteint (ou `has_more`) ; plus de rattrapage sur un simple rafraîchissement : la perte est détectée sur `close` de la websocket ACTIVE, pas sur `reconnecting` | `c3ad478` | `review.test.js`, `status.test.js` |
| **I3** | `missing_scope` / `no_permission` sur un appel facultatif → refus qui nomme le scope, journalisé une fois ; seules les erreurs de jeton et de canal mettent la connexion en `error` | `c3ad478` | `review.test.js` |
| **I4** | pool indexé par l'id d'app lu dans le jeton `xapp-<n>-<APP_ID>-…` (repli : par jeton) ; deux jetons d'une app = une socket, qui passe à l'autre jeton si le sien est retiré ou rejeté ; bot token d'une autre app (`bots.info`, scope `users:read` ; contrôle sauté sans ce scope) → statut `error` et « Tester » : « the bot token and the app token do not belong to the same Slack app » ; même app sur deux workspaces → routage par `team_id` + canal | `c3ad478` | `review.test.js` |
| **I5** | `stopped` testé AVANT `ack()` (événements et clics) : Slack relivre | `c3ad478` | `review.test.js` |
| **I6 (plugin)** | la connexion qui a posté la carte (`rec.cards`) est essayée en premier (boutons, réactions, réponses) | `c3ad478` | `review.test.js` |
| **M2** | une réponse consommée comme décision n'atteint aucune inbox, par aucune connexion | `c3ad478` | `review.test.js` |
| **M3** | réactions de bots ignorées (`users.info` `is_bot`, en cache ; notre bot aussi) | `c3ad478` | `review.test.js` |
| **M4** | découpage APRÈS conversion mrkdwn (≤ 4 000 caractères réels, blocs de code fermés et rouverts, jamais d'entité ni de `<…>` coupé) ; troncature des cartes et notifications sans casser une entité ni laisser un bloc de code ouvert | `c3ad478` | `review.test.js` |
| **M5** | `chat.postMessage` passe par un client sans relance (`retries: 0`, `rejectRateLimitedCalls: true`) : pas de doublon après un délai local ; un 429 répond « rate limited, retry in N s » | `c3ad478` | `review.test.js` |
| **M6** | état `stopped` du fournisseur : aucun abonnement n'ouvre de socket après `stopAll`, y compris pendant un ré-abonnement | `c3ad478` | `review.test.js` |
| **M10** | clé de dédoublonnage des réactions incluant `event_ts` (une réaction retirée puis remise compte) | `c3ad478` | — |
| **M11** | `parseConfig` ne renvoie plus la valeur saisie | `c3ad478` | `review.test.js` |
| **M8** | `undici` `^7.16.0`, `engines.node >= 22` (choix documenté dans le README) | `c3ad478` | vérifié avec le vrai SDK + undici 7.30.5 : activation, `invalid_auth` clair sur les deux jetons |

Non traité : M9 (« Tester » appelle `apps.connections.open`, Tier 1) : conservé tel quel, c'est le
seul appel qui valide un app token. Sous 429, le test peut encore finir en « timed out ».

Décision : les messages d'état restent en anglais comme le reste de l'UI des connexions (« the bot
token and the app token do not belong to the same Slack app »).

### 6.1 Tests après correctifs

- `pnpm typecheck` : OK. `pnpm lint` : 0 erreur, 8 avertissements de référence. JSDoc du plugin
  (`tsc --checkJs`) : 0 erreur.
- `plugins` : 7 fichiers, 97 tests verts.
- Serveur `modules/{plugins,discord,roles,approvals,notify,mcp,spawner}` : 42 fichiers, 490 verts,
  1 échec de référence (`codegraph-tools`).
- Serveur intégration `connectors*`, `connectors-v2-*`, `roles*`, `plugins*` : 11 fichiers, 104 verts,
  4 échecs de référence (`plugins-installer`, `spawn npm ENOENT`).
- Web `ConnectorListEditor`, `RoleDialog` : 36 verts.
- Lots `--maxWorkers=2`, aucun processus laissé actif.

## 7. Correctifs de la 2ᵉ revue (2026-12-10)

Rapports : re-relecture (N1–N4), 2ᵉ vérification (Docker 28/28, conflit 422 dans les deux ordres,
undici 7.30.5). Le repro R9 est devenu un test du dépôt.

| Point | Correctif | Commit | Tests |
|---|---|---|---|
| **N1** (moyen) | routage par **id de canal** uniquement : toutes les connexions liées au canal reçoivent le message, une fois (clé `msg:canal:ts`). L'installation qui a reçu l'événement (`authorizations`, `context_team_id`, `team_id`, `enterprise_id`, et `team.id` / `user.team_id` pour l'interactif) sert seulement à ORDONNER les connexions : son bot résout les noms et pose ⏳. Plus aucune dépendance au `team_id` d'`auth.test`. Enterprise Grid documenté comme non testé | `359fd58` | `review.test.js` (canal Slack Connect lié depuis deux workspaces ; Grid avec l'hypothèse « bot E…, enveloppe T… » ; deux workspaces sur deux canaux) |
| **N3** | plugin : un texte découpé en plusieurs messages Slack qui échoue au milieu → refus `SLACK_PARTIAL_SEND` avec le nombre de parties postées, leurs `ts` et le début du texte non posté (≤ 500 caractères) ; hôte : `connector.send` fait de même pour ses propres morceaux (`n/m chunk(s) already posted (message ids …)`, début du reste) ; la description de l'outil dit de ne renvoyer que la suite | `359fd58` (plugin), `94cc033` (socle) | `review.test.js`, `connector-tools.test.ts` |
| **App token nommé** | statut et « Tester » donnent les DEUX raisons quand les deux jetons échouent (« bot token … · app token … »), avec un indice quand le `xapp-` n'a pas la forme `xapp-<n>-A…-<n>-<secret>` ; un jeton aux caractères ou à la longueur inattendus est refusé localement, en nommant le jeton, sans l'écho de sa valeur | `359fd58` | `review.test.js`, `status.test.js` |
| **N2, N4** | documentés dans le README (limites connues), sans code | `359fd58` | — |
| **Doc socle** | `plugins.md` §6.3 : un bouton ou une réaction qui porte `approvalId` ET `messageId` doit nommer une carte de la connexion ; envoi découpé partiel | `94cc033` | — |
| **Alias `channel`** | README : valable pour les connexions existantes ; une connexion nouvelle ou éditée doit renseigner `channelId` (le schéma l'exige) | `359fd58` | — |

Non traité (non demandé) : relance d'un 429 à `Retry-After` court sur le client d'envoi (N3,
suggestion). Le choix « aucune relance automatique d'un envoi » est gardé et documenté.

### 7.1 Tests après la 2ᵉ revue

- `pnpm typecheck` : OK. `pnpm lint` : 0 erreur, 8 avertissements de référence. JSDoc du plugin
  (`tsc --checkJs`) : 0 erreur.
- `plugins` : 7 fichiers, 103 tests verts.
- Serveur `modules/{plugins,discord,roles,approvals,notify,mcp,spawner}` : 42 fichiers, 491 verts,
  1 échec de référence (`codegraph-tools`).
- **Intégration serveur complète** (`packages/server/test/integration`, `--maxWorkers=1`, lancée depuis
  Git Bash) : 25 fichiers, 284 tests, 278 verts, 6 échecs **identiques à la référence** : `crons` 1,
  `providers` 1, `plugins-installer` 4. Lancé depuis PowerShell, `crons` échoue 9 fois (code de sortie
  127 des scripts de test, faute de `bash`/`env` sur le PATH de ce shell) : c'est l'environnement, pas
  le code. Depuis Git Bash, on retrouve l'unique échec de référence.
- Aucun processus laissé actif.

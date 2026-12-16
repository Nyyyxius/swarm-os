# Plugin Google Chat — compte rendu d'implémentation

> Branche `feat/google-chat` (depuis `develop` @ 8e7395b), 2026-12-14. Références :
> [google_chat.md](google_chat.md) (analyse), [slack-implementation.md](slack-implementation.md)
> (modèle suivi), `docs/plugins.md` §6 (contrat v2). Décision appliquée : chaque connecteur est un
> **plugin installable** ; le plugin officiel vit dans `plugins/google-chat/` et n'est pas compilé
> dans l'image.

## 1. Ce qui est fait

### Structure

```
plugins/google-chat/
  plugin.json      type `google_chat` (serviceAccountJson : password ; subscription ; space),
                   capacité `connectors`, config plugin : maxBacklogMinutes (défaut 60, 0–10080),
                   unknownUserNotice (défaut oui)
  package.json     @google-cloud/pubsub ^6.5.0, google-auth-library ^11.4.0 ; devDep @swarm-os/plugin-sdk
  index.js         activation : import dynamique des SDK, fabriques injectées (Chat, abonnement, contrôle)
  lib/util.js      parsing (clé SA, abonnement, espace), ids, refus, délais, caches, erreur Google → raison
  lib/chat.js      client REST Chat minimal sur `JWT.request` (5 appels, noms validés, relances sûres)
  lib/format.js    Markdown → texte Chat, découpage, HTML de carte, cartes v2 (approbation, notification)
  lib/events.js    enveloppes Chat classique et add-on Workspace → un événement normalisé
  lib/pull.js      ChatPull : UN flux Pub/Sub par abonnement, routage par espace, approbations
  lib/pool.js      ChatPullPool : Map<abonnement, ChatPull>, compte de références
  lib/provider.js  GoogleChatConnectorProvider (contrat v2)
  test/            8 fichiers Vitest, SDK simulés
  README.md        installation, préparation Google Cloud, configuration, dépannage (français)
```

JavaScript ESM sans build, typé par JSDoc, même organisation que `plugins/slack/`. Les SDK Google
ne sont chargés qu'à l'activation, via des fabriques injectées (`createChat`, `openSubscription`,
`checkSubscription`) : `pnpm test` tourne sans rien installer sous `plugins/`.

### Fonctionnalités

1. **Type `google_chat`** : clé du compte de service (JSON collé, ou en base64 ; un `\\n` doublé est
   réparé), nom complet de l'abonnement Pub/Sub, espace (`spaces/…`, id nu ou URL Chat). Une config
   invalide est liée en `error` avec la raison, sans exception ni écho de la valeur.
2. **Pool par abonnement** : un seul `ChatPull` (un seul *streaming pull*) par abonnement, partagé
   par toutes les connexions ; routage par espace et **fan-out** à toutes les connexions de
   l'espace ; démarrage partagé (`startPromise`) ; arrêt avec la dernière connexion. Un client Chat
   par clé (`client_email#private_key_id`), jeton d'accès vérifié une fois par clé.
3. **Entrant** : chaque message Pub/Sub est acquitté d'abord (`nack` si le plugin s'arrête),
   dédoublonné par id Pub/Sub et par nom de message (livraison « au moins une fois »), ignoré s'il
   est plus vieux que `maxBacklogMinutes`. Événements : `MESSAGE` / `APP_COMMAND`, `CARD_CLICKED`,
   `ADDED_TO_SPACE` (re-vérifie les connexions de l'espace ; espace non lié → message donnant l'id
   de l'espace ; ajout par @mention → le message est aussi livré), `REMOVED_FROM_SPACE` (connexion
   en `error`). Ignorés : auteurs `BOT`, auteurs sans id numérique, espaces non liés, JSON
   invalide. Texte : `argumentText` (sans la mention de l'app), repli sur `text`. `authorId` = le
   nombre de `users/<id>`, `messageId` = `spaces/…/messages/…`, `threadId` = `spaces/…/threads/…`
   **seulement** pour une réponse dans un fil (`threadReply`). Pièces jointes : nom, type, lien
   Drive ou Chat, jamais téléchargées.
4. **Liste blanche** : rejet précoce par `isAuthorAllowed`. Un auteur refusé reçoit, au plus toutes
   les 6 h par espace, un **message privé** (`privateMessageViewer` ; message normal en DM) qui
   donne son id Google : c'est l'id à saisir dans la liste, introuvable autrement pour un
   opérateur. Désactivable (`unknownUserNotice`).
5. **Sortant** : `send` (texte converti, `requestId` par message, `REPLY_MESSAGE_OR_FAIL` dans un
   fil), `createThread` (dans le fil d'un message, ou nouveau fil par `threadKey`). Découpage par
   l'hôte à 3 900, puis par le plugin à 4 000 après conversion ; échec au milieu →
   `GCHAT_PARTIAL_SEND`. **Validation des ids** : `threadId` doit être un fil de l'espace lié,
   `replyTo` / `fromMessageId` un message de l'espace lié (cache des messages vus, sinon
   `messages.get`) ; sinon refus `THREAD_NOT_IN_SPACE` / `MESSAGE_NOT_IN_SPACE`. Un 404 de Chat sur
   un fil donne aussi `THREAD_NOT_IN_SPACE` sans casser la connexion. Mentions : tout balisage
   `<users/…>` ou `<schéma:…>` écrit par l'agent reçoit une espace de largeur nulle (`<users/all>`
   ne notifie jamais personne) ; seule la mention d'**un** utilisateur `<users/123…>` passe.
6. **Notifications** : carte v2 (en-tête, ligne de titre colorée, message, un `decoratedText` par
   champ), `fallbackText` pour les notifications mobiles. Après le détachement de l'équipe, la
   config du `binding` est utilisée. `false` si rien n'est livré.
7. **Approbations** :
   - carte v2 postée **dans son propre fil** (`threadKey` = `approval-<id>-<connexion>`, aussi
     `requestId` : un second envoi rend la même carte) ; boutons `function: swarm_approval`,
     paramètres `approvalId` et `decision` ; ligne d'aide (réponse dans le fil) ;
   - clic (`CARD_CLICKED`) → `tryResolveApproval({ via: 'button', approvalId, messageId, actionId,
     authorId, authorName })`, la connexion qui a posté la carte en premier ; carte patchée
     (`updateMask=cardsV2`) en « ✅ Approuvé par X » ; refus, « déjà traitée » ou carte inconnue →
     message privé au cliqueur ;
   - réponse dans le fil de la carte → `via: 'reply'` ; consommée = jamais livrée au lead,
     confirmation postée dans le fil ; non décisionnelle = livrée au lead ;
   - `settleApproval` patche la carte avec le texte de l'hôte ; `render: 'none'` → carte sans
     bouton.
8. **Fiabilité** : statut `connecting` / `ready` / `error` combinant le flux et la connexion
   (jeton d'accès, `spaces.get`) ; `failure()` donne la raison (clé rejetée, projet sans app Chat,
   API désactivée, app absente de l'espace ou retirée, abonnement introuvable, rôle Subscriber
   manquant, réseau), une seule fois quand flux et connexion échouent pour la même clé. Avant
   d'ouvrir le flux : `testIamPermissions(pubsub.subscriptions.consume)` (diagnostic précis, ne
   lit aucun message). Erreur du flux (le SDK n'émet `error` que pour un statut non relançable) →
   fermeture, nouvel essai à 5 min pour ce que l'opérateur corrige dans GCP, backoff 5 s → 5 min
   sinon ; clé rejetée → bascule sur une autre clé configurée de l'abonnement, sinon arrêt jusqu'au
   changement de config. Fermeture sans erreur → réouverture. App absente de l'espace : nouvelle
   vérification à 5 min et dès `ADDED_TO_SPACE`. Aucun `throw` vers le SDK ni l'hôte hors refus
   volontaires ; appels bornés à 30 s.
9. **Tester** : jeton d'accès, `spaces.get`, `testIamPermissions` ; les problèmes d'espace et
   d'abonnement sont rapportés ensemble.
10. **UI (hôte)** : l'exemple d'id de la liste blanche suit le type (`google_chat` : un long nombre,
    `slack` : `U0123ABC`, autre : « user id »), au lieu de `U0123ABC` pour tout type non Discord.
11. **Docs** : README du plugin (français, préparation Google Cloud pas à pas), `docs/plugins.md`
    §6.5 et §10, `CONTRIBUTING.md`, CHANGELOG « Unreleased ».

## 2. Écarts avec l'analyse et décisions

1. **Pas de mode HTTP** (analyse, étape 3) : comme pour Slack, seul le mode sans URL publique est
   livré. Le contrat v2 veut un **type distinct** par mode exclusif (`docs/plugins.md` §6.1) : un
   futur `google_chat_http` pourra réutiliser `lib/` (`events.js`, `format.js`, `chat.js`).
2. **Pas d'outil MCP propre** (`google-chat.send_message`…) : les outils génériques `connector.*`
   couvrent l'envoi et les fils ; `react` est absent (l'hôte répond `UNSUPPORTED_CAPABILITY`).
3. **Pas de `@googleapis/chat`** : un client REST de 5 appels sur `JWT.request` suffit et évite une
   dépendance. Les noms de ressources sont validés avant de devenir un chemin d'URL.
4. **Liste blanche par id numérique, pas par e-mail** (l'analyse proposait l'e-mail) : §6.5 exige un
   id immuable ; un e-mail Workspace peut être renommé par un administrateur. Le message privé du
   point 4 rend l'id facile à obtenir.
5. **`requestId` sur chaque création** : Chat rend le message existant pour un `requestId` déjà vu,
   donc les relances (429, 5xx, réseau) ne créent pas de doublon. Slack, sans cet équivalent, ne
   relance jamais un envoi.
6. **Âge maximal des événements** (`maxBacklogMinutes`) : Pub/Sub garde les messages jusqu'à 7
   jours ; sans limite, une équipe relancée recevrait des demandes périmées.
7. **Enveloppe add-on Workspace** : lue, mais non testée sur une vraie app ; le README recommande
   une app Chat classique (case « add-on » décochée).
8. **Événements Workspace Events API** (tous les messages d'un espace) : hors périmètre.

## 3. Tests

| Fichier | Couvre |
|---|---|
| `test/util.test.js` | clé SA (JSON, une ligne, base64, `\\n` doublé, refus sans écho) ; espace depuis nom / id / URL ; appartenance d'un message ou d'un fil à UN espace ; id utilisateur ; `parseConfig` ; raisons d'erreur (invalid_grant, 404 espace, app non configurée, 429, gRPC 5 / 7 / 16, clé illisible) |
| `test/format.test.js` | conversion Markdown, `<users/all>` et balisage neutralisés (aussi dans le code), mention d'un utilisateur gardée, tableaux, lien dangereux ; découpage (fences, liens) ; HTML de carte échappé, troncature sans balise coupée ; cartes d'approbation, réglée, notification ; pièces jointes |
| `test/events.test.js` | MESSAGE classique (argumentText, DM, bot), CARD_CLICKED (common / action.parameters), enveloppes add-on (message, clic), ajout / retrait, types inconnus et noms forgés ignorés, décodage |
| `test/pool.test.js` | 2 connexions même abonnement / 2 espaces → 1 flux, routage ; 2 abonnements → 2 flux ; fan-out même espace sans doublon ; refcount, fermeture, réouverture ; ré-abonnement sans fuite ; abonnements simultanés → 1 démarrage ; `stopAll` puis `nack` |
| `test/inbound.test.js` | méta (authorId, messageId, threadId seulement en fil) ; anti-boucle ; dédoublonnage ; rejet précoce + avis privé unique (et en DM, et désactivé) ; âge maximal (et 0) ; pièces jointes ; JSON invalide, espace inconnu, push qui lève ; ajout à un espace non lié / par @mention ; pas de secret dans les logs |
| `test/outbound.test.js` | conversion + `requestId` ; fil valide (`REPLY_MESSAGE_OR_FAIL`) ; refus des fils d'un autre espace / forgés ; 404 en fil → refus, connexion `ready` ; `replyTo` (cache puis `messages.get`) ; refus `MESSAGE_NOT_IN_SPACE` ; envoi partiel ; clé révoquée → `error` ; non lié → null ; `createThread` (ancré, libre, refus) ; notify (vivant, détaché, échec → false) |
| `test/approvals.test.js` | carte dans son fil, idempotente, 3 boutons ; `none` ; null si impossible ; clic → résolveur, carte patchée ; refus / toujours ; cliqueur refusé → privé ; 2ᵉ clic → « déjà traitée » ; carte inconnue ; fonctions étrangères, décisions inventées, bots ignorés ; réponse dans le fil (consommée, confirmée, non livrée) ou non décisionnelle (livrée) ; `settleApproval` (et id forgé ignoré) |
| `test/status.test.js` | ready ; config invalide sans écho ; clé rejetée sans tempête de relances, raison dite une fois ; rôle Subscriber manquant ; réseau → « retrying » puis ouverture ; erreur du flux → `error`, relance à 5 min ; fermeture → réouverture ; app absente puis ajoutée → `ready` ; retrait ; bascule sur une autre clé ; Tester (ok, clé rejetée, espace + abonnement en échec, config invalide) |

### 3.1 Exécution

- Projet `plugins` : 15 fichiers, 201 tests verts (Slack 103, Google Chat 98) ; après la relecture, voir §4.
- `pnpm lint` : 0 erreur, les 8 avertissements de référence. `pnpm -r run typecheck` : OK.
- JSDoc du plugin vérifié à part avec `tsc --checkJs --strict` contre les **vrais** types des SDK
  (`@google-cloud/pubsub` 6.5.0, `google-auth-library` 11.4.0) : 0 erreur.
- Manifeste validé par le validateur de l'hôte (`loadManifest`, `parseConfigSchema`,
  `validateConfig`).
- Web `ConnectorListEditor`, `RoleDialog` : 37 verts (dont l'exemple d'id par type).
- **Activation réelle** : le vrai `index.js`, avec les vrais SDK installés, activé avec une API
  d'hôte simulée et une clé RSA générée pour un compte inexistant, contre les vrais serveurs
  Google : « Tester » → `the service account key (…) was rejected (invalid_grant: Invalid grant:
  account not found)` ; abonnement → statut `error` avec cette raison (une seule fois) ;
  `connector.send` → refus `GCHAT_CONNECTION_ERROR` ; désactivation → `unbound`, processus terminé
  proprement (aucun flux gRPC laissé ouvert) ; aucune clé dans les logs. L'option `credentials` de
  `PubSub` affiche un avertissement de dépréciation : le plugin passe un client d'authentification
  (`new GoogleAuth({ authClient: new JWT(…) })`), sans avertissement.

**Non fait** : aucun essai sur un vrai domaine Google Workspace (aucun tenant disponible). Le plan
de test manuel suit.

## 4. Correctifs après relecture (2026-12-14)

Une relecture indépendante a relevé 10 points, dont 4 prouvés par des scripts de reproduction
(contre les vrais SDK pour la fermeture). Tous sont corrigés ; les reproductions passent.

| Point | Défaut | Correctif | Tests |
|---|---|---|---|
| **R1** (grave) | un texte contenant les marqueurs internes (U+E000 / U+E001) forgeait un « slot » : `<users/all>` ou un lien brut passaient la neutralisation | marqueurs retirés de l'entrée avant toute conversion (texte et HTML de carte) | `format.test.js` |
| **R2** | les événements d'un espace dont l'équipe n'était pas encore reliée (démarrage, re-liaison à chaud) étaient acquittés puis perdus ; un ajout à un espace lié pouvait déclencher le message d'accueil | événements gardés 2 min et rejoués quand une connexion de l'espace s'attache ; accueil seulement si personne ne réclame l'espace | `inbound.test.js` |
| **R3** | une clé supprimée sur un appel gRPC arrive en statut **2** « Getting metadata from plugin failed … invalid_grant », pas 16 : pas reconnue comme clé rejetée (relances inutiles, raison obscure) ; les tests simulaient le mauvais statut | reconnue et décrite comme clé rejetée ; doublures de test corrigées (`grpcTokenError`) | `util.test.js`, `status.test.js` |
| **R4** | une clé sans le rôle Subscriber bloquait une autre clé configurée qui l'avait | sur PERMISSION_DENIED, chaque autre clé est essayée avant l'attente de 5 min | `status.test.js` |
| **R5** | `removeAllListeners('message')` fermait l'abonné en arrière-plan ; `pubsub.close()` concurrençait l'envoi des derniers acquittements (risque de redistribution) | `await sub.close()` d'abord, puis retrait des écouteurs, puis `pubsub.close()` | revue du code SDK |
| **R6** | relances du client Chat (jusqu'à 49 s) plus longues que le délai du provider (30 s) : un message pouvait partir après le refus « timed out », et l'agent le renvoyer | budget de 25 s : aucune relance qui pourrait finir après | `chat.test.js` (nouveau) |
| **R7** | un `reply_to` sur un message illisible par l'app (403) mettait toute la connexion en `error` 5 min | 403 / 404 de `messages.get` → refus `MESSAGE_NOT_IN_SPACE` ; un 403 / 404 sur un envoi relance `spaces.get`, qui décide | `outbound.test.js` |
| **R8** | après une re-liaison à chaud, une réponse dans le fil d'une carte n'était plus une décision | cartes et fils connus gardés par connexion à travers les ré-abonnements (perdus seulement au rechargement du plugin) | `approvals.test.js` |
| **R9** | une erreur passagère du flux affichait `error` ; une clé rejetée l'était pour la vie du flux | passager → `connecting`, `error` après 3 échecs de suite ; une clé ré-enregistrée par l'hôte a une nouvelle chance | `status.test.js` |
| **R10** | `fallbackText` (notification mobile) non neutralisé | passé par la neutralisation | `format.test.js` |

Après correctifs : plugin 9 fichiers, 112 tests verts ; projet `plugins` 16 fichiers, 215 verts ;
`tsc --checkJs` contre les vrais SDK : 0 erreur ; essai réel refait (raison donnée une seule fois).

## 5. Plan de test manuel avec un vrai Workspace

Prérequis : un domaine Workspace de test, le projet GCP préparé selon le README (section 2), deux
comptes A (autorisé) et B (non autorisé), un espace `swarm-test` où l'app est ajoutée, un message
direct A ↔ app.

1. **Installation** : dossier + scan (ou git `subdir: plugins/google-chat`). Enable →
   `INSTALLING` → `ENABLED`. *Connector types* montre « Google Chat (Pub/Sub) ».
2. **Tester** : clé correcte, app absente de l'espace → « not a member of it — add the app » ;
   après ajout → `OK — account … · space "swarm-test" …`. Rôle Subscriber retiré → « may not
   pull … Pub/Sub Subscriber ». Nom d'abonnement erroné → « subscription … not found ».
3. **Connexion + liste blanche** : rôle avec une connexion sur `swarm-test`, liste vide. Lancer une
   équipe. Statut `ready`, log `google_chat.pull_started`. A mentionne l'app → réponse privée avec
   son id ; ajouter cet id → les messages suivants arrivent.
4. **Entrant** : A mentionne l'app → `team.read_inbox` : `source.kind = 'google_chat'`,
   `author_id` = id de A, `message_id` = `spaces/…/messages/…`, texte sans la mention. A répond
   dans un fil en mentionnant l'app → `thread_id`. Message sans mention → rien (règle Chat). En DM :
   tout arrive. B mentionne l'app → réponse privée, rien dans l'inbox. Un fichier Drive → lien
   Drive dans le texte. **À vérifier** : `privateMessageViewer` accepté hors d'une réponse à une
   interaction.
5. **Sortant** : `connector.send` avec Markdown (`**gras**`, liste, code, lien, `<users/all>`) →
   rendu Chat, **aucune notification à tous**. `connector.send({ thread_id })` → dans le fil ;
   `thread_id` d'un autre espace → `THREAD_NOT_IN_SPACE`. `reply_to` d'un message plus ancien que
   le démarrage (via `messages.get`). `connector.create_thread({ name })` → nouveau fil ;
   `connector.react` → `UNSUPPORTED_CAPABILITY`. Message > 4 000 caractères → plusieurs messages.
6. **Pool** : deux rôles sur deux espaces avec le **même** abonnement, deux équipes → un seul
   `google_chat.pull_started` ; tous les messages arrivent à la bonne équipe (aucun « un sur
   deux »). Arrêter une équipe : l'autre continue ; arrêter la dernière →
   `google_chat.pool.pull_stopping_last_unsubscribed`.
7. **Approbations** : session en mode `default` qui demande une permission → carte à 3 boutons
   dans son propre fil. B clique → message privé de refus, carte inchangée. A clique *Approuver* →
   carte « ✅ Approuvé par A », la session continue. **À vérifier en premier** : les clics arrivent
   bien par Pub/Sub (`CARD_CLICKED`) — c'est le point que l'analyse jugeait non démontré. Nouvelle
   demande : A répond `@swarm-os non` dans le fil de la carte → « ❌ Refusé par A » + confirmation
   dans le fil, rien dans l'inbox. Décision depuis le web → carte réglée. *Inbound* décoché →
   carte sans bouton.
8. **Notifications** : arrêter l'équipe → carte « ■ Équipe terminée » ; session en attente →
   « ⏸ Session en attente ».
9. **Fiabilité** : couper le réseau 2 minutes pendant que A écrit 3 messages → à la reprise, les 3
   arrivent (restés dans l'abonnement), une seule fois. Arrêter swarm-os 10 minutes, A écrit, puis
   redémarrer → le message arrive ; régler `maxBacklogMinutes` à 5 et recommencer → ignoré, log
   `google_chat.stale_events_dropped`. Retirer l'app de l'espace → statut `error` « removed from
   space » ; la rajouter → `ready` sans redémarrage. Supprimer la clé dans IAM → statut `error`
   « invalid_grant ».
10. **Désactivation** : désactiver le plugin → connexions `unbound`, flux fermé ; réactiver →
    reliées à chaud.

## 6. Test réel sur un domaine Workspace (2026-12-16)

Domaine `jumine.ca`, salon « Alertes - p22 » (celui des alertes Grafana), app Chat configurée dans
un projet GCP existant (topic + abonnement pull + compte de service dédiés, préfixe
`swarm-os-test`). Le plugin a été piloté par un script jouant l'hôte (allow-list, résolveur
d'approbations, boîte du lead), pas par un serveur swarm-os complet.

| Essai | Résultat |
|---|---|
| « Tester » (`validate`) | OK : `space "Alertes - p22" (spaces/…) · subscription …` |
| Flux Pub/Sub, statut | `ready` en 1 s ; les événements `ADDED_TO_SPACE` antérieurs sont arrivés au démarrage |
| `send` Markdown | **défaut trouvé** (voir ci-dessous), corrigé et revérifié |
| `<users/all>` et `<chat-user data-user="users/all">` | texte simple, personne notifié |
| `send` dans le fil d'un autre espace | refusé `THREAD_NOT_IN_SPACE` |
| `postApproval` ×3, `notify`, `createThread` | cartes et fil postés |
| Auteur hors liste blanche | écarté (`google_chat.author_not_allowed`, id donné) |
| **Clic sur un bouton** | arrive par Pub/Sub (`CARD_CLICKED`), décision transmise, carte réglée : le point que l'analyse jugeait non démontré |
| Réponse `non` dans le fil d'une carte | décision `via: 'reply'`, carte « Refusé », rien dans la boîte du lead |
| `settleApproval` (décision « depuis le web ») | carte réglée |
| Message mentionnant l'app | dans la boîte du lead (mention retirée, `authorId` numérique), réponse `replyTo` dans son fil |
| Arrêt | `pull_stopping_last_unsubscribed`, statut `unbound` |

**Défaut trouvé : syntaxe de balisage.** Une app Chat récente lit le `text` en **Markdown** par
défaut (réglage *Markup syntax* de la console ; `MARKUP_SYNTAX_MARKDOWN`), alors que le plugin
écrit la syntaxe Chat. Effets observés : `*gras*` rendu en italique, `<url|un lien>` coupé à
l'espace, retours à la ligne simples fusionnés (liste sur une ligne). Correctif : `ChatClient`
envoie toujours `markupSyntax: MARKUP_SYNTAX_CHAT` avec un `text` (création et `messages.patch`,
dans le corps, jamais dans `updateMask`). `defuse` neutralise aussi `<chat-…>` (mentions de la
syntaxe Markdown), par prudence.

**Autre correctif :** le champ Espace accepte les URL `https://chat.google.com/app/chat/<id>`
(format actuel de l'interface web), refusées auparavant.

Non vérifié en réel : la réponse privée (`privateMessageViewer`) hors d'une interaction (aucune
erreur côté API, réception non confirmée), plusieurs équipes sur un abonnement, coupure réseau,
`maxBacklogMinutes`, message direct.

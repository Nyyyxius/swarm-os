# Connecteur Microsoft Teams — analyse de faisabilité

> Analyse en lecture seule, décembre 2026. Références Hermes : `plugins/platforms/teams/{adapter.py,plugin.yaml,summary_writer.py}` et `gateway/platforms/msgraph_webhook.py` (lus via l'API GitHub), plus la doc https://hermesagent.com/docs/user-guide/messaging/teams.
> Côté Microsoft : Learn, « Choose how agents receive activity data from Teams » (agent-connectivity, mis à jour le 13/11/2026), quickstart Teams SDK, releases `microsoft/teams.ts` (v2.2.2, 08/12) et l'exemple `examples/socket`.

## 1. Résumé

- **Faisable.** Il y a un changement majeur depuis l'adaptateur Hermes : Teams propose désormais un **socket mode**, en préavant-première publique (SDK `@microsoft/teams.apps` ≥ 2.2.x, `new App({ socketMode: true })`). Le bot ouvre des WebSockets **sortants**, donc pas besoin d'URL publique, comme le Socket Mode de Slack. Le mode HTTPS classique (`/api/messages`, URL publique obligatoire) reste le mode « production » recommandé par Microsoft.
- **Effort : M/L, environ 7 à 10 jours.** Le détail : bridge entrant/sortant 3 j, cartes d'approbation 1,5 j, notifications 0,5 j, pool et multi-connexions 1,5 j, tests et doc d'onboarding 2 j. Il faut ajouter de petites extensions du cœur (source générique dans `team.read_inbox`, seam d'approbation par bouton, identifiant de connexion), à partager avec Slack.
- **L'onboarding est lourd côté opérateur**, nettement plus que Discord ou Slack. Il faut un tenant Microsoft 365 professionnel (pas de compte perso) où l'**upload d'apps personnalisées est autorisé** par un admin, une app Entra et un bot (Teams CLI), un secret qui expire, l'installation de l'app et la récupération d'un ID de conversation.
- **Recommandation : plugin first-party** (`plugins/teams-bridge`, type de connecteur `teams`), pas en intégré. Raisons : dépendance lourde, transport encore en préversion, public plus restreint (entreprise). Le plugin s'appuie sur des seams du cœur rendus génériques.
- **Microsoft Graph est à écarter** pour la conversation. Il exige aussi une URL publique (ou Azure Event Hubs), des permissions « protected API » avec consentement admin, une facturation à l'usage. Surtout, l'envoi de messages en permission application est **interdit** (réservé à la migration).

## 2. Fonctionnement dans Hermes

**Fichiers lus** : `plugins/platforms/teams/adapter.py` (1107 l.), `plugin.yaml`, `summary_writer.py`, `gateway/platforms/msgraph_webhook.py`.

- **Transport** : uniquement par **webhook HTTPS entrant**. Un serveur aiohttp écoute sur `TEAMS_PORT` (3978 par défaut) à `POST /api/messages`, avec un `/health`. Le SDK Python `microsoft-teams-apps` est branché via un `_AiohttpBridgeAdapter` (`HttpServerAdapter`), ce qui évite FastAPI/uvicorn. La doc Hermes le dit explicitement : « Unlike Slack's Socket Mode, Teams relies on inbound webhooks » ; Hermes n'utilise pas encore le socket mode. Il faut exposer le port via devtunnel, ngrok, cloudflared ou un reverse proxy TLS (les certificats auto-signés sont refusés).
- **Bibliothèque** : `microsoft-teams-apps` (Teams SDK v2 Python), installé paresseusement. Hermes neutralise son `load_dotenv` à l'import, qui polluait `os.environ` (#62935).
- **Authentification** : `TEAMS_CLIENT_ID`, `TEAMS_CLIENT_SECRET`, `TEAMS_TENANT_ID` (app Entra, bot single-tenant). La création passe par `teams app create --endpoint https://<tunnel>/api/messages` (Teams CLI) ; la doc Hermes affirme qu'aucun portail Azure n'est nécessaire.
- **Validation entrante** : le SDK vérifie le JWT Bot Framework. Hermes y ajoute un pré-contrôle non signé (`alg=RS256`, `kid`, `aud ∈ {appId, api://appId, api://botid-appId}`, `iss`/`tid`), un budget de rafraîchissement JWKS (3 par 10 s, sinon 503 avec Retry-After), au plus 4 requêtes en attente, un corps limité à 1 MiB et un délai de 10 s.
- **Entrant** : `on_message`. Hermes ignore ses propres messages (`28:<appId>`), déduplique par `activity.id` (1000 entrées), mémorise une `ConversationReference` par `conversation.id` pour les envois proactifs et retire les balises `<at>Bot</at>`. Le type de chat (`personal`→dm, `groupChat`, `channel`) et l'identité `aad_object_id` alimentent la source.
- **Mentions et RSC** : sans RSC, Teams ne livre dans les canaux et groupes **que les messages qui @mentionnent le bot**. Avec les permissions RSC `ChannelMessage.Read.Group` ou `ChatMessage.Read.Chat` déclarées dans le manifest, tous les messages arrivent, et `TEAMS_REQUIRE_MENTION` filtre (on garde la mention ou la réponse à un message du bot).
- **Sortant** : `App.send(conversationId, text)`, ou `App.reply()` sur un id numérique (avec repli en envoi à plat, car les groupes renvoient une 400 sur les réponses en fil). Les messages sont découpés à 28 000 caractères, avec un indicateur de saisie. Un envoi « standalone » (cron hors process) passe en REST pur : jeton client-credentials sur `login.microsoftonline.com/{tenant}/oauth2/v2.0/token` avec le scope `https://api.botframework.com/.default`, puis `POST {serviceUrl}v3/conversations/{id}/activities`. Le `serviceUrl` est **en liste blanche** (`smba.trafficmanager.net`, `smba.infra.gov.teams.microsoft.us`) contre le SSRF et l'exfiltration du jeton, et l'ID de conversation est validé par une regex.
- **Médias** : en entrée, téléchargement de `file.download.info` (URL SharePoint pré-authentifiée) et des images du connecteur (qui exigent le bearer du bot), avec garde SSRF et limite de taille. Les pièces jointes ne sont téléchargées que pour un expéditeur autorisé. En sortie, une pièce jointe en data URI base64 ou une URL. **Pas de vocal.**
- **Approbations** : Adaptive Card 1.4 avec des `Action.Execute` (verbe `hermes_approve`, données `session_key`/`prompt_id`/`request_id`) et quatre choix (once, session, always, deny). `on_card_action` vérifie la liste blanche (**deny par défaut** si `TEAMS_ALLOWED_USERS` est vide et `TEAMS_ALLOW_ALL_USERS` absent), résout l'approbation, puis **remplace la carte** dans la réponse d'invoke (carte « approuvé/refusé/expiré »).
- **Liste blanche** : `TEAMS_ALLOWED_USERS` (AAD object IDs en CSV) ou `TEAMS_ALLOW_ALL_USERS`. Un message non autorisé est ignoré sans réponse.
- **Graph** : `msgraph_webhook.py` est une **entrée générique de notifications de changement** Graph (validation `validationToken`, `clientState` comparé en temps constant, CIDR sources obligatoires si l'écoute est publique, dédup des reçus). Elle sert au pipeline « résumés de réunion ». Ce n'est **pas** un canal de conversation : `send()` se contente de journaliser. `summary_writer.py` poste les résumés via un incoming webhook ou Graph (`/chats/{id}/messages`, `/teams/{t}/channels/{c}/messages`, avec un jeton Graph fourni par l'appelant).
- **Non confirmé** : le comportement multi-tenant (Agent 365) et le pipeline de réunions (plugin `teams-pipeline`) n'ont pas été lus en détail.

## 3. Équivalent Node.js

### 3.1 Options de transport

| Option | Entrant | Sortant | URL publique | Verdict |
|---|---|---|---|---|
| **A. Teams SDK, socket mode** | WebSocket sortant (SignalR) vers `*.botapi.skype.com` / `*.service.signalr.net:443` | REST ACS (`smba.trafficmanager.net`) | **Non** | **Mode par défaut recommandé** (derrière NAT, en Docker) |
| **B. Teams SDK, mode HTTP** | `POST /api/messages` (JWT Bot Framework) | REST ACS | **Oui** (TLS valide) | Mode « production » ; on le monte sur la zone publique de swarm-os |
| C. Graph, notifications de changement | Webhook HTTPS ou Azure Event Hubs | Graph `POST .../messages` | Oui (ou abonnement Azure) | À écarter |
| D. Polling Graph | `GET /chats/{id}/messages`, delta canal | idem | Non | À écarter (délégué = « parle en tant qu'humain ») |
| E. Webhook Workflows (Power Automate) | — | `POST` d'Adaptive Card | Non | **Uniquement pour les notifications système** |

**Socket mode** (doc Learn agent-connectivity) :
- Statut : **préversion publique**, « recommandé pour le développement ». Il n'est disponible **que pour les bots nouvellement créés** et n'est pas distribuable sur le Teams Store (sans conséquence pour une app interne chargée à la main).
- Activation : `teams app create --messaging-mode socket` ou `teams app update <id> --messaging-mode socket`. Il faut être propriétaire de l'app Entra.
- Le SDK ouvre **un socket par région** (`amer`, `emea`, `apac`). Le jeton de socket vit 60 min et le SDK le renouvelle automatiquement.
- **Limite : 4 sockets par agent et par région**, soit 4 instances connectées au plus. Au-delà, le service renvoie une 429.
- **Pas de retry ni de repli** : une activité est livrée une seule fois, à un seul socket. Pendant un redémarrage de swarm-os, les messages sont **perdus**. Il y a un délai de réponse de 25 s (`deadlineMs`).
- Si deux déploiements (dev et prod) partagent le même bot, les activités sont **réparties au hasard** entre eux. Il faut l'interdire dans la doc.
- L'invoke (clic sur une carte) passe aussi par le socket, donc les approbations par boutons fonctionnent.

**Dépendances** :
- `@microsoft/teams.apps`, avec `@microsoft/teams.api` et `@microsoft/teams.cards` en transitif. Node ≥ 22.12 depuis la v2.1.0, compatible avec l'image `node:24-bookworm-slim`.
- **Aucune dépendance native ni démon annexe.**
- Teams CLI (`npm i -g @microsoft/teams.cli`) n'est nécessaire que **sur le poste de l'opérateur** pour l'enregistrement, pas dans l'image.
- `botbuilder` (Bot Framework SDK v4) est à proscrire : Microsoft le désigne comme legacy au profit du Teams SDK.

**À vérifier avant de démarrer (spike d'une demi-journée)** :
1. Plusieurs `App` dans un même processus Node, une par `clientId`, sans état global partagé : le SDK lit-il des variables d'env `CLIENT_ID` par défaut ? Il faut passer les identifiants explicitement.
2. En mode HTTP, que le seam `IHttpServerAdapter` (v2.1.0) permette de monter la route sur un `Router` Express fourni par `api.http.registerPublicRouter` sans ouvrir de port 3978. **Non confirmé.** Le repli est de valider le JWT nous-mêmes avec `jose` et de déléguer à `app.process(activity)`, ou de faire du REST pur.
3. Que `app.send(conversationId, activity)` fonctionne sans `ConversationReference` en cache (le `serviceUrl` par défaut) pour un canal où le bot est installé.

### 3.2 Pourquoi pas Graph

- **Lecture** : `Chat.Read.All` et `ChannelMessage.Read.All` sont des permissions application **protégées** (formulaire Microsoft et consentement admin), avec des **exigences de licence et de paiement** selon la doc chatMessage. Les abonnements avec données de ressource exigent un **certificat de chiffrement**, et ils expirent au bout d'**une heure** sans `lifecycleNotificationUrl`. Le RSC (`ChannelMessage.Read.Group`) allège les permissions, mais l'URL publique reste nécessaire. Event Hubs évite cette URL mais impose un abonnement Azure, un Key Vault et un namespace.
- **Écriture** : `POST /chats/{id}/messages` n'accepte en permission application que `Teamwork.Migrate.All` (migration, équipes verrouillées). Sinon il faut un jeton **délégué** (device code), et le lead posterait **sous l'identité d'un humain**. Ce n'est pas acceptable.
- Conclusion : on garde Graph pour d'éventuels besoins périphériques (lister les équipes et canaux dans l'UI), pas pour le connecteur.

## 4. Implémentation dans swarm-os

### 4.1 Schéma de config (`plugin.json` → `connectors[{type:'teams', label:'Microsoft Teams', schema}]`)

Le schéma déclaratif actuel (`config-schema.ts` : string, number, boolean, enum, `format:'password'`, `required`) suffit :

| Champ | Type | Rôle |
|---|---|---|
| `clientId` | string, requis | App ID Entra du bot |
| `clientSecret` | string, `password`, requis | Secret client (masqué en lecture, préservé par le sentinel) |
| `tenantId` | string, requis | Tenant Entra ; sert aussi à rejeter les activités d'un autre `tid` |
| `messagingMode` | enum `socket`/`http`, défaut `socket` | Doit correspondre à l'enregistrement du bot |
| `conversationId` | string | Conversation liée à l'orch : canal `19:…@thread.tacv2`, groupe `19:…@thread.v2` ou 1:1 `a:…`. Vide = mode « découverte » (voir 4.8) |
| `allowedUsers` | string (CSV d'AAD object IDs) | **Fail-closed** : vide ⇒ rien n'est poussé dans l'inbox et aucun clic n'est accepté ; `*` = tout le tenant |
| `requireMention` | boolean, défaut `true` hors 1:1 | Utile seulement si le manifest déclare le RSC |
| `serviceUrl` | string, optionnel | Avec liste blanche stricte façon Hermes (clouds régionaux ou gouvernementaux) |
| `workflowsWebhookUrl` | string, `password` | Optionnel : notifications système sans bot. L'URL contient une signature `sig`, donc c'est un secret |

### 4.2 Provider (`ChannelConnectorProvider`)

- **`subscribeOrch(config, sub)`** : `pool.acquire(clientId, secret, tenant, mode)`, puis on enregistre une route `conversationId → { orchId, sub, allowlist, requireMention }`. Comme le Discord pool, on capture l'identifiant au moment de l'abonnement.
- **`unsubscribeOrch(orchId)`** : retire toutes les routes de l'orch. Quand le dernier abonné d'un `clientId` part, on fait `app.stop()`, ce qui ferme les sockets et libère le quota de 4 par région.
- **`stopAll()`** : arrête toutes les `App` du pool.
- **Pool par `clientId`, obligatoire** et non optionnel comme dans l'exemple `slack-bridge`. Avec une `App` par orch, on atteindrait la **limite de 4 sockets par région** dès 4 orchestrateurs du même rôle, et ACS répartirait les messages au hasard entre eux. On garde donc une seule `App` par bot, avec un dispatch interne par `activity.conversation.id`, en normalisant le suffixe `;messageid=` des fils de canal pour retrouver le canal racine.
- **Routage entrant** :
  1. Ignorer les messages du bot lui-même (`28:<appId>`).
  2. Dédupliquer par `activity.id` (LRU).
  3. Vérifier que `tid` correspond au `tenantId` configuré.
  4. Appliquer la liste blanche `aadObjectId`.
  5. Si `requireMention` est actif, appliquer le filtre de mention.
  6. Retirer les balises `<at>`, puis `sub.pushToLeadInbox(text, { from: 'teams:<displayName>', sourceKind:'teams', sourceMessageId: activity.id, threadId: <id du message racine si fil de canal> })`.

  Il faut **acquitter vite** (le délai est de 25 s) : le push dans l'inbox est synchrone et léger, ça convient.
- **Retro-wire** : rien de spécifique, `ConnectorRegistry.register` gère déjà le cas.

### 4.3 Chemin sortant (outils MCP du plugin, préfixés `<plugin>.`)

- `teams.send_message({ text, reply_to_message_id?, thread_id? })` : réservé au lead (ou au fil, comme `requireLeadOrThread` pour Discord). Un `app.send` va sur la conversation liée ; dans un canal, la réponse en fil se fait sur `conversationId;messageid=<root>`. Découpage à environ 28 Ko, `textFormat: markdown` (sous-ensemble supporté par Teams). L'outil retourne `message_id`.
- `teams.send_card({ card_json })` : optionnel, Adaptive Card brute avec validation de taille.
- **Pas de `create_thread` équivalent à Discord** : dans un canal, chaque post racine **est** un fil, donc `send_message` sans `reply_to` crée un nouveau fil.
- **Limite du cœur** : `team.read_inbox` (`mcp/tools.ts` l. 432-493) ne projette `source` que pour `kind: z.literal('discord')`. Pour un message Teams, le lead perd `sourceMessageId` et `threadId`. Il faut **généraliser** en `source: { kind: string, message_id, thread_id?, thread_name? }`, en gardant `discord_message_id` pour la compatibilité. C'est un prérequis commun à Slack.

### 4.4 Notifications système (session.waiting, orchestrator.ended, session.exit_anomaly)

Aujourd'hui, la sélection du notifier par orch ne regarde que le connecteur `discord.webhookUrl`. Deux voies :
1. **Dans le plugin, sans toucher au cœur** : `api.events.on(...)` sur les kinds concernés (noms exacts à vérifier dans `events.ts`), puis envoi proactif d'une Adaptive Card compacte dans la conversation liée via le bot.
2. **Sans bot** : `workflowsWebhookUrl` (webhook « Workflows » de Power Automate, qui remplace les connecteurs Office 365 retirés en mai 2026). On fait un `POST` d'une Adaptive Card ; les boutons n'ont pas de callback. Cela demande un petit seam du cœur, `notifierFor(connector)` exposé par les providers, sinon on reste sur la voie 1.

### 4.5 Approbations (human-in-the-loop)

- **Recommandation : des boutons Adaptive Card** (`Action.Execute`, verbe `swarm_approve`, `data: { approvalId, decision, dontAskAgain }`). En 1:1, Teams n'a **pas de « réponse native » fiable** (la citation est rendue en HTML, sans `replyToId` garanti), donc le protocole texte P4 est fragile hors des canaux.
- **Seams du cœur à ajouter** :
  - `sendToOrchChannel(orchId, text)` ne transmet que du texte et ignore `approvalId`. Il faut ajouter un **`sendApprovalToOrchChannel?(orchId, { approvalId, title, summary })`** optionnel, qui retourne `messageId`, persisté via `store.setDiscordMessageId`. Ce nom de colonne mériterait un alias générique `external_message_id`.
  - Côté souscription, ajouter **`tryConsumeApprovalAction?({ approvalId, decision, dontAskAgain, actor })`**, construit comme `buildApprovalReactionResolver` : il vérifie que l'approbation appartient à l'orch et qu'elle est `pending`, puis appelle `resolveApproval(..., by: 'teams:<aadId>')`. Il faut le **transmettre explicitement** dans la reconstruction `plugins/api.ts` et `connector-registry.ts` (le piège documenté dans `api-types.ts`).
  - Un contournement sans changer le cœur est possible mais fragile : mapper le clic sur `tryConsumeApprovalReaction({ messageId: activity.replyToId, emoji: '✅'|'♾️'|'❌' })`. Il dépend de `replyToId` dans l'invoke. À tester si l'on veut un MVP.
- **Réponse d'invoke** : on renvoie une carte « Approuvé ✅ par X / Refusé / déjà traité » qui **remplace** la carte et désactive les boutons, comme Hermes. Le clic d'un utilisateur hors liste blanche donne un message de refus, et la carte reste intacte.

### 4.6 Threads et pièces jointes

- **Threads** : on les utilise dans les canaux. En groupe, un `reply` peut renvoyer une 400, d'où le repli à plat comme dans Hermes. En 1:1, il n'y a pas de fils.
- **Pièces jointes entrantes (MVP+1)** :
  - Images du connecteur : GET avec le bearer Bot Framework, uniquement si l'hôte est dans la liste blanche (SSRF).
  - `file.download.info` : URL SharePoint pré-signée.
  - Dans tous les cas, on ne télécharge que pour un expéditeur autorisé, avec un plafond de taille.
  - Le lead reçoit un chemin dans `/data` ou une URL, à décider avec les autres connecteurs.
- **Pièces jointes sortantes** : de petites images inline en data URI. Les fichiers demandent soit une `FileConsentCard` en 1:1 (le manifest doit déclarer `supportsFiles`), soit un upload SharePoint via Graph dans un canal. **Hors périmètre de la v1.**
- **Vocal** : non pertinent.

### 4.7 Sécurité

- **Socket mode** : l'authentification est faite une fois, à la connexion. Il n'y a pas de JWT par activité, mais on vérifie quand même `tid` et la liste blanche.
- **Mode HTTP** :
  - Validation JWT stricte : SDK ou `jose` avec les métadonnées OpenID `login.botframework.com`, `aud = clientId`, `iss`, et le claim `serviceUrl` égal à `activity.serviceUrl`.
  - Route montée via `registerPublicRouter` sur `/public/plugins/<nom>/api/messages`, avec un plafond de corps et de requêtes en attente (repris de Hermes).
  - **N'exposer publiquement que ce chemin** : `tailscale funnel --set-path`, ou une règle de chemin Cloudflare Tunnel, jamais l'UI entière.
- **Liste blanche `serviceUrl`** avant tout envoi du jeton (contre le SSRF et la fuite du bearer). Le secret est masqué en lecture (le mécanisme existe déjà) et n'est jamais journalisé.
- **Liste blanche utilisateur fail-closed** : une liste vide = refus, contrairement à Hermes qui laisse passer les messages et ne bloque que les clics.

### 4.8 Onboarding (à documenter dans `docs/connectors/teams.md`)

1. Prérequis : un tenant M365 professionnel (le Microsoft 365 Developer Program pour tester) et **l'upload d'apps personnalisées autorisé**. La vérification se fait avec `teams login` (« Sideloading: enabled »). Sinon il faut passer par l'admin Teams.
2. `npm i -g @microsoft/teams.cli && teams login` puis `teams app create --name swarm-<rôle> --messaging-mode socket --env .env`. Le client ID, le secret et le tenant ID sont affichés **une seule fois**. La commande crée l'app Entra (single-tenant, puisque le multi-tenant n'est plus créable depuis le 31/07/2025), le bot et le manifest. D'après Hermes, aucun abonnement Azure n'est requis ; **à confirmer** pour le socket mode.
3. Optionnel : ajouter au manifest le RSC `ChannelMessage.Read.Group` / `ChatMessage.Read.Chat` pour recevoir les messages sans @mention.
4. Installer l'app (lien fourni par `teams app get`) dans un 1:1 ou dans une équipe.
5. Récupérer l'**ID de conversation**, le point le plus pénible. Proposition : en mode découverte (`conversationId` vide), le bot répond à un utilisateur autorisé qui tape `id` avec `conversation.id` et son `aadObjectId`. On colle ensuite ces valeurs dans le rôle.
6. **Rotation du secret** : 24 mois maximum. Le plugin pourrait alerter si le jeton est refusé (AADSTS7000222).

Estimation : 30 à 60 minutes pour un développeur avec un tenant permissif, **plusieurs jours** s'il faut obtenir l'autorisation d'un admin M365. C'est l'onboarding le plus lourd des plateformes visées.

## 5. Plusieurs connexions du même type par rôle

Le cas d'usage est réaliste : un canal d'équipe et un 1:1 avec l'opérateur, ou deux tenants. Impacts :
- **Cœur, commun à toutes les plateformes** :
  - `ChannelConnectorProvider.unsubscribeOrch(orchId)` n'a pas de notion de connexion.
  - `retroWireConnectorType` fait `role.connectors.find(c => c.type === type)` et ne câble que **le premier**.
  - `parseConnectors` préserve les mots de passe via `previous.find(p => p.type === c.type)`. Avec deux connecteurs `teams`, le secret du second serait **écrasé par celui du premier**.
  - Il faut donc un `id` stable par connecteur (UUID généré à la création), passé à `subscribeOrch(config, sub, { connectionId })`, une préservation des secrets par `id`, et un retro-wire sur tous les connecteurs du type.
- **Teams** :
  - Deux connexions avec le **même `clientId`** partagent la même `App` du pool, avec deux routes de conversation. Cela ne coûte aucun socket supplémentaire. C'est le cas idéal.
  - Deux `clientId` différents donnent deux `App`, soit 3 sockets supplémentaires. Ça reste dans la limite de 4 par région et par bot, puisque la limite est **par bot**.
  - **Conflit** : deux orchs qui lient la même `conversationId` sur le même bot. Il faut choisir une règle, soit diffusion aux deux (comme Discord ? à vérifier dans `bot.ts`), soit refus à l'abonnement avec un avertissement. Je recommande le refus avec un log `teams.route_conflict`.
  - **Sortant** : avec plusieurs conversations liées, `teams.send_message` doit accepter `connection` (id ou label) ou se baser sur le `source` du message auquel on répond. Par défaut, c'est la première connexion.
  - **Approbations** : poster la carte sur **chaque** connexion qui a des boutons. Le premier clic l'emporte (`resolveApproval` est idempotent : « déjà traitée »), et l'id de message est mémorisé par connexion. Cela implique une table de liaison `approval_external_messages(approval_id, connector_id, message_id)` au lieu de la colonne unique `discord_message_id`.

## 6. Plan d'implémentation

1. **Spike (0,5 j)** : `examples/socket` avec un bot de test, puis vérification de plusieurs `App` dans un même process, de `app.send` proactif sur un canal, de `Action.Execute` en socket mode, du comportement au redémarrage (perte des messages) et de la 429 au-delà de 4 sockets.
2. **Cœur, partagé avec Slack (1,5 j)** :
   - (a) `source` générique dans `team.read_inbox` ;
   - (b) `id` de connecteur, préservation des secrets par id, retro-wire multiple, `connectionId` passé au provider ;
   - (c) seams `sendApprovalToOrchChannel` et `tryConsumeApprovalAction`, transmis dans `plugins/api.ts` et `connector-registry.ts` ;
   - (d) UI : rendre la section Connectors générique, avec une liste « + ajouter une connexion » pilotée par `GET /connector-types`.
3. **Plugin `teams-bridge` (3 j)** : `TeamsAppPool` (refcount par `clientId`, démarrage dédupliqué comme `discord/pool.ts`), dispatch par conversation, filtres (bot lui-même, tenant, liste blanche, mention, dédup), outils `send_message` et `send_card`, mode découverte `id`.
4. **Approbations (1,5 j)** : carte, handler `card.action`, carte de résolution, refus hors liste blanche.
5. **Notifications (0,5 j)** : `api.events.on`, puis une carte proactive ; webhook Workflows optionnel.
6. **Mode HTTP (1 j)** : route publique, validation JWT, plafonds, doc du tunnel.
7. **Doc d'onboarding et tests (2 j).**

**Tests à écrire** :
- **Pool** : refcount, dédup du démarrage concurrent, `stop` au dernier départ, deux `clientId` séparés.
- **Dispatch** : normalisation `;messageid=`, conflit de conversation, tenant étranger rejeté, mention requise et exemption des réponses au bot, dédup d'`activity.id`, liste blanche vide qui refuse tout.
- **Sortant** : découpage à 28 Ko, repli de `reply` en envoi à plat, `serviceUrl` hors liste blanche refusé, regex de l'ID de conversation.
- **Approbations** : clic autorisé ⇒ `resolveApproval`, clic hors liste blanche ⇒ refus, double clic ⇒ « déjà traitée », approbation d'un autre orch ⇒ ignorée.
- **Cœur** : `read_inbox` avec `kind: 'teams'`, préservation des secrets de deux connecteurs du même type, retro-wire de N connecteurs.
- **HTTP** : JWT invalide, mauvaise `aud`, corps trop gros ⇒ 401, 401 et 413.
- Tous les tests passent par un **faux SDK** (interface `TeamsTransport` injectée) ; aucun appel réseau en CI.

## 7. Risques et questions ouvertes

- **Socket mode en préversion** (« recommandé pour le dev », API susceptible de changer, réservé aux nouveaux bots). Atténuation : supporter aussi le mode HTTP dès la v1 et isoler le SDK derrière une interface.
- **Perte de messages** pendant les redémarrages ou les déploiements en socket mode (pas de retry, pas de repli). Cela reste acceptable pour un usage conversationnel, mais il faut le documenter. Lancer deux instances en parallèle résoudrait le problème mais n'est pas compatible avec l'architecture actuelle de swarm-os (une seule instance).
- **Bot partagé entre plusieurs déploiements** (dev et prod) : répartition aléatoire des activités. Il faut un bot par déploiement.
- **Onboarding** : dépend de la politique d'apps personnalisées du tenant, du secret à durée limitée et de l'ID de conversation peu visible. C'est un frein réel à l'adoption.
- **Questions sur le SDK Node** : plusieurs `App` par process ? Montage sur Express en mode HTTP ? Lecture implicite de variables d'env ? Point à résoudre par le spike.
- **Questions sur l'enregistrement** : socket mode sans abonnement Azure (via le Developer Portal) ? Clouds gouvernementaux non supportés en socket mode (« public cloud only »).
- **Limites de débit Teams** par bot et par conversation (de l'ordre de 7 messages/s et 60 par 30 s, **à confirmer**) : prévoir un throttle et un backoff sur la 429.
- **Formatage** : le Markdown de Teams n'est qu'un sous-ensemble (pas de tableaux complexes). Il faut ajouter un indice de plateforme au préambule du lead, comme le `platform_hint` de Hermes.
- **Décision produit** : faut-il proposer un mode « notifications seulement » (webhook Workflows, sans bot), équivalent du `webhookUrl` Discord, pour les équipes qui ne peuvent pas créer de bot ?

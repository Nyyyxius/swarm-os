# Connecteur Mattermost — analyse de faisabilité

> Analyse en lecture seule, décembre 2026. Référence : Hermes Agent `plugins/platforms/mattermost/`
> (adapter.py, plugin.yaml, gateway_env.py) et `gateway/platforms/base.py`, lus sur GitHub
> (branche par défaut). La page de doc `hermesagent.com/docs/user-guide/messaging/mattermost`
> n'a **pas** été consultée. Les points marqués *(à vérifier)* ne sont confirmés ni par le code
> Hermes ni par swarm-os.

## 1. Résumé

- **Faisable sans réserve.** Le transport est 100 % sortant (WebSocket `/api/v4/websocket` + REST v4), donc compatible NAT/Docker comme le bridge Discord. Aucune dépendance native ni service annexe : `fetch` (Node 24) et `ws` (déjà en dépendance serveur) suffisent.
- **Effort : M, environ 4 à 5 jours** pour Mattermost seul (provider, pool, outils MCP, approbations par réponse/réaction, tests). Il faut ajouter **2 à 3 jours** de généralisation du cœur, partagés avec Slack et les autres plateformes : `source` générique dans `team.read_inbox`, notifications système hors Discord, plusieurs connexions par rôle.
- **Recommandation : plugin officiel** (`mattermost`, livré avec l'image) branché sur la surface `ChannelConnectorProvider`. Ne pas en faire un connecteur intégré au cœur : l'API plugin couvre déjà l'entrant, les outils MCP, `sendToOrchChannel`, les résolveurs d'approbation et les routes publiques.
- Les **boutons interactifs** exigent une URL de callback que le serveur Mattermost doit pouvoir joindre. Ils sont donc optionnels. Le chemin principal d'approbation passe par les **réactions** et les **réponses en fil**, qui marchent derrière NAT.

## 2. Fonctionnement dans Hermes

**Fichiers lus :** `plugins/platforms/mattermost/adapter.py` (825 l.), `plugin.yaml`, `gateway_env.py`, `gateway/platforms/base.py` (recherche ciblée sur approbations et réactions).

| Sujet | Comportement Hermes |
|---|---|
| Transport | REST v4 + WebSocket via `aiohttp`, **sans SDK Mattermost** (en-tête du fichier). WS sur `ws(s)://<url>/api/v4/websocket`, `heartbeat=30s`, puis message `{"seq":1,"action":"authentication_challenge","data":{"token":…}}`. |
| Reconnexion | Backoff exponentiel de 2 s à 60 s avec 20 % de jitter. Un 401/403 au handshake est **fatal**, sans nouvelle tentative (`_set_fatal_error`). Aucun rattrapage des messages manqués pendant la coupure. |
| Auth / identifiants | `MATTERMOST_URL` + `MATTERMOST_TOKEN` (token de **bot account** ou **personal access token**), en `Authorization: Bearer`. Au démarrage, `GET users/me` récupère `bot_user_id` et `username`. |
| Entrant | Seul l'événement WS `posted` est traité. `data.post` est une chaîne JSON à re-parser. Sont ignorés : ses propres posts (`user_id == bot`), les posts système (`post.type` non vide) et les doublons (`MessageDeduplicator`). |
| Filtrage de canal | `MATTERMOST_ALLOWED_CHANNELS` (liste blanche), `MATTERMOST_REQUIRE_MENTION` (vrai par défaut hors DM), `MATTERMOST_FREE_RESPONSE_CHANNELS`. Le `@bot` est retiré du texte. |
| Liste blanche d'utilisateurs | `MATTERMOST_ALLOWED_USERS` (IDs) ou `MATTERMOST_ALLOW_ALL_USERS`. L'application se fait dans le cœur du gateway (`_is_sender_authorized`), pas dans l'adaptateur. L'assistant de configuration avertit : « No allowlist set - anyone… ». |
| Bots | `MATTERMOST_ALLOW_BOTS` (none/mentions/all) et `MATTERMOST_BOT_USERS`. Le statut bot est vérifié via `GET users/{id}` (`is_bot`, cache de 60 s), jamais via `props.from_bot`, qu'un post peut usurper. |
| Sortant | `POST /api/v4/posts {channel_id, message, root_id?, file_ids?}`, découpé à **4000** caractères (le serveur accepte 16383). `props.disable_mentions` est forcé à vrai. Édition par `PUT posts/{id}/patch`. Indicateur de saisie par `POST users/{bot}/typing`. |
| Threads | Un fil Mattermost est un `root_id`. Si `MATTERMOST_REPLY_MODE=thread`, chaque post racine devient la racine du fil de réponse. `_resolve_root_id` remonte à la vraie racine, car répondre avec l'id d'une réponse donne « Invalid RootId ». Si la racine est cassée, le message part à plat avec un avertissement. |
| Médias | Entrant : `GET files/{id}/info` puis `GET files/{id}` (bearer requis), avec mise en cache disque. Le téléchargement n'a lieu que si l'expéditeur est autorisé. Sortant : `POST /api/v4/files` en multipart (`channel_id` + `files`), puis post avec `file_ids`, 5 fichiers au plus par post. Contrôle SSRF sur les URL distantes. **Pas de vocal natif** : l'audio est envoyé comme fichier joint. |
| Réactions | **Non gérées** : aucun traitement de `reaction_added`, aucune méthode d'ajout. `base.py` expose bien `set_reaction_handler`, mais l'adaptateur ne s'en sert pas. |
| Approbations | L'adaptateur ne surcharge pas `_send_exec_approval_prompt` : **pas de boutons**. Il retombe sur le texte de `base_exec_approval` (déduit de `supports_exec_approval_buttons`). |
| Divers | `MATTERMOST_HOME_CHANNEL` pour le cron, `_standalone_send` (envoi REST hors processus), proxy `MATTERMOST_PROXY`, garde anti `..` dans les chemins d'API. |

Conclusion : Hermes livre un adaptateur **minimal et robuste**, sans réactions, boutons ni slash commands. swarm-os peut reprendre la même architecture, plus légère qu'un SDK, puis y ajouter les réactions pour les approbations.

## 3. Équivalent Node.js

**Options :**
1. **`fetch` natif + `ws`** (recommandé). C'est le choix de Hermes : environ 15 endpoints REST à couvrir et un protocole WS très simple. `ws` (`^8.22.2`) est déjà dans `packages/server/package.json`, et `fetch`/`FormData`/`Blob` sont natifs en Node 24 (image `node:24-bookworm-slim`). Pour le typage, `@mattermost/types` en devDependency suffit.
2. **`@mattermost/client`** (`Client4` pour le REST, `WebSocketClient` pour le WS). Les types et les endpoints sont prêts. En contrepartie, la lib est d'abord pensée pour le webapp : `WebSocketClient` s'appuie sur le `WebSocket` global, qui existe en Node 22+, mais la gestion des en-têtes, du proxy et du ping n'a pas été testée sous Node *(à vérifier)*. Cela ajoute une dépendance tierce à un plugin qui n'en a pas besoin.

**Connexion : sortante uniquement.**
- WS : `wss://<host>/api/v4/websocket`. L'authentification se fait par l'en-tête `Authorization: Bearer` au handshake (possible avec `ws`) ou par `authentication_challenge`. Il faut envoyer un ping applicatif ou WS toutes les 30 s.
- Les événements utiles portent `event`, `data` et `broadcast` (`channel_id`, `user_id`) :
  - `posted` : `data.post` en JSON chaîne, `data.channel_type`, `data.sender_name` ;
  - `post_edited` (à ignorer dans un premier temps) ;
  - `reaction_added` : `data.reaction` en JSON chaîne, avec `user_id`, `post_id`, `emoji_name`.
- Le bot ne reçoit les événements que des canaux **dont il est membre**. Il doit d'abord être ajouté à l'équipe, puis au canal.
- **Aucun webhook entrant requis** pour le flux conversationnel, ce qui est essentiel derrière NAT. La seule exception concerne les boutons interactifs (§4.6).
- Rattrapage après coupure : `GET /api/v4/channels/{id}/posts?since=<ms>` pour chaque canal suivi, avec déduplication par `post.id`. Hermes ne le fait pas. Mattermost ≥ 6 propose aussi des « reliable websockets » (`connection_id` et `sequence_number` en query) *(à vérifier)*.

**Pas de dépendance native ni de daemon.** Contraintes d'environnement auto-hébergé :
- reverse proxy (nginx/Traefik) configuré pour l'upgrade WebSocket ;
- CA interne : `NODE_EXTRA_CA_CERTS` dans le conteneur ;
- instance Mattermost dans le même compose : utiliser l'URL du réseau Docker (`http://mattermost:8065`).

**Prérequis côté Mattermost (admin) :**
- Bot accounts (`EnableBotAccountCreation`) : le token de bot n'expire pas, c'est la méthode à recommander.
- Ou PAT (`EnableUserAccessTokens`), qui poste sous l'identité d'un humain : à déconseiller.

## 4. Implémentation dans swarm-os

### 4.1 Schéma de config (`connectors[].schema` du `plugin.json`)

| Champ | Type | Notes |
|---|---|---|
| `serverUrl` | string, requis | `https://mm.example.com`. Validé `^https?://`. `http` n'est accepté que si `allowInsecureHttp` vaut vrai. |
| `token` | string, `format: password`, requis | Token de bot (ou PAT). Masqué en lecture par `maskConnector`. |
| `channelId` | string, requis | ID Mattermost : 26 caractères `[a-z0-9]`. |
| `allowedUserIds` | string (CSV) | **Fail-closed** : vide, rien n'entre, sauf si `allowAllUsers` vaut vrai. |
| `allowAllUsers` | boolean, défaut false | Échappatoire explicite, avec avertissement dans l'UI. |
| `requireMention` | boolean, défaut false | Le canal est dédié au rôle. Mettre vrai sur un canal partagé (logique Hermes `_apply_channel_gating`). |
| `replyInThread` | boolean, défaut true | Les réponses du lead partent dans le fil (`root_id`) du message entrant. |
| `label` | string | Nom affiché, utile en multi-connexion (§5). |
| `actionsCallbackUrl` | string, optionnel | URL publique de swarm-os joignable par le serveur Mattermost. Active les boutons (§4.6). |

Le `configSchema` du plugin, global, porte `includeBotMessages` (défaut false) et `allowInsecureHttp`.

### 4.2 Provider et pool

`MattermostConnectorProvider implements ChannelConnectorProvider`, calqué sur `DiscordBotPool` (`packages/server/src/modules/discord/pool.ts`) :
- **Pool clé `${normalizedServerUrl}|${sha256(token)}`.** L'URL fait partie de la clé, car un token n'a de sens que pour un serveur donné. Chaque entrée garde un WS, le `bot_user_id` (`GET users/me`), un compteur de références, une `Map<channelId, Set<Sub>>` (fan-out comme `DiscordBotService.subscriptions`) et une promesse `starting` pour dédupliquer les démarrages concurrents.
- `subscribeOrch(config, sub)` :
  1. valider le config ;
  2. `getOrStart(key)` ;
  3. contrôler l'appartenance au canal (`GET channels/{id}/members/{bot}`). En cas d'échec, logguer un avertissement explicite : « le bot n'est pas membre du canal » ;
  4. enregistrer `sub` sous `channelId`.
- `unsubscribeOrch(orchId)` retire toutes les subs de l'orch et ferme le WS au dernier abonné. `stopAll()` ferme tout.
- Boucle WS : reconnexion avec backoff de 2 à 60 s et jitter. Un 401/403 arrête les tentatives et lève une alerte via `api.notify.custom` (le pendant du `_set_fatal_error` de Hermes). Au retour, rattrapage par `since`.
- Traitement de `posted` :
  1. ignorer `user_id == bot_user_id`, les `post.type` non vides (posts système) et les doublons ;
  2. vérifier l'allowlist ;
  3. ignorer les posts de bots, avec `GET users/{id}` et un cache de 60 s (comme Hermes) ;
  4. retrouver les subs via `post.channel_id` ;
  5. si `root_id` pointe vers une carte d'approbation, passer d'abord par `sub.tryConsumeApprovalReply` ;
  6. sinon, `sub.pushToLeadInbox(text, { from: 'mattermost:<sender_name>', sourceKind: 'mattermost', sourceMessageId: post.id, threadId: post.root_id || undefined })`.
- Accusé de réception : réaction ⏳ (`hourglass_flowing_sand`) via `POST /api/v4/reactions {user_id: bot, post_id, emoji_name}`, comme l'auto-⏳ du bot Discord.

### 4.3 Chemin sortant (outils MCP)

Avec un plugin nommé `mattermost`, les noms qualifiés `mattermost.<tool>` (`mcp-registry.ts`, l. 80) donnent :
- **`mattermost.send_message`** `{ text, root_id?, connector? }` → `{ post_id }`. Le lead peut poster à la racine. Un worker ne peut poster qu'avec `root_id`, comme `requireLeadOrThread` côté Discord. La racine est résolue par `GET posts/{id}` (piège « Invalid RootId » relevé par Hermes). Découpage à 4000 caractères, `props.disable_mentions`.
- **`mattermost.add_reaction`** `{ post_id, emoji? }`. Allowlist de statut : `hourglass_flowing_sand`, `eyes`, `arrows_counterclockwise`, `pray`, `tada`. Les emojis d'approbation sont exclus, comme pour `discord.add_reaction`.
- **`mattermost.upload_file`** `{ path, text?, root_id? }` : en phase 2 (voir §4.7).
- Il n'y a pas de `create_thread` : un fil Mattermost naît du premier `root_id`.

**Prérequis cœur :** `team.read_inbox` (`mcp/tools.ts`, environ l. 432 et 484) n'expose `source` que pour `kind: 'discord'`. Les messages du `slack-bridge` perdent donc déjà leur `ts` et leur fil. Il faut une forme générique `{ kind, message_id, thread_id?, thread_name?, connector_id? }`, en gardant `discord_message_id` pour la compatibilité.

### 4.4 Notifications système

`Spawner.notifierFor(role)` (`spawner/index.ts`, l. 492) ne construit un notifier par orch qu'à partir de `discord.webhookUrl`. Deux options :
- **(a) Cœur** : un `ConnectorNotifier` générique, qui appelle un seam optionnel `ChannelConnectorProvider.notify?(orchId, NotificationInput)`. Côté Mattermost, c'est un post du bot avec `props.attachments` (couleur, titre, champs). Recommandé, car il sert aussi Slack et les autres.
- **(b) Spécifique** : un champ `incomingWebhookUrl` en option. Le webhook entrant Mattermost accepte le format Slack (`text`, `attachments`) et resterait informatif seulement.

Les mêmes invariants que `DiscordWebhookNotifier` s'appliquent : timeout, aucune exception remontée, aucun token dans les URL.

### 4.5 Approbations (réponse et réaction)

- **Publication** : `sendToOrchChannel(orchId, text)` existe déjà et est consulté **en premier** par `notifyApprovalRequested` (`approvals/discord-notify.ts`). L'id du post est persisté par `store.setDiscordMessageId`. La colonne `discord_message_id` est mal nommée mais réutilisable telle quelle : les ids Mattermost font 26 caractères et ne collisionnent pas avec des snowflakes. Il faudra la renommer en `channel_message_id` lors de la généralisation. Le texte de `buildApprovalText` est en Markdown Discord (`**…**`), que Mattermost rend sans difficulté.
- **Réponse** : Mattermost n'a pas de « reply reference ». On considère comme réponse un post dont `root_id` est l'id de la carte, et on appelle `tryConsumeApprovalReply({ referenceMessageId: root_id, content, author })`. La confirmation part dans le fil, ou en **post éphémère** (`POST /api/v4/posts/ephemeral`) visible du seul approbateur.
- **Réaction** : à la publication, le bot pré-pose `white_check_mark`, `infinity` et `x`. L'événement `reaction_added` appelle `tryConsumeApprovalReaction({ messageId: post_id, emoji, reactor })`. Il faut **traduire le nom court en unicode** (`white_check_mark` → ✅, `infinity` → ♾, `x` → ❌), car `decisionForEmoji` (`approvals/reaction.ts`) compare des codepoints. Ignorer les réactions du bot lui-même et appliquer l'allowlist au `user_id` réacteur. Le nom exact `infinity` dans le jeu d'emojis Mattermost reste *(à vérifier)*.
- **Allowlist** : la décision n'est prise en compte que si l'auteur ou le réacteur figure dans `allowedUserIds`. Sinon, n'importe quel membre du canal pourrait approuver un `rm -rf`. Le Discord intégré **n'a pas** ce garde-fou (`bot.ts`, l. 513 : seul `author.bot` est filtré). C'est un écart à signaler, pas un modèle à suivre.

### 4.6 Boutons interactifs (optionnels)

Les « interactive message buttons » sont des `props.attachments[].actions[]` portant `integration: { url, context }`. Au clic, c'est le **serveur Mattermost** qui fait un POST vers `url`. Conséquences :
- l'URL doit être joignable **depuis le serveur Mattermost**, pas depuis Internet. Avec une instance sur le même LAN ou le même compose, aucune exposition publique n'est nécessaire ;
- si l'hôte est privé (`swarm-os:3000`, RFC1918), il faut l'ajouter à `ServiceSettings.AllowedUntrustedInternalConnections` ;
- côté swarm-os, la route s'enregistre via `api.http.registerPublicRouter` (`/public/plugins/mattermost/actions`, avant auth, capacité `http-public`).

**Sécurité** : les callbacks ne sont **pas signés** par Mattermost *(à vérifier : aucune signature HMAC documentée à ma connaissance)*. On place donc dans `context` un jeton HMAC propre à chaque approbation (secret stocké dans le KV du plugin, comparaison à temps constant, expiration), et on vérifie le `user_id` du corps contre l'allowlist. La réponse `{"update": {...}}` remplace la carte par l'état résolu.

Comme cela exige `actionsCallbackUrl`, les boutons s'ajoutent aux réactions sans les remplacer.

### 4.7 Threads et pièces jointes

- **Threads** : le `threadId` de l'inbox vaut `root_id`. Le `threadName` n'existe pas : prendre les 60 premiers caractères du post racine, en option et avec cache. Avec les Collapsed Reply Threads activés, seul l'affichage change, pas l'API.
- **Pièces jointes entrantes** : le texte de l'inbox ne porte que la mention `[fichier: nom (id)]`. Un outil `mattermost.download_file { file_id }` écrit ensuite le fichier dans le workspace de l'orch (en tenant compte du transport `ssh`), avec un plafond de taille. Ne rien télécharger avant le contrôle d'allowlist (règle Hermes).
- **Sortant** : `upload_file` lit un chemin du workspace, sans URL distante, ce qui supprime le risque SSRF.

### 4.8 Sécurité (récapitulatif)

- Allowlist fail-closed (IDs plutôt que usernames, qui sont renommables).
- Boucles : filtrage de `bot_user_id`, des `is_bot` et de `props.from_bot` (indice seulement, comme dans Hermes).
- Token masqué (`format: password`) et jamais loggué ; `serverUrl` en `https`.
- Les DM au bot sont ignorés par défaut, puisqu'aucun orch n'est lié au canal DM.
- Plafonds de taille : 4000 caractères en sortie, `maxMessageSizeBytes` déjà appliqué par `pushToLeadInbox`.
- Aucune signature de webhook à vérifier hors boutons (§4.6), puisque tout passe par le WS sortant.

## 5. Plusieurs connexions du même type par rôle

Plusieurs points de l'état actuel supposent **un seul connecteur par type** :
1. **UI** : `ConnectorsSection` (`RolesPage.tsx`, environ l. 1793) garde un brouillon *par type* (`d[c.type]`), et `RoleDialog.tsx` ne gère que Discord.
2. **Route** : la préservation du sentinel de mot de passe (`roles.ts`, environ l. 501) fait `previous.find(p => p.type === c.type)`. Avec deux connexions, le token de l'une écraserait celui de l'autre. Il faut un **`id` stable** par connecteur (uuid généré côté serveur à la création et conservé dans `connectors_json`) qui serve de clé de correspondance.
3. **Contrat provider** : `subscribeOrch` est appelé une fois par connecteur, mais `unsubscribeOrch(orchId)` ne connaît que l'orch, et le `slack-bridge` stocke `bindings` sous `orchId` (le second abonnement écrase le premier). Il faut ajouter `connectorId` (et `label`) dans `PluginOrchSubscription` et indexer les abonnements par `(orchId, connectorId)`. `unsubscribeOrch(orchId)` continue de tout détacher. ⚠️ Le champ doit aussi être propagé dans la reconstruction de la sub (`connector-registry.ts`) et dans le provider gardé (`plugins/api.ts`).
4. **Sortant** : `mattermost.send_message` reçoit un paramètre `connector` (id ou label), obligatoire s'il y a plusieurs connexions de ce type et implicite s'il n'y en a qu'une. Le `source.connector_id` de l'inbox indique au lead par où répondre.
5. **Approbations** : avec `sendToOrchChannel(orchId, text)`, la cible est ambiguë. Deux possibilités : un drapeau `approvals: true` par connecteur, ou une publication sur toutes les connexions avec plusieurs ids par approbation (table `approval_messages(approval_id, connector_id, message_id)` au lieu de la colonne unique). La première est plus simple, la seconde plus robuste.
6. **Spécificités Mattermost** : deux connexions avec le même bot sur le même serveur mais des canaux différents partagent **un seul WS** (clé de pool URL + token), et la route se fait par `channel_id`. Deux serveurs différents donnent deux WS. Le même canal lié à deux orchs passe par un fan-out, déjà prévu par le `Set<Sub>` par canal. Le `from` de l'inbox devient `mattermost:<label>:<user>` pour distinguer les sources.

## 6. Plan d'implémentation

**Étape 0 — généralisation du cœur, partagée avec Slack et les autres (2 à 3 j).**
- `id` et `label` par connecteur dans `roles/index.ts` et la route : génération, préservation des passwords par `id`, migration douce des rôles existants (id attribué à la lecture).
- `connectorId` dans `PluginOrchSubscription`, propagé dans `connector-registry.ts` et `plugins/api.ts`.
- `source` générique dans `team.read_inbox`.
- Seam optionnel `notify?` et `ConnectorNotifier` dans `notifierFor`.
- UI : liste de connecteurs avec « Ajouter » par type et formulaire généré par schéma (`GenericConnectorFields`).
- Tests : route (deux connecteurs du même type, préservation du sentinel par id), `connector-registry.test.ts` (propagation de `connectorId`), schéma de sortie de `read_inbox`.

**Étape 1 — plugin `mattermost`, entrant et sortant (2 j).** Client REST minimal (`fetch`), pool WS (`ws`), `subscribeOrch`, `unsubscribeOrch` et `stopAll`, allowlist, filtrage des bots, auto-⏳, `send_message`, `add_reaction`, rattrapage `since`.
- Tests (vitest) : faux serveur WS (`ws.WebSocketServer`) et faux REST (serveur HTTP local), à l'image de `discord/pool.test.ts` ; ils couvrent :
  - le partage d'un WS entre deux subs du même token ;
  - la fermeture au dernier abonné ;
  - le démarrage concurrent dédupliqué ;
  - la reconnexion avec backoff ;
  - l'arrêt sur 401 ;
  - le filtrage (propre post, post système, bot, hors allowlist, mauvais canal) ;
  - la résolution `root_id` ;
  - le découpage à 4000 caractères.

**Étape 2 — approbations (1 j).** `sendToOrchChannel`, pré-pose des réactions, `reaction_added` et réponses en fil vers les résolveurs, table nom court vers unicode, confirmation éphémère.
- Tests : une réaction ✅ venant d'un utilisateur autorisé résout l'approbation ; une réaction d'un utilisateur non autorisé est ignorée ; celle du bot est ignorée ; une réponse en fil « oui » est consommée et n'arrive pas dans l'inbox ; une réponse ambiguë passe dans l'inbox.

**Étape 3 — options (1 à 2 j).**
- Boutons interactifs : route publique, HMAC dans `context`, `update` de la carte. Tests : signature invalide refusée, expiration, `user_id` hors allowlist, idempotence.
- `upload_file` et `download_file`.
- Notifications via le seam `notify`.

**Étape 4 — documentation.** Ajouter à `docs/plugins.md` la création du bot account, l'ajout du bot à l'équipe et au canal, la récupération des IDs (`/api/v4/users/me`), l'upgrade WS du proxy, `NODE_EXTRA_CA_CERTS` et `AllowedUntrustedInternalConnections`.

## 7. Risques et questions ouvertes

- **Messages perdus pendant une coupure WS** : à couvrir par le rattrapage `since`. À arbitrer : faut-il rejouer dans l'inbox un message vieux de plusieurs heures après une longue panne ? Proposition : borner la fenêtre à 15 min.
- **Reverse proxy sans upgrade WS** : c'est la panne d'installation la plus fréquente. Le `subscribeOrch` doit logguer un diagnostic clair (handshake 400/426).
- **Signature des callbacks de boutons** : non confirmée, d'où le HMAC maison prévu. Les boutons restent optionnels.
- **Nom de l'emoji ♾ dans Mattermost** (`infinity`) et rendu des emojis personnalisés : *à vérifier sur une instance réelle*. En repli, utiliser `repeat` 🔁 pour « ne plus demander » et l'ajouter à la table de traduction.
- **Rate limiting** : `RateLimitSettings` est désactivé par défaut en auto-hébergé *(à vérifier)*, mais peut être actif chez certains clients. Gérer le 429 avec `Retry-After`.
- **Versions de serveur** : bot accounts depuis Mattermost 5.10, API v4 depuis 4.0. Le minimum à documenter reste *à fixer*, la version 7 ou plus semble raisonnable.
- **PAT et bot** : un PAT poste au nom d'un humain, et ses propres messages seraient filtrés comme « soi-même ». À recommander explicitement : le bot account.
- **Allowlist absente sur le Discord intégré** : incohérence de politique de sécurité entre connecteurs. À trancher globalement (fail-closed partout ?).
- **Approbations multi-connexions** (§5.5) : à décider entre un connecteur désigné et une diffusion à tous.
- **Plugin ou intégré** : si l'équipe préfère que toutes les plateformes Hermes apparaissent « par défaut » dans la section Connectors, la livraison du plugin pré-installé et activé dans l'image Docker l'obtient sans toucher au cœur.

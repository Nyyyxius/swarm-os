# Connecteur BlueBubbles (iMessage) — analyse de faisabilité

> Analyse en lecture seule, 2026-12. Référence : Hermes Agent `plugins/platforms/bluebubbles/`
> (`adapter.py`, `plugin.yaml`, `gateway_env.py`) et le serveur `BlueBubblesApp/bluebubbles-server`
> v1.9.12 (`packages/server/src/server/api/http/index.ts`, `passwordAuth.ts`, `routers/messageRouter.ts`).

## 1. Résumé

- **Faisable**, sans dépendance native : REST + Socket.IO v4 vers le serveur BlueBubbles du Mac.
- **Effort : M, environ 4 à 6 jours** pour un plugin complet (entrant, sortant, approbations par tapback ou réponse, tests). Il faut compter environ 1 jour de plus pour les correctifs « plusieurs connexions du même type » côté hôte, communs à toutes les plateformes (§5).
- **Recommandation : plugin** (`examples/plugins/bluebubbles-bridge` puis plugin officiel), **pas un connecteur intégré**. L'usage est de niche, il exige un Mac allumé en permanence, et la surface `ChannelConnectorProvider` couvre déjà tout ce qu'il faut, y compris les deux résolveurs d'approbation.
- **Transport recommandé : Socket.IO sortant** (swarm-os → Mac), contrairement à Hermes qui passe par un webhook entrant. Cela marche derrière un NAT ou dans Docker dès que le Mac est joignable.
- **Bloquant principal : matériel et compte.** Il faut un Mac allumé, une session ouverte et Messages.app connecté, idéalement avec un **identifiant Apple dédié**. Les tapbacks *sortants*, l'indicateur de saisie, les accusés de lecture et les réponses en fil exigent le Private API helper, donc une désactivation partielle de SIP.

## 2. Fonctionnement dans Hermes

| Aspect | Hermes (`adapter.py`) |
|---|---|
| Transport | **Sortant** : REST `httpx` vers `BLUEBUBBLES_SERVER_URL`. **Entrant** : serveur `aiohttp` local (`127.0.0.1:8645/bluebubbles-webhook`), enregistré au démarrage via `POST /api/v1/webhook {url, events:["new-message","updated-message"]}` et désenregistré à l'arrêt. Les doublons laissés par un crash sont nettoyés (`_find_registered_webhooks`). |
| Auth | Un seul **mot de passe serveur**, passé en `?password=` sur **chaque** requête REST. Le webhook entrant est authentifié par le même mot de passe en query string, car BlueBubbles ne peut pas poser d'en-tête. Comparaison `secrets_match` (temps constant), corps limité à 1 Mio, `access_log=None` pour ne pas journaliser le secret, masquage des URL dans les erreurs (`_safe_error`). |
| Démarrage | `GET /api/v1/ping`, puis `GET /api/v1/server/info`, qui fournit `private_api` et `helper_connected` et sert à activer les fonctions avancées. |
| Entrant | Événements `new-message`, `message`, `updated-message`. Sont ignorés : `isFromMe`, les **tapbacks** (`associatedMessageType` 2000-2005 ajout, 3000-3005 retrait) et les autres types. Le chat est identifié par `chatGuid` (ou `data.chats[0].guid` en v1.9+) et l'expéditeur par `handle.address`. Groupe si `;+;` figure dans le GUID. |
| Sortant | `POST /api/v1/message/text {chatGuid, tempGuid, message}`, avec un message par paragraphe et une limite de 4000 caractères. Si l'adresse est inconnue et que le Private API est actif : `POST /api/v1/chat/new`. La résolution adresse → GUID passe par `POST /api/v1/chat/query`, en correspondance stricte sur `chatIdentifier`. Le repli « participant » est volontairement exclu pour éviter qu'une réponse destinée à un DM fuie dans un groupe (#24157). |
| Fils | Pas de vrais fils. Une réponse en ligne utilise `method:"private-api", selectedMessageGuid` (Private API seulement). En entrée, `threadOriginatorGuid` est remonté comme `reply_to_message_id`. |
| Médias | Entrée : `GET /api/v1/attachment/:guid/download`, téléchargé **seulement si l'expéditeur est autorisé**. Sortie : `POST /api/v1/message/attachment` en multipart (`isAudioMessage` pour les mémos vocaux). Les `.caf` sont traités comme de l'audio. Un réveil par mot-clé vocal existe en option. |
| Markdown | Supprimé (`strip_markdown`), car iMessage n'affiche que du texte brut avec des liens nus. |
| Liste blanche | `BLUEBUBBLES_ALLOWED_USERS` (téléphones ou e-mails) ; `ALLOW_ALL_USERS` est réservé au dev. En groupe, `require_mention` utilise des regex de mot-clé, puisque iMessage n'a pas d'identité de bot mentionnable. |
| Particularité | L'accusé de lecture n'est envoyé **qu'aux expéditeurs autorisés**, car le compte est celui du propriétaire (#149024). |

**Hermes ne fait rien des tapbacks** : ils sont ignorés en entrée et jamais envoyés. Il n'existe donc aucun précédent d'approbation par tapback, et ce volet est à concevoir.

Points **non confirmés** :
- La forme exacte de `associatedMessageGuid`. Le préfixe `p:0/<guid>` ou `bp:<guid>` est à normaliser.
- Les tapbacks emoji libres d'iOS 18 (probablement type 2006 avec `associatedMessageEmoji`).
- Le fait que `message/text` sans Private API renvoie le **vrai** GUID. Le serveur attend le message envoyé (`MessagePromise` dans `messageRouter.ts`), donc c'est probable, mais à tester.

## 3. Équivalent Node.js

- **Pas de SDK officiel nécessaire** : `fetch` natif (Node 18+) pour le REST, et `socket.io-client@4` pour l'entrant. Le serveur tourne en `socket.io ^4.7.5` avec `allowEIO3: true` et les transports `websocket` et `polling`.
- **Auth Socket.IO** : `io(serverUrl, { query: { password }, transports: ['websocket'] })`. Le serveur vérifie le mot de passe dans `allowRequest` (`getSocketPassword(query)` lit `password`, ou `guid` en héritage), le revérifie à la connexion, et **bloque l'IP après plusieurs échecs** (`authThrottle`). Il faut donc éviter les boucles de reconnexion avec un mauvais mot de passe : backoff, et arrêt sur `connect_error` « Authentication failed ».
- **Événements écoutés** : `new-message`. Il faut ignorer `updated-message` pour le texte, car il signale livraison, lecture et modifications, sinon les messages entrent en double. On garde en plus un LRU de GUID vus. Côté serveur, `pingInterval` vaut 60 s et `pingTimeout` 2 min.
- **NAT et Docker** : la connexion part de swarm-os vers le Mac, donc **aucune URL publique côté swarm-os**. En revanche, le **Mac doit être joignable** depuis le conteneur. Les options : même LAN (`http://192.168.x.y:1234`), Tailscale, ou un tunnel *nommé* (Cloudflare ou ngrok à URL fixe). Les tunnels rapides de BlueBubbles changent d'URL à chaque redémarrage (l'URL n'est publiée que via Firebase) : à déconseiller.
- **HTTPS fortement recommandé** : le mot de passe circule en query string sur chaque requête.
- **Rattrapage** des messages manqués pendant une coupure : `POST /api/v1/message/query` avec `after: <timestamp>` et `chatGuid`. Les noms de paramètres sont **à vérifier**. C'est optionnel en v1.
- **Mode webhook (repli, façon Hermes)** : utile seulement dans le cas inverse, quand swarm-os a une URL publique mais que le conteneur ne peut pas joindre le Mac (Mac derrière un NAT). Route via `api.http.registerPublicRouter` (`/public/plugins/bluebubbles/hook?password=…`), enregistrement par `POST /api/v1/webhook`. **BlueBubbles ne signe pas ses webhooks** : la seule protection est le mot de passe en query string. Il faut donc une comparaison à temps constant, une limite de taille et une limite de débit.
- **Aucune dépendance native ni démon annexe côté swarm-os.** Côté Mac : BlueBubbles Server (app Electron) et, en option, le Private API helper (bundle injecté dans Messages.app, qui exige SIP partiellement désactivé).

## 4. Implémentation dans swarm-os

**Forme** : plugin `bluebubbles` (capabilities `connectors`, `mcp-tools`, `events`, éventuellement `http-routes` pour le mode webhook), sur le modèle de `examples/plugins/slack-bridge/index.js`.

**Schéma de connecteur** (`plugin.json` → `connectors[0].schema`) :

| Champ | Type | Rôle |
|---|---|---|
| `serverUrl` | string, requis | `https://mac.tailnet:1234`, normalisé : `http://` ajouté si absent, `/` final retiré. |
| `password` | string `format: password`, requis | Mot de passe serveur, masqué en lecture par `maskConnector`. |
| `chat` | string, requis | GUID (`iMessage;-;+1555…` ou `iMessage;+;chat123…`) ou adresse e-mail/téléphone, résolue une fois au subscribe par `chat/query` en correspondance stricte, comme Hermes. |
| `allowedHandles` | string, requis | Adresses autorisées, séparées par des virgules. **Fail-closed** : liste vide = aucun message accepté. Normaliser en E.164 pour les téléphones et en minuscules pour les e-mails. |
| `mentionPattern` | string, optionnel | Regex de mot-clé exigée en groupe. |
| `label` | string, optionnel | Nom lisible de la connexion, utilisé pour choisir la connexion dans les outils MCP (§5). |
| `transport` | `socket` \| `webhook`, défaut `socket` | Mode d'ingestion. |

**Provider** :
- `subscribeOrch(config, sub)` : obtient ou crée une connexion du pool, résout `chat` en GUID et ajoute la liaison `{orchId, chatGuid, allowlist, sub}`. `GET /api/v1/server/info` est mis en cache par serveur pour savoir si le Private API est disponible.
- `unsubscribeOrch(orchId)` retire **toutes** les liaisons de l'orch et ferme la socket quand le compteur de références tombe à 0.
- `stopAll()` ferme tout, et en mode webhook désenregistre les webhooks.

**Pool** : une socket par `sha256(serverUrl + password)`. On distribue ensuite par `chatGuid` vers les liaisons (`Map<chatGuid, Set<binding>>`), comme `DiscordBotPool` par jeton. Plusieurs rôles ou orchs peuvent partager un même Mac.

**Filtrage entrant** (dans cet ordre) :
1. Ignorer `isFromMe` (anti-boucle).
2. Ignorer les doublons par GUID.
3. Le `chatGuid` doit correspondre à une liaison.
4. L'expéditeur doit être dans `allowedHandles`, sinon le message est ignoré et journalisé avec masquage, **sans accusé de lecture**.
5. Si c'est un tapback, appliquer le routage des approbations ci-dessous.
6. Appliquer le mot-clé en groupe.
7. Sinon : `sub.pushToLeadInbox(text, { from: 'imessage:<handle>', sourceKind: 'bluebubbles', sourceMessageId: guid, threadId: threadOriginatorGuid })`.

**Chemin sortant (outils MCP réservés au lead, espace de noms du plugin)** :

| Outil | Rôle |
|---|---|
| `bluebubbles.send { text, reply_to?, connection? }` | Retrait du Markdown, découpage par paragraphe et à 4000 caractères. `reply_to` est utilisé seulement si le helper est connecté, sinon il est ignoré avec un avertissement. |
| `bluebubbles.send_file { path, caption?, connection? }` | Multipart vers `/api/v1/message/attachment`. Le chemin doit être lisible **par le processus serveur** : attention au transport `ssh`, où l'agent écrit sur l'hôte et non dans le conteneur. |
| `bluebubbles.react { message_guid, reaction, connection? }` | Optionnel, Private API seulement. |

**Notifications système** (`session.waiting`, `orchestrator.ended`, `session.exit_anomaly`) : `notify/` ne connaît que le webhook Discord. Le plugin s'abonne à `api.events.on(...)` et poste un texte court dans le chat lié. Il faut **vérifier quels `SwarmEventKind`** portent ces trois événements, et sinon ajouter un relais d'événements côté hôte.

**Approbations** : aucun changement du cœur n'est requis.
- Le provider implémente `sendToOrchChannel(orchId, text)` : il poste la carte, qui doit indiquer comment répondre (« 👍 approuver · ‼️ toujours · 👎 refuser, ou réponds 1/2/3 »), et renvoie le **GUID iMessage**. `notifyApprovalRequested` le stocke via `setDiscordMessageId`. La colonne `discord_message_id` est de fait générique ; on peut la renommer plus tard.
- **Réponse** : une réponse en ligne dont `threadOriginatorGuid` vaut le GUID de la carte devient `sub.tryConsumeApprovalReply({ referenceMessageId, content, author })`. Si le message est consommé, on poste `confirmation` et **on ne l'envoie pas dans l'inbox**.
- **Tapback** : on lit `associatedMessageType` après avoir retiré le préfixe de `associatedMessageGuid`, et on le traduit vers les emojis attendus par `modules/approvals/reaction.ts` :

  | Tapback | Type | Emoji transmis | Décision |
  |---|---|---|---|
  | 👍 like | 2001 | `✅` | approuver |
  | ‼️ emphasize (ou ❤️ love, 2000) | 2004 | `♾` | approuver et ne plus demander |
  | 👎 dislike | 2002 | `❌` | refuser |

  On appelle ensuite `sub.tryConsumeApprovalReaction({ messageId, emoji, reactor })`. Les retraits (3000-3005) et les autres tapbacks sont ignorés.
- **Lire un tapback ne demande pas le Private API**, il arrive comme un message. Seul l'*envoi* de tapbacks en a besoin, et le pré-remplissage des réactions façon Discord est impossible.
- ⚠️ `reaction.ts` ne vérifie pas l'auteur : **le plugin doit appliquer la liste blanche avant** d'appeler le résolveur, faute de quoi n'importe quel participant d'un groupe pourrait approuver.

**Pièces jointes entrantes (v1)** : on indique seulement les métadonnées dans l'inbox (`[pièce jointe : nom, mime, guid]`). L'outil `bluebubbles.fetch_attachment { guid }` télécharge le fichier dans un répertoire lisible par le lead, au choix `agentAssets.basePath` ou l'espace de travail, **à arbitrer**.

**Sécurité** :
- Mot de passe jamais journalisé : masquer `password=` dans les messages d'erreur de fetch et de socket.io.
- HTTPS recommandé, avec un avertissement en UI si l'URL est en `http://` hors réseau privé.
- Liste blanche fail-closed ; accusé de lecture uniquement pour les expéditeurs autorisés, comme Hermes.
- Mode webhook : comparaison à temps constant et corps limité à 1 Mio.
- Backoff sur les échecs d'authentification pour ne pas faire bloquer l'IP de swarm-os par le serveur.

## 5. Plusieurs connexions du même type par rôle

Cas d'usage : deux chats sur le même Mac (un DM avec l'opérateur et un groupe d'équipe), ou deux Macs.

Côté plugin :
- Le pool par serveur mutualise naturellement les sockets.
- Il faut un **ensemble de liaisons par orch**, pas une `Map<orchId, binding>` comme dans `slack-bridge`.
- Les outils MCP ont besoin d'un paramètre `connection` (le `label`), avec par défaut la première liaison.
- Si deux connecteurs pointent sur le même `(serveur, chatGuid)` pour le même orch, il faut dédupliquer pour éviter un double push.

Côté hôte, des problèmes génériques communs à toutes les plateformes :
1. `http/routes/roles.ts` (`previous.find(p => p.type === c.type)`) reprend le mot de passe masqué du **premier** connecteur du type. Avec deux connexions, la seconde héritera du mauvais mot de passe. Il faut un `id` stable par connecteur, ou une correspondance par index.
2. `Spawner.retroWireConnectorType` utilise `role.connectors.find(...)` et ne recâble que le premier connecteur du type. Il faut un `filter` plus une boucle.
3. `sendToOrchChannel(orchId, text)` n'a pas de sélecteur de connexion. Il faut décider où va la carte d'approbation : la première connexion, ou un champ `approvals: true` par connecteur, à ajouter au contrat.
4. `unsubscribeOrch(orchId)` reste correct, puisque le provider retire toutes les liaisons de l'orch.

## 6. Plan d'implémentation

1. **Hôte (commun, environ 1 j)** : `id` de connecteur (ou index) pour la fusion des mots de passe ; correctif de `retroWire` ; décision sur la connexion « canal d'approbation ». Tests : `roles.test` (deux connecteurs du même type, masquage et préservation), `spawner` (recâblage de N connecteurs).
2. **Client BlueBubbles (environ 1 j)** : `bb-client.ts`, qui couvre la normalisation d'URL, `ping`, `server/info`, `chat/query`, `message/text`, `message/attachment`, `message/react` et `attachment/download`, avec masquage des secrets. Tests avec un `fetch` simulé : masquage du mot de passe dans les erreurs, résolution stricte du chat (pas de repli participant), découpage par paragraphe.
3. **Pool Socket.IO (environ 1 j)** : connexion, backoff, arrêt sur erreur d'authentification, compteur de références, distribution par `chatGuid`, LRU de GUID. Tests avec un vrai serveur `socket.io` éphémère en local : auth refusée sans boucle, `new-message` distribué, `isFromMe` et `updated-message` ignorés, fermeture au dernier `unsubscribe`.
4. **Provider et filtrage (environ 1 j)** : liste blanche fail-closed, mot-clé en groupe, `pushToLeadInbox`. Tests : expéditeur hors liste, groupe sans mot-clé, deux orchs sur le même chat, deux connexions sur un même orch.
5. **Approbations (environ 0,5 à 1 j)** : `sendToOrchChannel`, routage des réponses et des tapbacks. Tests : 👍, ‼️ et 👎 vers les trois décisions ; retrait 3xxx ignoré ; tapback d'un handle hors liste refusé ; préfixes `p:0/` et `bp:` normalisés ; réponse consommée absente de l'inbox.
6. **Outils MCP, notifications et docs (environ 0,5 j)** : `send`, `send_file`, `react`, `fetch_attachment` ; abonnement aux événements ; section dans `docs/plugins.md` (prérequis Mac, Tailscale ou HTTPS, identifiant Apple dédié).
7. **Validation manuelle** sur un vrai Mac : sans helper (texte, tapbacks entrants, réponses) puis avec le helper (fils, réactions sortantes, indicateur de saisie).

## 7. Risques et questions ouvertes

- **Disponibilité matérielle** : Mac allumé 24 h/24, veille désactivée, **session utilisateur ouverte** (Messages.app a besoin d'une session graphique), redémarrage automatique de BlueBubbles Server. Une coupure du Mac est silencieuse : il faut un état de santé visible, par exemple un événement plugin et un statut dans l'UI.
- **Identifiant Apple** : avec le compte personnel de l'opérateur, ses propres messages arrivent en `isFromMe`, sont ignorés et ne peuvent donc pas piloter le lead. **Un identifiant Apple dédié au bot est quasi indispensable.** Le risque d'usage automatisé au regard des conditions Apple (restriction du compte) **n'est pas évalué**.
- **Private API** : désactiver SIP abaisse la sécurité du Mac. Sans le helper, pas de réponse en fil, pas de tapback sortant, pas d'indicateur de saisie ni d'accusé de lecture. L'approbation par tapback *entrant* reste possible.
- **Non confirmés** : GUID réel renvoyé par `message/text` sans Private API ; format de `associatedMessageGuid` ; tapbacks emoji d'iOS 18 (type 2006 ?) ; paramètres de `message/query` pour le rattrapage ; chiffrement optionnel des charges Socket.IO (réglage serveur `encryptComs`, à détecter et refuser clairement).
- **Joignabilité** : la plupart des déploiements Docker hors LAN imposeront Tailscale ou un tunnel nommé. C'est à documenter, et l'UI pourrait faire un test (`ping`) à l'enregistrement du rôle.
- **Blocage d'IP** par le serveur après plusieurs mauvais mots de passe : un rôle mal configuré peut bloquer swarm-os pour tous les rôles qui partagent ce Mac.
- **Pièces jointes et transport `ssh`** : où déposer les fichiers téléchargés pour que le lead, qui tourne sur l'hôte, puisse les lire ?
- **Nommage** : la colonne `approval_requests.discord_message_id` et `notifyApprovalRequested`, qui vit dans `discord-notify.ts`, sont désormais multi-plateformes. Un renommage est à planifier, mais il n'est pas bloquant.

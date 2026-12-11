# Connecteurs « divers » de Hermes : ntfy, A2A, Buzz, Photon, Raft, webhook, api_server

> Analyse en lecture seule, décembre 2026. Sources Hermes lues sur `NousResearch/hermes-agent@main` :
> `plugins/platforms/{ntfy,a2a,buzz,photon,raft}/` (adapter.py, plugin.yaml, README/DESIGN,
> `photon/sidecar/{package.json,index.mjs}`, `a2a/{protocol,security,tools}.py` survolés) et
> `gateway/platforms/{webhook,webhook_filters,webhook_ingress,webhook_delivery,api_server,api_server_runs}.py`.
> Côté swarm-os : `plugins/connector-registry.ts`, `plugins/api-types.ts`, `spawner/index.ts` (l.346-501),
> `roles/index.ts`, `notify/index.ts`, `approvals/reply.ts`, `http/main.ts`, `http/routes/orchestrators.ts`.

## 1. Résumé

- **Ce lot est hétérogène.** Une seule plateforme est une vraie messagerie de rôle (Photon/iMessage). Il y a un
  canal de notifications (ntfy), un protocole entre agents (A2A), deux intégrations de niche (Buzz, Raft) et
  deux briques génériques de la passerelle Hermes (webhook entrant/sortant, API compatible OpenAI).
- **À retenir** : ntfy comme *Notifier* (S, 1-2 j), webhook générique sortant (S, 1 j) puis entrant (M, 2-3 j),
  A2A (M/L, 4-6 j), Photon en plugin (M, 3-4 j).
- **À écarter pour l'instant** : Buzz, Raft, api_server (compatible OpenAI). swarm-os expose déjà une API REST.
- **Intégré ou plugin** : le webhook sortant et ntfy-notifier vont dans le noyau, à côté de `DiscordWebhookNotifier`.
  Webhook entrant, A2A et Photon vont en plugins (`/public/plugins/<nom>/*` est déjà prévu pour l'entrant).
- **Prérequis commun** : `unsubscribeOrch(orchId)` n'identifie pas la connexion. Plusieurs connexions du même type
  par rôle demandent soit un `connectorId` stable, soit une liste de connexions par orchestrateur côté provider (§5).

## 2. Ce que sont réellement ces adaptateurs (Hermes)

### 2.1 ntfy : notifications push, conversation minimale
- **Nature** : [ntfy](https://ntfy.sh), un service pub/sub HTTP de notifications push vers téléphone ou desktop.
  Il est auto-hébergeable. Ce n'est pas une messagerie : il n'y a **ni identité d'utilisateur, ni threads, ni réponse à un message**.
- **Transport** (`ntfy/adapter.py`) : en entrée, une connexion HTTP en streaming `GET {server}/{topic}/json`
  (NDJSON, keepalive d'environ 55 s, timeout de 90 s, reconnexion avec backoff de 2 à 60 s). Un 401 ou un 404 est fatal.
  En sortie, `POST {server}/{publish_topic}` avec un corps en texte brut tronqué à 4096 caractères, `X-Markdown` en option.
- **Auth** : `NTFY_TOKEN`. Un token est envoyé en Bearer, une valeur `user:pass` en Basic. Seul `NTFY_TOPIC` est requis.
  On peut aussi régler `NTFY_PUBLISH_TOPIC`, `NTFY_SERVER_URL` et `NTFY_HOME_CHANNEL` (cible des crons et notifications).
- **Sécurité** : le `title` est contrôlé par l'émetteur et n'est **jamais** utilisé pour l'autorisation.
  `user_id` vaut le topic, donc **un topic équivaut à un canal de confiance**. La vraie frontière, c'est un topic privé
  plus un token de lecture. La liste blanche `NTFY_ALLOWED_USERS` porte sur des **noms de topics**.
- **Anti-écho** : chaque publication sortante porte le tag `X-Tags: hermes-agent`, et l'entrée ignore ce tag.
  Les messages sont aussi dédupliqués par `id` (fenêtre de 300 s).
- **Absent dans Hermes** : médias, pièces jointes, boutons d'action ntfy (`X-Actions`), priorités et clics.
  Hermes ne s'en sert pas ; l'API ntfy les propose pourtant.

### 2.2 A2A : protocole Agent-to-Agent v1.0, pas une messagerie humaine
- **Nature** : le standard ouvert [A2A](https://a2a-protocol.org) (Linux Foundation). Il est interopérable avec
  LangChain, CrewAI, Google ADK, OpenClaw et d'autres Hermes. Il fonctionne dans les deux sens (`a2a/README.md`, `DESIGN.md`).
- **Entrée** : un serveur HTTP en stdlib (port 9900 par défaut) publie une *Agent Card* sur
  `/.well-known/agent-card.json` (les compétences sont générées depuis le registre d'outils). Il répond en JSON-RPC à
  `message/send`, `message/stream` (SSE), `tasks/get|list|cancel|subscribe` et `tasks/pushNotificationConfig/*`.
  La tâche entrante est injectée dans la **session vivante** (clé = `contextId`). La réponse de l'agent, via
  `adapter.send()`, résout un `Future` par tâche, sur lequel la requête HTTP est bloquée. Le délai `A2A_REPLY_TIMEOUT` est de 300 s.
- **Entrée/sortie (suite)** : si l'agent préfixe sa réponse par `[INPUT_REQUIRED]`, la tâche passe en `TASK_STATE_INPUT_REQUIRED`.
  Les callbacks *push* sont signés en HMAC-SHA256 (`X-A2A-Signature`) et protégés contre le SSRF.
- **Sortie** : cinq outils pour l'agent (`a2a/tools.py`) : `a2a_discover`, `a2a_call`, `a2a_list`, `a2a_history` et
  `a2a_orchestrate` (envoi en éventail à tous les pairs qui annoncent une capacité, modes all/first/best).
  Les pairs sont déclarés dans `a2a_agents` (url, auth bearer, timeout, capabilities).
- **Sécurité (`security.py`)** : sans token, écoute sur 127.0.0.1 seulement, avec `Host` loopback vérifié
  (anti-DNS-rebinding). `A2A_PEER_TOKENS=nom:tok` (comparés en temps constant) donnent l'identité authentifiée :
  limitation de débit, audit, propriété des tâches. `A2A_TRUSTED_PEERS` est obligatoire hors loopback. Filtres
  anti-injection en entrée, expurgation des secrets en sortie, plafond anti ping-pong (5 tours par contexte),
  audit JSONL, signature des Agent Cards vérifiée contre une JWKS (`A2A_TRUSTED_SIGNERS`).
- **Médias** : en entrée, les parts `file` et `data` sont rendues en texte. En sortie, les réponses sont du texte seulement.

### 2.3 Buzz : relais communautaire Nostr de Block
- **Nature** : Buzz (buzz.xyz) est la plateforme open source de Block pour la collaboration humains+agents, construite
  sur **Nostr**. Ses canaux ressemblent à des groupes NIP-29 : événements kind 9 pour le chat, 45001 et 45003 pour le
  forum, tag `#h` = canal (`buzz/adapter.py` l.74-80, l.1047).
- **Transport** : l'entrée passe par un WebSocket au relais, authentifié en **NIP-42** (`["AUTH", event]` signé
  secp256k1/BIP-340 dans `nostr_auth.py`, sans dépendance), puis `REQ` par canal. Un polling via CLI sert de repli.
  La sortie, les réactions, l'édition, la suppression et les fichiers passent **tous par le binaire `buzz` CLI**
  (`messages send --channel … --content -`, JSON en entrée et en sortie).
- **Auth** : `BUZZ_RELAY_URL` et `BUZZ_PRIVATE_KEY` (nsec ou hex), qui est le seul secret. `BUZZ_AUTH_TAG` (NIP-OA) est optionnel.
- **Fonctions** : threads (`BUZZ_REPLY_IN_THREAD`), mentions obligatoires dans les canaux (`require_mention`, les DM
  passent toujours), liste blanche par npub ou pubkey hex, réactions, médias limités au domaine du relais, gestion de la
  dérive de membres lors des `--mention`.
- **Non confirmé** : on ne sait pas si le relais accepte la publication directe d'un `EVENT` kind 9 signé, sans passer
  par le CLI. Hermes passe systématiquement par le CLI pour écrire.

### 2.4 Photon : iMessage via le service managé Photon Spectrum
- **Nature** : un connecteur **iMessage** (et « autres interfaces Spectrum ») via [Photon](https://photon.codes).
  Ce service managé gère les lignes iMessage, avec une offre gratuite sur lignes partagées. Pas besoin de Mac relais.
- **Transport** (`photon/README.md`) : un **flux gRPC sortant** longue durée via le SDK **`spectrum-ts`**, sans
  webhook ni URL publique. Comme ce SDK est TypeScript uniquement, Hermes lance un **sidecar Node**
  (`photon/sidecar/index.mjs`, `spectrum-ts@12.10.1` épinglé exactement, patch `postinstall`). Ce sidecar est
  joignable en loopback : `GET /inbound` (NDJSON), `POST /send|/send-attachment|/typing|/react|/send-poll|/send-effect`,
  protégés par le header `X-Hermes-Sidecar-Token`.
- **Auth** : `PHOTON_PROJECT_ID` et `PHOTON_PROJECT_SECRET`, obtenus par `hermes photon setup` (login appareil
  RFC 8628, création du projet, enregistrement du numéro). La liste blanche `PHOTON_ALLOWED_USERS` contient des numéros E.164.
- **Fonctions** : DM et groupes (mot d'éveil optionnel dans les groupes) ; médias et notes vocales en entrée
  (base64, 20 Mo max) et en sortie ; markdown, richlink, sondages, effets ; tapbacks 👀/👍/👎 (`PHOTON_REACTIONS`),
  routés vers l'agent sous la forme `reaction:added:<emoji>` ; accusés de lecture.
- **Limite** : une ligne partagée ou gratuite **ne peut pas initier** de conversation avec un numéro qui ne lui a jamais écrit.

### 2.5 Raft : rejoindre un espace Raft comme « agent externe »
- **Nature** : Raft (raft.build, auteur `botiverse`), un espace de travail qui accueille des agents externes.
  L'adaptateur **ne transporte aucun message** : `send()` ne fait rien (`raft/adapter.py` l.413-416).
- **Fonctionnement** :
  - Hermes ouvre un endpoint HTTP en loopback (`/wake`, `/activity`, `/activity/drain`, `/health`) et lance
    `raft --profile <p> agent bridge --wake-adapter wake-channel --wake-channel-endpoint http://127.0.0.1:<port>/wake`,
    authentifié par `RAFT_CHANNEL_TOKEN` ;
  - le bridge envoie des **indices de réveil sans contenu** : un corps qui contient `body`, `text` ou `message` est rejeté ;
  - Hermes injecte alors « Raft wake hint received… lance `raft manual get raft-cli-overview` » ;
  - **l'agent lit et répond lui-même via le CLI `raft`** depuis son shell ;
  - Hermes renvoie aussi à Raft la télémétrie d'activité de l'agent (`pre/post_tool_call`, `llm_call`), drainée par le bridge.
- **Auth** : `RAFT_PROFILE`, après un `raft agent login --server … --agent … --profile-slug …` fait à l'avance.

### 2.6 `gateway/platforms/webhook.py` : webhook entrant générique, avec livraison sortante
- **Nature** : un serveur aiohttp (port 8644) qui reçoit des **POST signés venant de services tiers** (GitHub,
  GitLab, Svix/AgentMail, Linear, Standard Webhooks, générique). Chaque événement devient un prompt pour l'agent.
- **Routes** (`platforms.webhook.extra.routes`) :
  - champs de base : `secret` (**obligatoire** ; `INSECURE_NO_AUTH` uniquement en loopback), `events` (filtre par
    header), `signature` (épingle le schéma), `prompt` (template `{chemin.json}`) ;
  - livraison : `deliver` (`log`, `github_comment` via `gh`, ou toute autre plateforme Hermes), `deliver_only` (le
    template rendu est le message, sans agent), `cron_job` (déclenche un cron existant) ;
  - filtres et scripts de transformation (`webhook_filters.py`), coalescence et `mirror_to_session` ;
  - routes dynamiques (`webhook_subscriptions.json`).
- **Sécurité** : HMAC par fournisseur ; le générique V1 (corps seul) est **refusé** car rejouable, V2 inclut un
  timestamp (fenêtre anti-rejeu). Idempotence par `delivery_id` (`X-GitHub-Delivery`, `svix-id`, `webhook-id`),
  limitation de débit par route (30/min), taille du corps plafonnée avant lecture.
- Ce n'est **pas un canal de conversation**. C'est un déclencheur d'événements, et la réponse part vers un autre canal.

### 2.7 `gateway/platforms/api_server.py` : API HTTP compatible OpenAI
- **Nature** : un serveur (port 8642) qui fait de Hermes un « modèle ». Il expose `/v1/chat/completions`,
  `/v1/responses`, `/v1/models` ainsi qu'une API d'exécution (`/v1/runs`, événements SSE, `…/approval`, `…/steer`,
  `…/stop`) et de sessions (`/api/sessions/*`, chat en streaming, fork). Le tout est protégé par `API_SERVER_KEY`.
- Les approbations passent par l'événement `approval.request` (choix once/session/always/deny) puis
  `POST /v1/runs/{id}/approval`. C'est le moyen de brancher Open WebUI ou LibreChat sur Hermes.
- Plus de 4 000 lignes plus ses modules : c'est l'API produit de Hermes, pas un adaptateur de messagerie.

## 3. Équivalents Node.js et contraintes réseau (NAT, Docker)

| Adaptateur | SDK / API Node | Sens de connexion | URL publique ? | Dépendance annexe |
|---|---|---|---|---|
| ntfy | `fetch` natif (streaming NDJSON) | **sortant** (stream HTTP) | non | aucune (ntfy.sh ou serveur ntfy) |
| A2A | `@a2a-js/sdk` 1.3.0 (Apache-2.0), ou JSON-RPC écrit à la main | entrée **entrante** et sortie sortante | **oui** pour être appelé (LAN/VPN suffit) | aucune |
| Buzz | `nostr-tools` 2.x + `ws` | sortant (WebSocket) | non | CLI `buzz` (Go/Rust ? non vérifié) sauf si l'écriture directe est possible |
| Photon | **`spectrum-ts`** (Apache-2.0, natif TS) | **sortant** (gRPC) | non | compte Photon ; aucun sidecar nécessaire en Node |
| Raft | `child_process` + endpoint loopback | sortant (le bridge interroge Raft) | non | CLI `raft` + login préalable, **dans l'environnement de l'agent** |
| webhook entrant | Express (déjà là) + `crypto.timingSafeEqual` | **entrant** | **oui** (ou tunnel : Cloudflare, Tailscale Funnel…) | aucune |
| webhook sortant | `fetch` | sortant | non | aucune |
| api_server | Express + SSE | entrant | selon l'usage | aucune |

Points saillants :
- **Photon est plus simple en Node qu'en Python.** Le sidecar Hermes existe uniquement parce que `spectrum-ts`
  est en TS ; dans swarm-os, le plugin l'importe directement. Il faudra quand même reprendre le pin exact et le
  patch `patch-spectrum-mixed-attachments.mjs` (ou vérifier qu'il n'est plus utile en 12.17).
- **A2A** : il faut vérifier que `@a2a-js/sdk` 1.3 parle bien le format **v1.0** (états `TASK_STATE_*`,
  `supportedInterfaces`). Hermes accepte aussi les formats 0.3, ce qui laisse une marge d'interopérabilité.
- Le webhook entrant et A2A en entrée sont les seuls éléments qui **exigent d'être joignables depuis l'extérieur**.
  C'est contraire au déploiement swarm-os typique (Docker derrière NAT). Il faut les documenter comme optionnels
  et désactivés par défaut.

## 4. Implémentation dans swarm-os

### 4.1 ntfy : d'abord un Notifier, ensuite un connecteur bidirectionnel
- **Notifications** : `NtfyNotifier implements Notifier` (`modules/notify/ntfy.ts`), branché par `notifierFor(role)`.
  Aujourd'hui, `notifierFor` ne sait faire que Discord (`spawner/index.ts` l.492-501) : il faut le généraliser en
  `CompositeNotifier`, qui diffuse aux N notifiers du rôle. `kind` → `Priority` (`ended`/`exit_anomaly` = high,
  `budget_exceeded` = urgent), titre → `Title`, lien UI → `Click` (jamais de token, plan §12), `Tags: swarm-os` (anti-écho).
- **Schéma** : `serverUrl` (défaut `https://ntfy.sh`), `topic` (requis), `publishTopic` (défaut = topic),
  `token` (**password**), `markdown` (bool), `inbound` (bool, faux par défaut).
- **Connecteur** (`inbound: true`) : `subscribeOrch` ouvre un stream `GET /{topic}/json` mutualisé par
  `(serverUrl, topic, token)` ; chaque `message` sans tag d'écho donne
  `pushToLeadInbox(text, {from: 'ntfy:<topic>', sourceKind: 'ntfy', sourceMessageId: id})`. Sortie : outil MCP
  `ntfy.send({ text, priority?, tags? })`. **Ni threads ni pièces jointes** au départ (`Attach: <url>` plus tard).
- **Approbations** : pas de « réponse à un message », or `ApprovalReplyInput.referenceMessageId` en exige un.
  Deux options :
  - (a) une syntaxe `approve <code>` / `deny <code>` publiée sur le topic d'entrée, ce qui demande un nouveau
    résolveur indexé par code court ;
  - (b) des boutons `X-Actions: http, Approuver, <publicUrl>/approvals/<id>/approve?sig=…`, mais seulement si
    `SWARM_OS_PUBLIC_URL` est joignable depuis le téléphone, avec un jeton signé à usage unique.
  À défaut, on met un `view` vers l'UI.
- **Sécurité** : par défaut, le topic **doit être privé**. On refuse `inbound` sans `token`, sauf case explicite
  « topic public, je comprends ». Sur ntfy.sh, un topic sans auth peut être lu et écrit par n'importe qui qui connaît son nom.

### 4.2 Webhook générique, en deux sens
- **Sortant (noyau)** : `GenericWebhookNotifier` POSTe `{kind, orchestrator, session?, approval?, ts}` vers `url`,
  signé selon **Standard Webhooks** (`webhook-id`, `webhook-timestamp`, `webhook-signature: v1,<b64 HMAC>`), avec
  timeout borné et sans exception propagée (invariants de `notify/index.ts`). Schéma : `url`, `secret`
  (**password**), `events` (multi-sélection des `NotificationKind`). Couvre n8n, Zapier, Home Assistant, Gotify.
- **Entrant (plugin)** : un connecteur `webhook-in` monté sur `registerPublicRouter` → `/public/plugins/webhook-in/<connectorId>`.
  - Schéma : `secret` (**password**, requis), `signature` (`github`|`gitlab`|`standard`|`linear`),
    `events` (filtre), `template` (`{repository.full_name}`…), `rateLimitPerMin` (30), `maxBodyBytes`.
  - Traitement : vérification HMAC sur le **corps brut** (il faut `express.raw` sur ce routeur, car le JSON parser
    global casserait la signature), puis fenêtre de timestamp, idempotence sur `delivery_id` (table plugin
    `plugin_webhook_in_seen`, TTL), puis `pushToLeadInbox(rendered, {from: 'webhook:<route>', sourceKind: 'webhook', sourceMessageId: deliveryId})`.
  - Le lead répond par ses autres connecteurs ou par ses outils (`gh`, etc.). **Pas d'outil sortant propre**,
    comme dans Hermes (`deliver`).
  - **Fail-closed** : sans secret, la route renvoie 404, et un V1 non horodaté est refusé.

### 4.3 A2A : plugin `a2a`, en deux sens
- **Entrée** : un connecteur par rôle sert une Agent Card sous `/public/plugins/a2a/<connectorId>/.well-known/agent-card.json`
  et un JSON-RPC sur `/public/plugins/a2a/<connectorId>/rpc`.
  - `message/send` donne `pushToLeadInbox(text, {from: 'a2a:<peer>', sourceKind: 'a2a', threadId: contextId, sourceMessageId: taskId})`.
  - La tâche reste `TASK_STATE_WORKING` jusqu'à ce que le lead appelle l'outil MCP **`a2a.reply({ taskId, text, inputRequired? })`**.
    Le modèle de swarm-os est asynchrone (inbox) : il faut donc préférer `message/stream` ou la notification push,
    et ne pas garder la requête HTTP bloquée 300 s.
  - Compétences de la carte : déclarées dans la config du connecteur. Pas d'exposition automatique des outils du lead.
- **Sortie** : outils MCP `a2a.discover`, `a2a.call`, `a2a.list` pour le lead, avec des pairs déclarés au niveau du
  plugin ou du connecteur (url, token **password**).
- **Schéma du connecteur** : `agentName`, `description`, `skills[]`, `peerTokens` (**password**, `nom:token,…`),
  `trustedPeers`, `publicUrl`, `maxPingPongTurns` (5), `pushSecret` (**password**).
- **Sécurité** : à reprendre de Hermes. Aucun token donne un connecteur inactif (le routeur public n'est pas
  « loopback », donc pas de mode sans auth). Le texte entrant est encadré comme non fiable. Le texte sortant est
  expurgé des secrets. SSRF bloqué sur les URL de push. Plafond anti-boucle par `contextId`.
- **Approbations** : sans objet. Un pair agent ne doit pas pouvoir approuver une action, donc pas de résolveur.
- **Intérêt propre à swarm-os** : deux instances swarm-os, ou un lead swarm-os et un agent ADK ou CrewAI, peuvent se
  déléguer des tâches. C'est l'équivalent inter-instances de `sendToLead`.

### 4.4 Photon (iMessage) : plugin `photon`
- **Schéma** : `projectId`, `projectSecret` (**password**), `allowedNumbers` (E.164, **requis**, fail-closed),
  `requireMention` + `mentionPatterns` (groupes), `markdown` (vrai), `reactions` (faux), `readReceipts` (vrai).
- **Pool** : une instance `Spectrum({ projectId, projectSecret })` par `projectId`. Un seul `app.messages` par
  projet (non vérifié : deux consommateurs du même projet se partagent-ils les messages ?). On aiguille vers les
  orchestrateurs par `space` (DM ou groupe) configuré.
- **Entrée** : `pushToLeadInbox(text, {from: 'imessage:+1555…', sourceKind: 'photon', sourceMessageId, threadId: spaceId})`.
  Les médias sont téléchargés dans `/data/media/…`, et le chemin est ajouté au texte (même convention que le
  plugin `discord-agent`).
- **Sortie** : outils `photon.send({ text, spaceId?, attachmentPath? })` et `photon.react`. `sendToOrchChannel` sert
  à poster la carte d'approbation.
- **Approbations** : tapback 👍/👎 sur la carte → `tryConsumeApprovalReaction` (mapping ✅/❌ à étendre), ou réponse
  « oui/non » → `tryConsumeApprovalReply` si Spectrum expose l'id du message cité (non vérifié).

### 4.5 Buzz et Raft : réalisables, mais écartés (voir §6)
- **Buzz** : un plugin `nostr-tools` (signature NIP-42 + `REQ`) pour l'entrée. Pour la sortie, soit le CLI `buzz`
  (à embarquer dans l'image Docker, non vérifié pour arm64), soit la publication directe d'événements kind 9
  (non confirmé). Liste blanche par npub. Threads via les tags `e`.
- **Raft** : le modèle colle pourtant bien à swarm-os, puisque les agents ont un shell et utilisent un CLI.
  Le connecteur lance `raft agent bridge` et transforme chaque réveil en `pushToLeadInbox('Raft wake hint…')`.
  Mais le CLI `raft` et son login doivent exister **là où tourne l'agent** : conteneur, ou hôte en transport ssh
  (Windows compris depuis la v0.12). Et la télémétrie d'activité n'a pas d'équivalent simple.

## 5. Plusieurs connexions du même type par rôle

- **Point commun bloquant** : `ConnectorRegistry.unsubscribeAll(orchId)` et `provider.unsubscribeOrch(orchId)` n'ont
  pas d'identifiant de connexion. Chaque provider doit donc garder `Map<orchId, Subscription[]>`. Il faut en plus un
  **`id` stable par connecteur** dans `connectors_json`, généré à la création dans `roles.ts`, pour trois usages :
  les URL publiques (`webhook-in`, `a2a`), la déduplication, et l'outil MCP qui doit choisir sa connexion.
- **ntfy** : N topics donnent N streams, mutualisés si deux rôles partagent `(server, topic, token)`. Un topic
  d'entrée partagé entre deux orchestrateurs livre le message aux deux : il faut le signaler dans l'UI.
  `ntfy.send` prend un `connection?` (par défaut, la première).
- **Notifiers** : N notifiers par rôle (Discord + ntfy + webhook…), diffusés par `CompositeNotifier`. Il faut
  décider si une connexion ntfy « inbound » sert aussi de notifier (proposition : case `notify: true` par connexion).
- **webhook-in** : N routes par rôle, chacune avec son secret, son template et son filtre. C'est l'usage naturel
  (GitHub + Linear sur le même rôle).
- **A2A** : N connecteurs signifient N Agent Cards (un même lead exposé sous deux identités). Utilité faible :
  **limiter à un par rôle** au début. Les pairs sortants, eux, sont une liste.
- **Photon** : un seul `projectId` par rôle suffit. Plusieurs projets veulent dire plusieurs lignes iMessage :
  le cas est rare mais fonctionne avec le pool.

## 6. Classement

| Adaptateur | Catégorie | Décision |
|---|---|---|
| **Photon (iMessage)** | **Connecteur de rôle** (messagerie conversationnelle) | **Retenir**, en plugin, priorité moyenne. Seul accès iMessage sans Mac. Dépend d'un service tiers. |
| **A2A** | **API générique agent↔agent** | **Retenir** en plugin, en distinguant « exposer un rôle » (connecteur) et « appeler des pairs » (outils MCP). Ce n'est pas un canal humain. |
| **ntfy** | **Notifications** (bidirectionnel minimal en option) | **Retenir** : d'abord en notifier noyau, puis en connecteur simple. Coût faible, gros gain pour qui n'a pas Discord. |
| **webhook.py (entrant)** | **API générique / déclencheur d'événements** | **Retenir** en plugin `webhook-in` (GitHub, CI, Linear vers l'inbox du lead). Exige une URL publique. |
| **Webhook sortant** (implicite dans Hermes via `deliver`) | **Notifications** | **Retenir** dans le noyau (`GenericWebhookNotifier`). Ouvre la porte à n8n, Home Assistant, Gotify… |
| **api_server.py** | **API produit** (compatible OpenAI) | **Écarter** comme connecteur. swarm-os a déjà son REST (`POST /orchestrators/:id/broadcast`, `sendToLead` côté plugin). Une façade « chat completions » vers un lead asynchrone serait un produit à part (L, plus de 8 j). |
| **Buzz** | Connecteur de rôle de niche (Nostr) | **Écarter pour l'instant** : audience restreinte, CLI externe, protocole qui bouge (kinds « en attente de sémantique »). |
| **Raft** | Intégration d'espace de travail propriétaire | **Écarter**. Peu de transport, prérequis CLI et login dans l'environnement de l'agent, protocole du bridge non documenté publiquement. À reconsidérer sur demande. |

## 7. Plan d'implémentation

1. **Socle multi-connexions** (pour tous les connecteurs, prérequis du §5), 1 j :
   - un `id` stable par connecteur (migration de `connectors_json` existant) ;
   - `Map<orchId, Sub[]>` dans les providers ;
   - `notifierFor(role)` remplacé par un `CompositeNotifier` construit depuis tous les connecteurs qui portent des notifications.
   - Tests : `roles.test.ts` (ids générés et conservés au PUT, mots de passe masqués), `connectors.test.ts`
     (deux connexions du même type, désinscription complète).
2. **`GenericWebhookNotifier`**, 1 j. Tests : signature Standard Webhooks (vecteur connu), filtre `events`,
   timeout qui n'échoue jamais, aucun token dans le corps.
3. **`NtfyNotifier`**, puis connecteur ntfy `inbound`, 1,5 j.
   - Tests : mapping kind → priorité ; stream NDJSON simulé (keepalive, `message`, écho ignoré, doublon ignoré) ;
     401/404 fatals sans boucle ; reconnexion avec backoff ; refus de `inbound` sans token ; troncature à 4096.
4. **Plugin `webhook-in`**, 2-3 j.
   - Tests : HMAC GitHub, GitLab et Standard (valide, invalide, timestamp périmé, V1 refusé) ; corps brut préservé ;
     idempotence ; limite de débit ; corps trop gros refusé avant lecture ; template avec clé manquante ; route sans secret → 404.
5. **Plugin `a2a`**, 4-6 j.
   - Choisir d'abord entre `@a2a-js/sdk` et l'implémentation maison, après un test d'interopérabilité contre un
     Hermes `a2a` réel et un exemple ADK.
   - Tests : Agent Card ; `message/send` vers l'inbox ; `a2a.reply` qui termine la tâche ; `input-required` ;
     annulation ; plafond de ping-pong ; auth par pair et `trustedPeers` ; signature HMAC du push et SSRF bloqué ; expurgation.
6. **Plugin `photon`**, 3-4 j : allowlist E.164 fail-closed, routage par space, médias, tapback vers une approbation.
   Faire un essai réel sur l'offre gratuite avant de s'engager.

## 8. Risques et questions ouvertes

- **Exposition réseau** : `webhook-in` et A2A en entrée exigent un `SWARM_OS_PUBLIC_URL` joignable. La route publique
  passe **avant** l'auth (`http/main.ts`) : chaque handler doit être fail-closed. Faut-il prévoir un port d'écoute
  séparé pour ne pas exposer l'UI ?
- **ntfy.sh public** : un nom de topic suffit pour lire et écrire. Sans token, c'est une porte d'injection de prompt
  dans le lead. Il faut l'interdire en entrée par défaut.
- **Approbations hors Discord** : `ApprovalReplyInput` est calqué sur Discord (`referenceMessageId`). ntfy et le
  webhook n'ont pas de réponse liée : il faut décider d'un format par code court et d'un résolveur commun.
- **A2A et inbox asynchrone** : comment tenir une tâche ouverte tant que le lead n'a pas appelé `a2a.reply`
  (timeout, relance, persistance au redémarrage) ? Le format v1.0 de `@a2a-js/sdk` 1.3 est à vérifier.
- **Photon** : dépendance à un service tiers (tarifs, conditions des lignes partagées, télémétrie du SDK à
  désactiver) ; SDK aux majeures cassantes (de v2 à v12) ; correctif `postinstall` peut-être encore nécessaire.
  Non vérifié : `app.messages` accepte-t-il plusieurs consommateurs par projet ?
- **Buzz et Raft** : la disponibilité de leurs CLI pour linux/arm64 dans l'image multi-arch n'est pas vérifiée.
- **api_server** : si l'utilisateur veut brancher Open WebUI sur une équipe, il faut un chantier séparé (façade
  `/v1/chat/completions` qui attend une réponse du lead), hors du périmètre « connecteurs ».

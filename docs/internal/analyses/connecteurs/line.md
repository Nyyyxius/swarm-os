# Connecteur LINE : analyse de faisabilité

> Analyse en lecture seule, décembre 2026. Référence : Hermes Agent `plugins/platforms/line/` (adapter.py, plugin.yaml).
> Les points marqués **[NC]** ne sont pas confirmés (ni par le code Hermes ni par une doc lue).

## 1. Résumé

- **Faisable**, mais c'est le connecteur le plus contraint côté réseau : LINE ne propose **que le webhook HTTPS entrant**. Il n'y a ni socket sortant ni polling. Derrière un NAT ou en Docker, il faut une URL publique (tunnel ou reverse proxy).
- **Effort : M, environ 4 à 6 jours** pour texte, approbations, allowlist et plusieurs connexions. Compter 1,5 à 2 jours de plus pour les médias sortants et les notifications système.
- **Recommandation : plugin** (`examples/plugins/line-bridge` puis un plugin officiel), pas un connecteur intégré. Le socle existe déjà : `registerPublicRouter` donne `/public/plugins/<name>/*` sans auth avec `req.rawBody`, et `connectors.register` + `mcp.registerTool` couvrent le reste. Il faut deux petites extensions du cœur, pour les boutons d'approbation et la persistance de l'identifiant de message (§4).
- Point d'attention économique : le **push** est payant ou limité par un quota mensuel. Le connecteur doit privilégier le reply token, qui est gratuit, et rendre les notifications système optionnelles.

## 2. Fonctionnement dans Hermes

Fichiers lus : `plugins/platforms/line/adapter.py` (1002 lignes) et `plugins/platforms/line/plugin.yaml`.

- **Transport** : serveur `aiohttp` propre à l'adaptateur. Il écoute sur `LINE_PORT` (8646 par défaut) à `POST /line/webhook`, avec en plus `GET /line/webhook/health` et `GET /line/media/<token>/<name>`. Corps plafonné à 1 MiB.
- **Bibliothèque** : aucune. `_LineClient` est un client REST maison (commentaire « no line-bot-sdk dependency »). Endpoints utilisés : `/v2/bot/message/reply`, `/message/push`, `/chat/loading/start`, `api-data.line.me/.../content` et `/v2/bot/info`.
- **Identifiants** : `LINE_CHANNEL_ACCESS_TOKEN` (jeton longue durée de la console) et `LINE_CHANNEL_SECRET` (clé HMAC). Ce sont les deux seuls champs obligatoires, tous deux de type password. Un verrou par hash du token garantit un seul profil par canal.
- **Signature** : `verify_line_signature` calcule `base64(HMAC-SHA256(secret, corps brut))` et le compare en temps constant à `X-Line-Signature`. Si la signature est invalide, la réponse est 401 avant tout parsing JSON.
- **Entrant** : événements `message`, `postback`, `follow/unfollow/join/leave` (journalisés seulement). Le traitement est le suivant :
  - dédup par `webhookEventId`, parce que LINE relivre en cas de réponse non 2xx ;
  - filtre des auto-échos via le `userId` du bot ;
  - texte transmis tel quel ;
  - image, audio, vidéo et fichier téléchargés via l'API content et mis en cache local ;
  - sticker et location convertis en texte inerte.
- **Sortant** : `_send_messages` consomme le **reply token** stocké par chat (TTL interne de 50 s, sous les ~60 s de LINE). En cas d'échec ou d'expiration, il bascule sur le **push**. Les messages sont envoyés par lots de 5 au maximum par appel. Le texte est découpé à 4500 caractères (limite dure de 5000 par bulle) et le Markdown est retiré (`strip_markdown_preserving_urls`).
- **Astuce « slow LLM »** : au-delà de 45 s, l'adaptateur dépense le reply token sur une bulle Template Buttons avec une action **postback**. Le tap de l'utilisateur produit un nouveau reply token gratuit qui livre la réponse mise en cache (PENDING, puis READY, puis DELIVERED). L'objectif est d'éviter le push payant. Le `request_id` est vérifié par rapport au chat d'origine.
- **Threads** : aucun. LINE n'a pas de fils. Le `chat_id` vaut `U…` (DM), `C…` (groupe) ou `R…` (room).
- **Médias sortants** : LINE n'accepte que des **URL HTTPS publiques**. Hermes sert donc les fichiers locaux sous un jeton aléatoire avec TTL de 30 min, après vérification des racines autorisées. `LINE_PUBLIC_URL` est obligatoire derrière un tunnel. Limites : image 10 MB, audio et vidéo 200 MB.
- **Vocal** : l'audio entrant est traité comme VOICE (chemin STT). Indicateur « loading » disponible en DM uniquement.
- **Liste blanche** : trois listes distinctes, `LINE_ALLOWED_USERS`, `_GROUPS` et `_ROOMS`. Elle est fail-closed : sans liste, tout est rejeté, sauf si `LINE_ALLOW_ALL_USERS`, réservé au développement, est activé.
- **Pas d'édition de message** côté LINE (`REQUIRES_EDIT_FINALIZE=False`).

## 3. Équivalent Node.js

- **SDK** : `@line/bot-sdk` (officiel, TypeScript, v9+ avec des clients générés `messagingApi.MessagingApiClient` et `MessagingApiBlobClient`, plus `validateSignature`). Il est pur JS, sans dépendance native. L'alternative est `fetch` brut, comme Hermes : 5 endpoints suffisent. Je recommande le SDK pour les types des événements et des messages, avec `validateSignature(rawBody, secret, sig)` ou un simple `crypto.createHmac` + `timingSafeEqual`.
- **Réseau, point crucial** : LINE exige un webhook HTTPS joignable avec un certificat valide. Il n'existe **aucun mode sortant** équivalent à la Gateway Discord ou au Socket Mode de Slack. Options pour swarm-os en Docker derrière NAT :
  1. reverse proxy existant (Caddy, Traefik) vers `/public/plugins/line-bridge/webhook/<connId>` ;
  2. tunnel : `cloudflared` (Cloudflare Tunnel), Tailscale Funnel ou ngrok, sous forme de service annexe dans le `docker-compose` ;
  3. relais tiers (par ex. un Worker qui stocke puis expose en polling) : trop complexe, à écarter.

  `SWARM_OS_PUBLIC_URL` existe déjà (`config.ts:1023`). Le plugin peut s'en servir pour afficher l'URL à coller dans la console LINE, voire la **configurer automatiquement** via `PUT /v2/bot/channel/webhook/endpoint` puis `POST /v2/bot/channel/webhook/test`. Ces deux endpoints sont dans l'API **[NC : à valider en essai]**.
- **Express et rawBody** : `express.json({ verify })` (`http/main.ts:186`) remplit déjà `req.rawBody`. Le content-type LINE est `application/json; charset=utf-8`, donc il est parsé. Le routeur public est monté **avant** l'auth (`main.ts:344-352`). Aucune modification du serveur n'est nécessaire pour l'entrée.
- **Réponse rapide** : il faut répondre 200 immédiatement et traiter de façon asynchrone, sinon LINE relivre (si la redelivery est activée).

## 4. Implémentation dans swarm-os

### Schéma de config (`connectors.register('line', provider, { schema })`)

| Champ | Type | Rôle |
|---|---|---|
| `channelAccessToken` | string, `format: password` | Bearer de l'API |
| `channelSecret` | string, `format: password` | HMAC `X-Line-Signature` |
| `targetId` | string | Chat lié : `U…`, `C…` ou `R…` (équivalent de `channelId`) |
| `allowedUserIds` | string (CSV) | Allowlist des expéditeurs, **fail-closed** |
| `allowAllUsers` | boolean | Dev seulement, désactive l'allowlist |
| `pushNotifications` | boolean (défaut false) | Autorise le push payant pour les notifications système |
| `connectionId` | string, lecture seule | Généré, sert de suffixe à l'URL du webhook |

Le masquage des mots de passe (`routes/roles.ts`) s'applique automatiquement via `format: password`.

### Provider

- **Pool par `channelAccessToken`**, sur le modèle de `discord/pool.ts`. Une entrée de pool correspond à un canal LINE : client API, secret, dédup `webhookEventId` (LRU d'environ 1000 entrées), table `chatId → reply token + expiry`, `botUserId`, et `Map<orchId, sub>`.
- **`subscribeOrch(config, sub)`** : récupère ou crée l'entrée du pool (appel `GET /v2/bot/info` pour valider le token et obtenir `botUserId`), puis enregistre `targetId → orchId`. La route publique est unique (`/webhook/:connId`) et enregistrée une seule fois à l'`activate`.
- **`unsubscribeOrch(orchId)`** retire l'orch et ferme l'entrée du pool si elle n'a plus d'abonné. **`stopAll()`** vide tout. Il n'y a pas de socket à fermer, seulement l'état.
- **Webhook** :
  1. vérifier la signature avec le secret de `connId` ;
  2. répondre 200 ;
  3. pour chaque événement : dédup, filtre auto-écho, allowlist, puis `sub.pushToLeadInbox(text, { from: 'line:<displayName|userId>', sourceKind: 'line', sourceMessageId: message.id, threadId: chatId })`.

  Le nom affiché vient de `GET /v2/bot/profile/{userId}` ou `/group/{gid}/member/{uid}`, mis en cache. **[NC]** En groupe, la disponibilité du `userId` et du profil dépend du consentement ou de l'amitié de l'utilisateur.

### Sortant (MCP, `leadOnly`)

- **`line.send`** `{ text, quote_message_id? }`. Il consomme le reply token du chat s'il reste valide (< 50 s), sinon il passe au push. Il retourne `{ ok, messageId, via: 'reply'|'push' }` (la réponse de LINE contient `sentMessages[].id`). Découpage à 4500 caractères, au plus 5 bulles, Markdown retiré.
- **`line.send_image`** `{ url }`. Il n'accepte qu'une URL HTTPS publique. Servir des fichiers locaux supposerait une route publique à jeton (TTL et racines autorisées, comme Hermes), donc une phase ultérieure.
- Pas de `create_thread` ni de `add_reaction` : LINE ne permet pas à un bot de réagir **[NC]**.
- **Reply token et lead lent** : le lead met souvent plus de 60 s à répondre, donc le push sera la règle, pas l'exception. Deux options :
  - **(a)** reprendre l'astuce postback d'Hermes : à T+45 s, envoyer « réponse prête, toucher pour afficher » ;
  - **(b)** accepter le push et le journaliser.

  Je recommande (b) par défaut et (a) en option, parce que (a) ajoute un état de cache et une UX déroutante pour un agent qui envoie plusieurs messages.

### Notifications système

Aujourd'hui, `spawner/index.ts:486-497` construit un notifier **Discord uniquement** à partir du `webhookUrl`. LINE n'a pas d'« incoming webhook » sortant, donc chaque notification est un **push payant**. Deux voies :
- court terme : rien (les notifications restent sur Discord ou l'UI) ;
- ensuite : une seam optionnelle `ChannelConnectorProvider.notify?(orchId, input)` que le spawner compose avec le notifier existant, désactivée par défaut côté LINE (`pushNotifications: false`).

### Approbations

- **Réponse citée** : un webhook `message.text` porte `quotedMessageId` quand l'utilisateur répond en citant un message (fonction « Reply » de LINE, ajoutée à l'API en 2023, **[NC : vérifier la présence en groupe]**). Ce cas correspond directement à `sub.tryConsumeApprovalReply({ referenceMessageId: quotedMessageId, content, author })`. Pour que la correspondance fonctionne, `sendToOrchChannel` doit renvoyer `sentMessages[0].id`.
- **Boutons (recommandé)** : Quick Reply (13 puces au maximum, elles disparaissent au message suivant) ou Template Buttons (4 actions, persistants dans l'historique). Les actions sont des **postback** `data = "appr:<nonce>:approve|always|deny"` (300 caractères au maximum). **Problème** : un événement postback ne contient **pas** l'ID du message source. Or les deux résolveurs existants indexent sur `messageId`. Deux options :
  - **sans toucher au cœur** : le provider garde la table `nonce → messageId` (après `sentMessages[0].id`) et convertit le postback en `tryConsumeApprovalReaction({ messageId, emoji: '✅'|'♾️'|'❌', reactor })`. Ça fonctionne mais c'est détourné ;
  - **propre** : ajouter `PluginOrchSubscription.tryConsumeApprovalAction?({ approvalId, decision, dontAskAgain, actor })` et étendre `sendToOrchChannel(orchId, text, opts?: { approval?: { id } })` pour que le provider sache qu'il doit ajouter les boutons. Ne pas oublier de **transmettre la nouvelle méthode** dans `plugins/api.ts` et dans la reconstruction du sub (avertissements dans `api-types.ts:278` et `:312`).
- Le postback fournit un **reply token gratuit**, qu'il faut utiliser pour la confirmation (`confirmation` du résolveur).
- `store.setDiscordMessageId` (`approvals/discord-notify.ts`) est nommé et typé pour Discord. Il convient pour un seul connecteur, mais il faut le généraliser (voir §5).

### Threads et pièces jointes

- **Threads** : `threadId = chatId`, pour que le lead sache où il parle. Il n'y a pas de sous-fils.
- **Pièces jointes entrantes** : `MessagingApiBlobClient.getMessageContent(id)`. Le contenu expire côté LINE **[NC : délai]**. On l'écrit dans le workspace de l'orch, ou on le passe en `[image: <chemin>]` dans le texte. Plafonds : 10 MB pour les images, 200 MB pour l'audio et la vidéo.

### Sécurité

- Vérification HMAC sur `req.rawBody` **avant** tout parsing de `events`, avec `timingSafeEqual`, des longueurs égales, et un secret vide considéré comme un rejet.
- Route `/:connId` : un `connId` inconnu renvoie 404 sans indiquer s'il existe. Il ne faut jamais choisir le secret à partir du champ `destination` du payload, qui n'est pas authentifié avant vérification.
- Allowlist fail-closed sur le `userId`, plus le `targetId` lié. Les événements venant d'un autre chat sont ignorés, ce qui évite qu'une invitation du bot dans un groupe tiers injecte du texte dans l'inbox du lead.
- Dédup `webhookEventId` et ignorer `deliveryContext.isRedelivered` déjà traités.
- Texte inbound marqué comme provenant d'un humain externe : il ne contient aucune instruction système.

## 5. Plusieurs connexions du même type par rôle

- **Un canal LINE correspond à un bot et à une seule URL de webhook**. Avec N connexions, il faut N URL : `/public/plugins/line-bridge/webhook/<connId>`. Le `connId` stable doit être généré à la création et persisté dans `config`. Le dériver du hash du token ferait changer l'URL à chaque rotation du token.
- `ChannelConnectorProvider.unsubscribeOrch(orchId)` et `sendToOrchChannel(orchId, …)` sont **indexés par orch**. Avec deux connexions LINE sur le même rôle, le provider doit indexer `orchId → Set<connId>`, et `line.send` doit accepter un `connection` (ou `target_id`) optionnel, obligatoire s'il y a plus d'une connexion. Ce problème est commun à toutes les plateformes. Il faudrait passer un identifiant de connexion dans `subscribeOrch` (le spawner connaît l'index du connecteur dans `role.connectors`).
- Approbations : `discord-notify.ts` poste via **le premier** connecteur plugin qui répond, puis `setDiscordMessageId` ne stocke **qu'un** ID. Pour poster sur deux canaux LINE, il faut une table `approval_messages(approval_id, connector_key, message_id)`.
- Même token dans deux connexions (deux `targetId` d'un même bot) : le pool est mutualisé et le routage entrant se fait par `targetId`. Si deux orchs lient le même `targetId`, on duplique vers les deux (comportement de Discord) ou on refuse à la validation : **à trancher**.
- Quota push : il est **par canal**. Deux connexions sur le même canal partagent le quota.

## 6. Plan d'implémentation

1. **Plugin squelette** `examples/plugins/line-bridge` : manifest (permissions `connectors`, `mcp`, `http-public`), schéma, `registerPublicRouter` avec `POST /webhook/:connId` et `GET /webhook/:connId/health` (0,5 j).
2. **Signature et dédup** : `verifyLineSignature(raw, sig, secret)` en module pur (0,5 j).
3. **Pool et provider** : subscribe, unsubscribe, stopAll, `getBotInfo`, routage par `targetId`, allowlist, `pushToLeadInbox`, cache des profils (1 j).
4. **Sortant** : `line.send` avec reply token en premier et push en repli, découpage et retrait du Markdown, `sendToOrchChannel` renvoyant `sentMessages[0].id` (1 j).
5. **Approbations** : réponse citée via `tryConsumeApprovalReply`, puis postback via la seam `tryConsumeApprovalAction` (cœur) ou l'adaptateur nonce vers réaction (1 à 1,5 j).
6. **Plusieurs connexions** : `connId`, routage `orch → Set<connId>`, paramètre `connection` dans les outils MCP (0,5 j, plus la partie cœur commune aux autres plateformes).
7. **Doc opérateur** : console LINE (désactiver les « auto-reply messages », activer « Use webhook »), tunnel `cloudflared` dans `docker-compose`, `SWARM_OS_PUBLIC_URL` (0,5 j).
8. Phase 2 : médias entrants et sortants, seam `notify`, option du bouton postback pour les réponses lentes.

**Tests (vitest)** :
- signature : valide, invalide, secret vide, longueur différente, corps modifié d'un octet ;
- 401 avant parsing ; 404 sur un `connId` inconnu ; 200 immédiat même si le dispatch échoue ;
- dédup `webhookEventId` ; filtre auto-écho ;
- allowlist fail-closed (liste vide = rejet) ; événement d'un autre `targetId` ignoré ;
- sortant : reply token valide utilisé une seule fois ; token expiré (> 50 s) bascule sur le push ; reply 400 bascule sur le push ; découpage à 4500 et au plus 5 bulles ;
- approbations : réponse citée consommée et non poussée dans l'inbox ; réponse non reconnue poussée dans l'inbox ; postback approve, always et deny ; nonce inconnu ou d'un autre chat rejeté ; confirmation envoyée par reply token ;
- deux connexions, même rôle : routage entrant et sortant correct, `unsubscribeOrch` ferme les deux ;
- `stopAll` après désactivation du plugin : la route renvoie 404.

## 7. Risques et questions ouvertes

- **URL publique obligatoire** : c'est le principal frein à l'adoption pour une installation domestique. Faut-il fournir un service `cloudflared` optionnel dans le compose ?
- **Coût du push** : les leads répondent rarement en moins de 60 s. Quota gratuit faible selon le pays et l'offre **[NC : environ 200 messages par mois sur l'offre gratuite au Japon, à vérifier par région]**. En **groupe, un push compte une fois par membre destinataire** **[NC : à confirmer]**. Il faut un compteur et un avertissement dans les logs, et peut-être un plafond configurable.
- `GET /v2/bot/message/quota/consumption` permet d'afficher la consommation dans l'UI **[NC]**.
- Le jeton longue durée est simple. Les jetons v2.1 (JWT, rotation) sont plus sûrs mais demandent plus de travail : à reporter.
- **Seams du cœur** (communes à toutes les plateformes, à décider une seule fois) :
  - identifiant de connexion dans `subscribeOrch` ;
  - `tryConsumeApprovalAction` ;
  - `sendToOrchChannel` avec options ;
  - table `approval_messages` générique ;
  - `notify?` côté provider.
- Disponibilité du `userId` en groupe et du `quotedMessageId` : à vérifier sur un compte réel avant de promettre les approbations par réponse citée en groupe.
- Le webhook n'est pas relivré par défaut (option de la console). En cas de panne de swarm-os, les messages sont perdus : à documenter.

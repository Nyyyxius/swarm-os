# Connecteurs DingTalk, Feishu/Lark, WeCom, Weixin, QQ Bot, Yuanbao et Home Assistant : analyse de faisabilité

> Analyse en lecture seule, décembre 2026. Les points marqués **[NC]** ne sont pas confirmés (ni par le code Hermes ni par une doc lue).
> Code lu : `NousResearch/hermes-agent@b071c23` (catalogue et migration), `NousResearch/hermes-official-plugins@006253f` et `NousResearch/hermes-labs-plugins@99a5050`.

## 1. Résumé

- **Les sept plateformes existent toujours dans Hermes, et la doc est à jour.** Elles ont quitté le cœur (`plugins/platforms/`) pour devenir des **plugins de catalogue** répartis dans deux dépôts. Le dépôt *official* contient Feishu, Weixin, QQ Bot et Home Assistant. Le dépôt *Labs* (« not supported, likely not maintained ») contient DingTalk, WeCom et Yuanbao.
- **Toutes sont faisables sans URL publique.** Chacune a un mode sortant : WebSocket ou long-poll HTTP. Seuls le mode webhook de Feishu et `wecom_callback` exigent une entrée HTTP, et on peut s'en passer.
- **Effort :** Home Assistant **S (2–3 j)**. Feishu/Lark, DingTalk, WeCom et Weixin **M (4–6 j chacun)**. QQ Bot **M/L (5–7 j)**. Yuanbao **L (6–8 j)**. Le total dépasse 30 jours pour les sept.
- **Recommandation :** toutes en **plugins**, aucune intégrée. Il vaut la peine de construire Home Assistant (plugin officiel swarm-os) et éventuellement Feishu/Lark. Les cinq autres sont déconseillées pour un utilisateur au Canada (§8).
- **Bloquant transverse côté swarm-os :** plusieurs connexions du même type sur un rôle cassent aujourd'hui la préservation des secrets masqués et le stockage par `orchId` des fournisseurs (§5).

## 2. Où vivent ces plateformes dans Hermes

| Plateforme | Dépôt / sous-dossier | Niveau | Dépendances Python | Variables requises |
|---|---|---|---|---|
| DingTalk | `hermes-labs-plugins/dingtalk` (973 l. d'adapter) | Labs | `dingtalk-stream`, `alibabacloud-dingtalk`, `websockets<16` | `DINGTALK_CLIENT_ID`, `DINGTALK_CLIENT_SECRET` |
| Feishu/Lark | `hermes-official-plugins/feishu` (4 716 l.) | Official | `lark-oapi`, `qrcode` | `FEISHU_APP_ID`, `FEISHU_APP_SECRET` |
| WeCom (+ `wecom_callback`) | `hermes-labs-plugins/wecom` (877 + 309 l.) | Labs | `aiohttp`, `httpx`, `defusedxml`, `cryptography` | `WECOM_BOT_ID`, `WECOM_SECRET` |
| Weixin | `hermes-official-plugins/weixin` (1 697 l.) | Official, installé par défaut ≥ 0.24 | `aiohttp`, `cryptography` | `WEIXIN_ACCOUNT_ID`, `WEIXIN_TOKEN` |
| QQ Bot | `hermes-official-plugins/qqbot` (1 823 l.) | Official, installé par défaut ≥ 0.24 | `aiohttp`, `httpx`, `qrcode`, `pilk` (optionnel) | `QQ_APP_ID`, `QQ_CLIENT_SECRET` |
| Yuanbao | `hermes-labs-plugins/yuanbao` (2 935 l.) | Labs | `httpx`, `websockets` | `YUANBAO_APP_ID`, `YUANBAO_APP_SECRET` |
| Home Assistant | `hermes-official-plugins/homeassistant` (1 364 + 1 189 l.) | Official | `aiohttp` | `HASS_TOKEN` |

Preuves dans `hermes-agent` :
- `plugin-catalog/<nom>.yaml` épingle le dépôt et le SHA de chaque plugin, avec « Formerly built into Hermes core ».
- `hermes_cli/left_core_migration/rows.py` installe automatiquement le plugin aux profils qui utilisaient la plateforme.
- `apps/docs/content/en/user-guide/messaging/index.md` marque chaque ligne « (plugin) » ou « (Labs plugin) ».
- Chaque page `messaging/<nom>.md` (dingtalk, feishu, wecom, wecom-callback, weixin, qqbot, yuanbao, homeassistant) ne fait plus que rediriger vers le plugin.

L'ancien dépôt séparé `NousResearch/hermes-homeassistant` est archivé et fusionné dans *official*. Les noms de plateforme, les variables `*_` et les clés `platforms.<nom>` n'ont pas changé.

## 3. Fonctionnement dans Hermes, plateforme par plateforme

Tous les adaptateurs dérivent de `gateway/platforms/base.py`. Ils ont en commun la déduplication des messages, une allowlist fermée par défaut (sans liste, le gateway refuse tout le monde, sauf `*_ALLOW_ALL_USERS=true`), un canal d'accueil `*_HOME_CHANNEL` pour le cron et la mise en cache locale des médias entrants.

### 3.1 DingTalk (钉钉)
- **Transport :** *Stream Mode*, un WebSocket sortant ouvert par le SDK `dingtalk-stream`. Il fonctionne sans URL publique. Reconnexion 2 s → 60 s avec disjoncteur.
- **Sortant :** markdown POSTé sur le `session_webhook` fourni avec chaque message entrant. Ce webhook **expire** (`session_webhook_expired_time`) et ne sert que pour répondre à un message (« Reply must follow an incoming message »). On peut aussi passer par les *AI Cards* (`card_template_id`, réponse en streaming) via `alibabacloud-dingtalk`. Les envois hors contexte (cron) passent par un webhook robot statique `DINGTALK_WEBHOOK_URL`.
- **Fonctions :** réactions emoji 🤔/🥳 via l'API robot. Médias entrants résolus par « download code ». Groupes filtrés par @mention, `mention_patterns` et `allowed_chats`. Réponses plafonnées à 20 000 caractères.
- **Configuration :** assistant QR qui crée l'appli via `oapi.dingtalk.com/app/registration/*`.

### 3.2 Feishu / Lark
- **Transport :** au choix, `websocket` (recommandé : « Long Connection » sortante du SDK `lark-oapi`, signature gérée par le SDK) ou `webhook` (aiohttp sur `/feishu/webhook`, port 8765, signature `SHA256(timestamp+nonce+encrypt_key+body)` contre `x-lark-signature`, fenêtre anti-rejeu de 5 min, plus un `verification token`). `FEISHU_DOMAIN=feishu|lark` choisit la Chine ou l'international.
- **Entrant :** `im.message.receive_v1`, réactions, `card.action.trigger` (clics de boutons), commentaires de documents (`drive.notice.comment_add_v1`) et invitations à des réunions.
- **Sortant :** texte, images, fichiers, audio et vidéo natifs. Fils (topics) avec `reply_in_thread`.
- **Approbations :** carte interactive Allow Once / Session / Always / Deny, routée par `card.action.trigger`. Les cartes « clarify » fonctionnent de la même façon. L'appli doit déclarer le callback **et** publier une version, sinon on obtient l'erreur 200340.
- **Accès :** `FEISHU_ALLOWED_USERS` (open_id), `FEISHU_GROUP_POLICY=open|allowlist|disabled`, @mention obligatoire en groupe, `FEISHU_ALLOW_BOTS`.
- **Outils en plus :** `feishu_doc_read` et `feishu_drive_*`.

### 3.3 WeCom (企业微信)
- **Mode `wecom` (AI Bot) :** WebSocket sortant vers `wss://openws.work.weixin.qq.com`. Commandes JSON : `aibot_subscribe` (bot_id + secret), `aibot_msg_callback`, `ping`. La réponse passive (`aibot_respond_msg`) est liée au `req_id` entrant et permet un **streaming natif** (`msgtype: stream`). Il existe aussi un envoi proactif (`aibot_send_msg`), mais **« groups can't receive proactive APP_CMD_SEND »** (`adapter.py` l.163). Les erreurs 846604/846608 signalent une fenêtre req_id ou stream expirée. Médias envoyés en morceaux (`aibot_upload_media_*`).
- **Mode `wecom_callback` (appli interne) :** webhook HTTP entrant (port 8645, XML chiffré AES, parsé avec defusedxml) et réponse via `qyapi.weixin.qq.com/.../message/send`. Il **exige une URL publique**.
- **Accès :** `WECOM_DM_POLICY` / `WECOM_GROUP_POLICY` = `open|allowlist|pairing|disabled`, plus une allowlist par groupe.

### 3.4 Weixin (WeChat personnel, API iLink Bot de Tencent)
- **Transport :** **long-poll HTTP** sortant sur `ilinkai.weixin.qq.com/ilink/bot/getupdates` (curseur `get_updates_buf`). Aucun socket, aucune URL publique.
- **Identité :** connexion par QR (`get_bot_qrcode` / `get_qrcode_status`) qui donne un `WEIXIN_TOKEN` et un compte `...@im.bot`. Ce n'est pas un compte personnel scriptable : il est en pratique limité aux DM, car les groupes ordinaires ne peuvent généralement pas l'inviter.
- **Sortant :** `sendmessage` doit **renvoyer le `context_token`** du dernier message du pair. Hermes le met en cache sur disque par compte et par pair. Médias via CDN chiffré en AES-128-ECB (`getuploadurl`). Indicateur de frappe (`sendtyping`).
- **Fonctions :** les citations (`ref_msg`) sont préfixées `[引用: …]`. Pas de boutons, donc les approbations passent par du texte. Accès `WEIXIN_DM_POLICY` (`pairing` par défaut) et `WEIXIN_GROUP_POLICY` (`disabled` par défaut).

### 3.5 QQ Bot (API officielle v2)
- **Transport :** jeton d'accès (`bots.qq.com/app/getAppAccessToken`), puis `GET /gateway`, puis le **WebSocket bot** (Identify op 2, intents `1<<25|1<<30|1<<12|1<<26`, heartbeat). Le REST passe par `api.sgroup.qq.com`.
- **Contextes :** C2C (privé), groupes (@mention) et guildes/canaux.
- **Sortant :** texte ou markdown. Médias natifs via `/v2/{users|groups}/{id}/files`, par URL ou par upload découpé vers COS. Le quota quotidien d'upload a un code d'erreur dédié (`40093002`). Les réponses **passives exigent un `msg_id`** entrant (`adapter.py` l.1642). Les fenêtres de validité et le quota d'envoi proactif ne sont pas documentés dans le code **[NC]**.
- **Approbations :** clavier inline en C2C et en groupe, avec un événement `INTERACTION_CREATE` acquitté par `PUT /interactions/{id}` et une vérification que l'auteur du clic correspond. En guilde, on retombe sur `/approve` ou `/deny` en texte.
- **Vocal :** ASR natif de QQ, sinon STT externe (GLM-ASR ou Whisper).
- **Accès :** `dm_policy` et `group_policy`. Une politique `open` sans `QQ_ALLOW_ALL_USERS` fait refuser le démarrage.

### 3.6 Yuanbao (腾讯元宝)
- **Transport :** WebSocket `wss://bot-wss.yuanbao.tencent.com/wss/connection` authentifié par un *sign token* signé en HMAC (`/api/v5/robotLogic/sign-token`). Les trames sont en **protobuf écrit à la main** (`yuanbao_proto.py`, paquets `trpc.yuanbao.*`, `yuanbao_openclaw_proxy`), avec AuthBind, Ping et Kickout.
- **Fonctions :** C2C et groupes, médias via COS, stickers, outils `yb_*` (infos et membres de groupe, DM, stickers). Désigne automatiquement le premier expéditeur comme canal d'accueil. Accès `dm_policy` / `group_policy` (`open` par défaut, à forcer en `allowlist`).
- **Création du bot :** uniquement dans l'appli mobile Yuanbao (PAI → My Bot).

### 3.7 Home Assistant
- **Ce n'est pas une messagerie.** Le plugin ouvre `ws(s)://<HASS_URL>/api/websocket` (jeton longue durée), puis fait `subscribe_events: state_changed`. Il **ne transmet rien par défaut** : il faut configurer `watch_domains`, `watch_entities` ou `watch_all`, avec `ignore_entities` et un `cooldown_seconds` par entité (30 s par défaut).
- **Sortant :** `persistent_notification.create` (identifiant `hermes_agent` réutilisé), ou `notify.<cible>` pour le cron. `deliver: telegram|whatsapp…` redirige les événements vers une autre plateforme, en mode `broadcast` ou `session`.
- **Outils :** `ha_list_entities`, `ha_get_state`, `ha_list_services` et `ha_call_service`. `HASS_ENTITY_ALLOWLIST` / `DENYLIST` sont vérifiées avant tout appel. Un appel ciblant un `area_id`, un `device_id` ou aucune entité est refusé.
- **Sécurité :** pas d'allowlist d'utilisateurs, puisque la source est l'instance authentifiée.

## 4. Équivalent Node.js

| Plateforme | SDK Node (npm, vérifié) | Connexion | URL publique | Remarques |
|---|---|---|---|---|
| DingTalk | `dingtalk-stream` (officiel open-dingtalk, MIT). **Seulement des tags beta** (`latest: 2.1.6-beta.1`) | WS sortant (Stream) | Non | Pour envoyer de façon asynchrone, appeler directement l'OpenAPI robot (`/v1.0/robot/oToMessages/batchSend`, `/groupMessages/send` avec `robotCode`) avec `fetch` **[NC]**, sans le SDK Alibaba Cloud |
| Feishu/Lark | `@larksuiteoapi/node-sdk` 1.77 (officiel, MIT ; dépend de `ws`, `axios`, `protobufjs`) | `WSClient` + `EventDispatcher` | Non (mode WS) | Callbacks de cartes sur la connexion longue en Node : **[NC]**. Mode WS disponible pour `Domain.Lark` (international) : **[NC]** |
| WeCom AI Bot | `@wecom/aibot-node-sdk` 1.0.7 (WecomTeam, MIT, « WebSocket 长连接 ») | WS sortant | Non | Référence TS complète : `@wecom/wecom-openclaw-plugin` (MIT) |
| Weixin iLink | Pas de SDK générique. `@tencent-weixin/openclaw-weixin` 2.4.10 (Tencent, MIT) sert de référence TS | Long-poll HTTPS | Non | `fetch` + `node:crypto` (`aes-128-ecb`) suffisent |
| QQ Bot | `qq-bot-sdk` (**AGPL-3.0**, à éviter) ; `qq-guild-bot` (officiel mais figé depuis 2022, guildes seulement). Référence TS : `@tencent-connect/openclaw-qqbot` 2.0.4 | WS sortant | Non | Réimplémenter le gateway v2 avec `ws` (~300 lignes) |
| Yuanbao | Pas de SDK. Référence : `openclaw-plugin-yuanbao` 2.18.3 (publié par un employé Tencent, MIT) | WS sortant + protobuf | Non | `protobufjs` ou port du codec écrit à la main |
| Home Assistant | `home-assistant-js-websocket` 9.10 (officiel, Apache-2.0) | WS sortant vers l'instance (LAN) | Non | `WebSocket` est global depuis Node 22 (l'image tourne en `node:24`) ; sinon `ws`, déjà dépendance du serveur |

Aucune dépendance native ni démon annexe n'est nécessaire. Tout tient dans `npm install --omit=dev --ignore-scripts` d'un plugin (`docs/plugins.md` §2). Le seul cas à part est le vocal SILK de QQ, qui demande `ffmpeg` ou un décodeur SILK ; on peut l'écarter en v1.

## 5. Implémentation dans swarm-os (commun aux sept)

Le socle des plugins suffit : `api.connectors.register(type, provider)` et `api.mcp.registerTool(...)`, sur le modèle de `examples/plugins/slack-bridge/`.

- **Schéma de config :** les identifiants sont en `format: 'password'` (masqués par `maskConnector`, `http/routes/roles.ts`). Champs par plateforme :
  - DingTalk : `clientId`, `clientSecret`*, `robotCode?`, `allowedUsers`, `allowedChats`, `requireMention`.
  - Feishu : `appId`, `appSecret`*, `domain` (feishu|lark), `chatId`, `allowedUsers`, `replyInThread`.
  - WeCom : `botId`, `secret`*, `chatId`, `allowedUsers`.
  - Weixin : `token`*, `accountId`, `baseUrl`, `allowedUsers`. Il faudrait aussi un flux de connexion par QR dans l'UI, qui n'existe pas aujourd'hui.
  - QQ : `appId`, `appSecret`*, `allowedUsers`, `allowedGroups`.
  - Yuanbao : `appId`, `appSecret`*, `allowedUsers`.
  - Home Assistant : `url`, `token`*, `watchDomains[]`, `watchEntities[]`, `ignoreEntities[]`, `cooldownSeconds`, `entityAllowlist[]`.
- **`subscribeOrch` / `unsubscribeOrch` / `stopAll` :** un **pool par identifiant d'appli** (clientId, appId, botId ou token), avec compteur de références, à l'image de `modules/discord/pool.ts`. Une seule connexion longue par appli, multiplexée vers N abonnements filtrés par chat. C'est indispensable : la plupart de ces plateformes n'acceptent qu'**une connexion active par appli** (connexion longue Feishu, `aibot_subscribe` WeCom, *kickout* Yuanbao) **[NC pour DingTalk/QQ]**.
- **Chemin sortant (MCP, réservé au lead) :** `dingtalk.send`, `feishu.send` (+ `thread_id`), `wecom.send`, `weixin.send`, `qqbot.send`, `yuanbao.send`, `homeassistant.notify`. Pour HA, on peut ajouter `homeassistant.get_state` et `homeassistant.call_service`, soumis à la même allowlist d'entités que Hermes. Alternative : l'intégration native *MCP Server* de Home Assistant, branchée comme serveur MCP du rôle **[NC selon la version HA]**.
- **Le piège de l'asynchronisme :** dans swarm-os, le lead répond **plusieurs minutes plus tard** par un outil MCP. Il ne répond pas dans le tour de l'événement. Or :
  - le `session_webhook` DingTalk expire ;
  - la réponse passive WeCom est liée au `req_id`, et les groupes n'acceptent pas l'envoi proactif ;
  - QQ exige un `msg_id` récent ;
  - Weixin exige le `context_token`.

  Chaque fournisseur doit donc garder un **cache des derniers jetons de contexte par chat** (borné, avec TTL) et basculer sur l'envoi proactif quand il existe. Le cas QQ en groupe et WeCom en groupe reste un **risque d'échec silencieux** : renvoyer `ok:false` avec un motif explicite. Feishu et Home Assistant n'ont pas ce problème, car leur API d'envoi est libre.
- **Notifications système** (`session.waiting`, `orchestrator.ended`, …) : implémenter `sendToOrchChannel(orchId, text)`. Elles sont impossibles à garantir sur QQ et WeCom en groupe (voir le point précédent).
- **Approbations :**
  - *Feishu* : carte à boutons. On peut réutiliser `tryConsumeApprovalReaction` **sans toucher au cœur**, en traduisant le clic en `{ messageId: <id carte>, emoji: '✅'|'♾️'|'❌' }`. Les réponses citées (`parent_id`) peuvent passer par `tryConsumeApprovalReply`.
  - *QQ* : même astuce avec `INTERACTION_CREATE` (C2C et groupe).
  - *DingTalk, WeCom, Weixin, Yuanbao* : réponse texte citée si la plateforme fournit l'identifiant du message cité (Weixin : `ref_msg` parfois sans identifiant), sinon commande `/approve <id>`. Ce dernier cas demande une petite extension : un résolveur par identifiant d'approbation **[à concevoir]**.
  - *Home Assistant* : pas d'approbations (sortie seulement).
- **Fils :** seul Feishu a de vrais topics, passés en `threadId` dans `pushToLeadInbox`. Ailleurs, `threadId` vaut l'identifiant du chat.
- **Pièces jointes :** v1 en texte seul, avec l'URL ou le nom du média entrant dans le message. Les médias sortants viendront plus tard (upload découpé QQ et WeCom, AES-ECB Weixin).
- **Sécurité :**
  - allowlist **fermée par défaut**, comme Hermes : rien n'entre si `allowedUsers` est vide, sauf un `allowAll` explicite ;
  - @mention obligatoire en groupe ;
  - garde anti-boucle sur les messages de bots ;
  - protection SSRF sur tout téléchargement d'URL entrante (QQ, Yuanbao, Weixin) ;
  - aucun webhook entrant n'est requis en mode recommandé, donc pas de vérification de signature à écrire. Si on ajoutait le webhook Feishu, il faudrait reprendre la vérification SHA256 et la fenêtre de 5 min sur `req.rawBody` via `registerPublicRouter`.

## 6. Plusieurs connexions du même type par rôle

Deux défauts du cœur, communs à toutes les plateformes :
1. **Préservation des secrets :** `parseConnectors` (`http/routes/roles.ts`, `prevGeneric = previous.find(p => p.type === c.type)`) fusionne chaque connecteur générique avec le **premier** connecteur précédent du même type. Avec deux connecteurs Feishu, le second qui renvoie la sentinelle de masquage hérite du secret du premier. Correctif : un `id` stable par connecteur (UUID généré à la création, conservé par l'UI), et la fusion par `id`.
2. **Clé d'abonnement :** `subscribeOrch(config, sub)` ne reçoit pas d'identifiant de connecteur, et `unsubscribeOrch(orchId)` est global. L'exemple Slack stocke `bindings` par `orchId`, donc une seconde connexion écrase la première. Chaque fournisseur doit indexer par `(orchId, connectionKey)`, où `connectionKey` = `hash(appId + chatId)` ou mieux l'`id` du point 1, et les outils MCP doivent accepter un paramètre `connection` (libellé ou identifiant) quand il y en a plusieurs.

Effets propres à ces plateformes :
- Deux connecteurs avec le **même appId** sur des chats différents : une seule connexion dans le pool, un routage par chat.
- Deux rôles avec le même appId : même pool. Les plateformes qui expulsent une seconde connexion (Yuanbao, WeCom) rendent le pool obligatoire, même entre rôles.
- Weixin : un token par compte iLink, et les `context_token` sont à mettre en cache par compte et par pair.
- Home Assistant : plusieurs instances sont possibles (domicile et chalet), avec une connexion WS par `url`.

## 7. Plan d'implémentation et tests

Pré-requis communs, dans le cœur, 1 à 1,5 j :
1. `id` stable par connecteur, fusion des secrets par `id`, et passage de l'`id` au fournisseur (champ ajouté à `sub` ou à `connectorConfig`). Tests : deux connecteurs de même type avec sentinelles conservent chacun leur secret ; un rôle ancien sans `id` en reçoit un à la lecture.
2. Résolveur d'approbation par identifiant (`/approve <id>`), réutilisé par les plateformes sans réponse citée.

Par plateforme, dans l'ordre conseillé :
1. **Home Assistant** (2–3 j) : plugin `homeassistant-bridge`. Pool par `url`, souscription `state_changed`, filtres et cooldown, `pushToLeadInbox` formaté, outils `notify`, `get_state` et `call_service` avec allowlist et denylist. Tests : filtre fermé par défaut, cooldown, refus de `call_service` sans entité ou ciblé par `area_id`, reconnexion avec backoff (faux serveur WS).
2. **Feishu/Lark** (4–6 j) : `WSClient`, dédup par `message_id`, allowlist et @mention, `feishu.send` avec `reply_in_thread`, carte d'approbation reliée à `tryConsumeApprovalReaction`, `sendToOrchChannel`. Tests : `EventDispatcher` simulé, rejet d'un expéditeur hors allowlist, clic de bouton vers résolution, gestion de l'erreur 200340.
3. Les autres seulement si un besoin réel apparaît : DingTalk (Stream et OpenAPI robot), WeCom AI Bot (`aibot-node-sdk`), Weixin (long-poll, connexion QR dans l'UI), QQ (gateway v2 maison), Yuanbao (protobuf). Pour chacun, tester l'expiration du jeton de contexte (le message tardif bascule en proactif ou renvoie une erreur explicite), la dédup et l'allowlist fermée.

Tests transverses : mise en pool (deux abonnements, une connexion ; `unsubscribeOrch` libère au dernier), `stopAll` à la désactivation du plugin, masquage des champs password dans `GET /roles`.

## 8. Risques, questions ouvertes et priorité pour un utilisateur francophone au Canada

**Risques :**
- *Comptes :* DingTalk, WeCom et Feishu demandent une organisation (tenant) et une appli publiée, parfois validée par un administrateur. QQ Bot et Yuanbao demandent un compte chinois, probablement avec vérification d'identité **[NC]**. L'iLink de Weixin dépend d'une fonctionnalité Tencent récente, dont la disponibilité hors Chine continentale n'est pas confirmée **[NC]**.
- *Maintenance :* trois plateformes sont « Labs », non maintenues par Nous. Leurs API sont propriétaires, peu documentées en anglais, et changent (protocole Yuanbao, iLink). Le SDK DingTalk Node n'existe qu'en beta. Pour QQ, le seul SDK v2 complet est en AGPL.
- *Fenêtres de réponse* (§5) : la promesse « le lead répond quand il veut » ne tient pas en groupe sur QQ et WeCom.
- *Confidentialité et Loi 25 (Québec) :* les messages transitent par des serveurs en Chine (Alibaba, Tencent, ByteDance pour Feishu). Lark international est hébergé hors de Chine **[NC selon le tenant]**.

**Questions ouvertes :**
- Les callbacks de cartes Feishu passent-ils par `WSClient` en Node ? Le mode WS fonctionne-t-il sur Lark international ?
- Quelle est la durée de vie exacte du `session_webhook` DingTalk et du `context_token` Weixin ?
- Quel est le quota d'envoi proactif QQ en 2026 ?
- Pour Home Assistant, l'intégration *MCP Server* native suffit-elle pour le contrôle, en limitant le connecteur aux événements entrants ?

**Priorité recommandée (francophone, Canada) :**
1. **Home Assistant : à faire (S).** C'est le seul cas d'usage plausible ici : domotique, alertes (porte, température, gel) vers le lead, actions sous allowlist. Il tourne sur le LAN, sans dépendance chinoise.
2. **Feishu/Lark : optionnel (M).** Lark international est utilisable depuis le Canada, avec un SDK Node officiel solide, le mode WS et des boutons d'approbation. À ne faire que si un utilisateur ou un client utilise Lark.
3. **Weixin : sur demande seulement.** C'est pertinent pour la diaspora sino-canadienne (WeChat y est répandu), mais limité aux DM, avec une connexion QR à intégrer à l'UI et une disponibilité hors Chine non confirmée.
4. **DingTalk, WeCom, QQ Bot, Yuanbao : ne pas faire.** Ces plateformes servent un marché chinois d'entreprise ou grand public, avec un coût de compte élevé, un risque de maintenance et des contraintes de réponse. On peut laisser le schéma générique de plugin ouvert à une contribution communautaire, avec les plugins OpenClaw TS cités en §4 comme points de départ.

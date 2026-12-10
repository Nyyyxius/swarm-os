# Connecteur Telegram — analyse de faisabilité (swarm-os ↔ Hermes Agent)

> Analyse en lecture seule, 2026-12-10. Hermes lu au commit `b071c23` (`plugins/platforms/telegram/`).
> Code swarm-os lu sur `master` (`36fcef5`).

## 1. Résumé

- **Faisable, sans dépendance native ni service annexe.** Le long polling `getUpdates` est une connexion **sortante** en HTTPS : il fonctionne derrière un NAT ou dans Docker, comme la Gateway Discord.
- **Effort : M, environ 6 à 8 jours.** Cela comprend ~2 j de généralisation du cœur, réutilisable par les autres plateformes : identifiant de connecteur, `source` générique dans l'inbox, seam des cartes d'approbation, notifier par connecteur. S'y ajoutent ~3 j pour le provider Telegram, ~1 j pour les approbations par boutons et ~1 à 2 j pour l'UI et les tests.
- **Recommandation : provider *intégré*** (`telegram`, `builtin: true`), enregistré dans le `ConnectorRegistry` avec la forme `GenericConnector` (`{type, config}`), et non un nouveau type plat comme Discord. Bibliothèque : **grammY**.
- Il doit être écrit **uniquement contre l'interface `ChannelConnectorProvider`** pour rester extractible en plugin. Les boutons inline sont le meilleur canal d'approbation de toutes les plateformes : ils fonctionnent sans aucun droit administrateur.
- **Bloquant n° 1 :** un même token ne peut être consommé que par **un seul** `getUpdates` à la fois (erreur 409). Le pool par token est donc **obligatoire**. Il faut aussi prévenir l'opérateur qu'un token déjà utilisé par Hermes ou par une autre instance ne fonctionnera pas.

## 2. Fonctionnement dans Hermes

Fichiers lus : `plugin.yaml`, `gateway_env.py`, `adapter.py` (6 671 lignes), `adapter_hint.py`, `telegram_chunking.py`, `telegram_split.py`, `telegram_topic_routing.py`, `telegram_voice_mention.py`, `telegram_media_fetch.py`, `telegram_flood_cooldown.py`, `telegram_ids.py`, `telegram_live_gates.py`, `update_admission.py`, `standalone.py`, `gateway/approval_actor.py`, ainsi que la doc `hermesagent.com/docs/user-guide/messaging/telegram`. Le plugin compte 61 fichiers et ~15 400 lignes Python. Cette taille reflète surtout plusieurs années de corrections de robustesse : sockets en CLOSE-WAIT, flood control, sujets de forum en DM sur Android, etc.

- **Bibliothèque :** `python-telegram-bot` (PTB) avec un `Application.builder()`, un traitement concurrent entre chats et FIFO au sein d'un chat (`build_update_processor`), une base URL personnalisable et un `local_mode` pour un `telegram-bot-api` local.
- **Transport** (`adapter.connect`, l.2932) :
  - **Polling par défaut** (`_start_polling_mode`) : `deleteWebhook` d'abord (un webhook résiduel bloque `getUpdates`), `allowed_updates=ALL_TYPES`, puis un watchdog qui vérifie la progression réelle de `getUpdates` et reconstruit le pool httpx lorsqu'un socket reste bloqué.
  - **Webhook** si `TELEGRAM_WEBHOOK_URL` est défini (`_start_webhook_mode`, l.2873) : serveur PTB sur `TELEGRAM_WEBHOOK_PORT` (8443 par défaut). **`TELEGRAM_WEBHOOK_SECRET` est obligatoire**, sinon le démarrage est refusé (advisory GHSA-3vpc-7q5r-276h : des updates pouvaient être forgées).
- **Verrou par token :** `_acquire_platform_lock('telegram-bot-token', …)`. La doc le confirme : « A bot token can be polled by only one gateway at a time ». Une 409 (conflit de polling) déclenche une récupération dédiée (`_handle_polling_conflict`).
- **Identifiants :** `TELEGRAM_BOT_TOKEN`, obtenu auprès de @BotFather (password). Optionnels : `TELEGRAM_HOME_CHANNEL` (destination des crons et notifications), `TELEGRAM_REPLY_TO_MODE`, `TELEGRAM_FALLBACK_IPS` (failover IP direct), `TELEGRAM_PROXY`.
- **Liste blanche** (`gateway_env.AUTHZ`, `_is_user_authorized_from_message`, `_is_callback_user_authorized` l.713) :
  - `TELEGRAM_ALLOWED_USERS` : identifiants numériques, s'applique partout ;
  - `TELEGRAM_GROUP_ALLOWED_USERS` : groupes uniquement ;
  - `TELEGRAM_GROUP_ALLOWED_CHATS` : tous les membres du chat ;
  - `TELEGRAM_ALLOW_ALL_USERS`, `TELEGRAM_ALLOW_BOTS`.
  - **Les clics sur les boutons sont fail-closed** : sans liste, refus, sauf `GATEWAY_ALLOW_ALL_USERS` (corrigé dans #24457).
  - Les listes sont rechargées à chaud quand `config.yaml` change (`telegram_live_gates.py`).
  - Pour un *channel post*, l'autorisation porte sur le `sender_chat`.
- **Groupes et privacy mode :**
  - `require_mention` : un message de groupe n'est accepté que s'il répond au bot, le @mentionne, utilise `/cmd@bot` ou correspond à `mention_patterns`.
  - `observe_unmentioned_group_messages` : le bavardage du groupe est conservé comme contexte.
  - `guest_mode` : les groupes hors liste peuvent déclencher le bot par @mention.
  - `exclusive_bot_mentions` et `bots_require_mention` : garde-fous contre les boucles entre bots.
  - D'après la doc, le privacy mode est activé par défaut. Le bot ne voit alors que les commandes, les réponses à ses propres messages et les messages de service. Pour tout voir, il faut le désactiver via `/setprivacy` chez @BotFather **puis retirer et ré-ajouter le bot**, ou bien le promouvoir administrateur.
- **Threads :** les topics de forum passent par `message_thread_id`. Particularités :
  - le topic « General » (`id 1`) **ne doit pas** être passé à `sendMessage` : il est rejeté (`_message_thread_id_for_send`, l.974). Il est en revanche requis pour `sendChatAction` ;
  - une erreur « thread not found » est retentée, puis la liaison est purgée ;
  - Hermes gère aussi les sujets dans les chats privés (DM topics, `/topic`, `telegram_topic_routing.py`) et l'association d'un skill à un topic (`group_topics`) ;
  - `free_response_topics` et `allowed_topics` restreignent le comportement par topic.
- **Sortant :**
  - Le Markdown est converti en MarkdownV2 (`telegram_markdown.py`). En cas de « can't parse entities », le message est renvoyé en texte brut.
  - **Limite de 4 096 unités UTF-16** (`MAX_MESSAGE_LENGTH = 4096`, l.419). Le découpage préserve les entités (`telegram_chunking.py`). Au-delà de `MAX_SPLIT_MESSAGES = 8` parties, la réponse part en **fichier `.md`** (`telegram_split.py`, après un incident de 402 envois qui a déclenché un flood).
  - Réponses en streaming par éditions successives.
  - Mode de notification « important » : seules les réponses finales et les approbations font sonner le téléphone.
- **Rate limits :** une 429 `retry_after` ouvre une fenêtre de silence par chat, **persistée sur disque** (`telegram_flood_cooldown.py`). Les updates sont dédupliquées par un reçu persistant (`update_admission.py`), car Telegram les redélivre quand l'acquittement s'est perdu.
- **Médias et vocal :**
  - Les photos sont téléchargées immédiatement, car les URLs de fichiers expirent après environ 1 h.
  - Les vocaux arrivent en OGG/Opus et sont mis en cache pour le STT, qui s'exécute dans le cœur gateway (`local` faster-whisper, `groq` ou `openai` d'après la doc ; code non lu).
  - Les albums (`media_group_id`) sont regroupés après un délai.
  - TTS en sortie : `sendVoice` exige de l'OGG/Opus. Les autres formats sont transcodés par ffmpeg (`send_voice`, l.4833).
  - Plafond de téléchargement de 20 Mo avec l'API publique (2 Go avec un serveur local).
  - `voice_mention_patterns` : un mot de réveil prononcé dans un vocal de groupe est transcrit au niveau du filtre d'entrée.
- **Approbations (gates) :**
  - `_send_exec_approval_prompt` (l.3862) envoie un **inline keyboard** à quatre choix (`once`, `session`, `always`, `deny`) avec `callback_data = "ea:<choix>:<id court>"`. L'id est un compteur en mémoire, car `callback_data` est **limité à 64 octets**.
  - `_handle_exec_approval_callback` (l.4377) :
    1. vérifie la liste blanche du clic ;
    2. vérifie qui a le droit de répondre (`approval_actor.approval_refusal` : demandeur, `approvers` ou admins — par défaut tout membre admis) ;
    3. fait un `pop` atomique (le premier clic l'emporte) ;
    4. résout, **puis** édite la carte (« Approuvé par X ») et répond toujours au `callbackQuery`, sinon le bouton tourne indéfiniment (#78788).
  - Équivalent textuel : `/approve`, `/deny`.
  - Le même mécanisme sert aux confirmations de commandes slash (`sc:`), à l'outil `clarify` (`cl:`) et aux sélecteurs de modèle.

## 3. Équivalent Node.js

| Option | Verdict |
|---|---|
| **grammY** (`grammy`) | **Recommandé.** Écrit en TypeScript, suit rapidement les versions de la Bot API, aucune dépendance native. Fournit le long polling intégré (`bot.start()`) et `webhookCallback(bot, 'express', { secretToken })` pour plus tard. Plugins utiles : `@grammyjs/auto-retry` (429 / `retry_after`), `@grammyjs/runner` (concurrence), `@grammyjs/transformer-throttler`. Les *API transformers* permettent d'écrire des tests sans réseau. |
| telegraf v4 | Correct, mais suit plus lentement les nouveautés de la Bot API (non vérifié précisément) et son modèle à middlewares est plus lourd. |
| node-telegram-bot-api | Ancien, en JS avec typings externes et un polling basé sur EventEmitter. À éviter. |
| `fetch` brut | L'API est en JSON sur HTTPS : une boucle `getUpdates` plus `sendMessage` tient en ~200 lignes sans aucune dépendance. C'est une alternative crédible, mais il faudrait réécrire les retries, l'upload multipart et les types. |

- **Polling ou webhook :** le polling doit être **le mode par défaut et le seul en v1**. swarm-os tourne derrière un NAT, en Docker ou sur un hôte SSH ; il suffit d'un accès sortant vers `api.telegram.org:443`. Un webhook exige une URL HTTPS publique sur l'un des ports 443, 80, 88 ou 8443. On pourra l'ajouter plus tard via `registerPublicRouter` (`/public/…`) en vérifiant l'en-tête `X-Telegram-Bot-Api-Secret-Token` avec `timingSafeEqual`.
- **Démarrage :** appeler `deleteWebhook` (sans `drop_pending_updates`) puis `getMe`. `getMe` renvoie `can_read_all_group_messages`, ce qui permet d'**afficher un avertissement sur le privacy mode** dans les logs ou l'UI. Fixer `allowed_updates` à `['message', 'callback_query', 'my_chat_member']`. Attention : `allowed_updates` est mémorisé côté Telegram.
- **Aucun service annexe** : pas de bridge ni de daemon. ffmpeg n'est pas nécessaire non plus, car OpenAI TTS en `response_format: 'opus'` produit directement l'OGG/Opus qu'accepte `sendVoice`. `examples/plugins/discord-agent/lib/openai.js` et `ogg.js` sont réutilisables tels quels (pur `fetch`, Node 24).

## 4. Implémentation dans swarm-os

**Schéma de configuration** (`TELEGRAM_CONNECTOR_SCHEMA`, sous-ensemble JSON Schema de `config-schema.ts` : pas de tableaux, donc les listes sont des chaînes CSV) :

| Champ | Type | Rôle |
|---|---|---|
| `botToken` | string, `format: password`, **requis** | Token @BotFather ; masqué en lecture et préservé par la sentinelle. |
| `chatId` | string, **requis** | Identifiant numérique (`-100…` pour un supergroupe, positif pour un DM) ou `@canal`. Format : `^-?\d+$\|^@\w{5,32}$`. |
| `topicId` | string, optionnel | `message_thread_id` d'un topic de forum. Permet **un supergroupe et un topic par équipe**. |
| `allowedUserIds` | string CSV, **requis pour l'entrant** | Identifiants numériques. Vide : **fail-closed**, aucun message entrant et un avertissement unique dans les logs. |
| `requireMention` | boolean (false) | Dans un groupe, ne transmettre que les messages qui mentionnent le bot ou lui répondent. |
| `notifications` | boolean (true) | Envoie les notifications système dans ce chat. |
| `openaiApiKey` | string, password, optionnel | Active le STT des vocaux et `telegram.send_voice`. Ce champ pourrait plutôt relever des réglages d'instance. |

**Provider et pool** (`modules/telegram/{pool,bot,provider}.ts`, calqué sur `discord/pool.ts`) :
- `TelegramBotPool` : `Map<token, TelegramBot>`, refcount par *binding* et `starting` pour mutualiser les démarrages concurrents. Un seul `getUpdates` par token et par processus : c'est obligatoire et non une optimisation (contrairement à `slack-bridge`, qui ouvre une socket par orchestrateur).
- **Routage entrant** : clé `(chatId, topicId | '*')` vers `Set<sub>`, avec diffusion à chaque abonné comme dans `bot.handleMessageCreate`. Ordre des filtres :
  1. ignorer `from.is_bot` et les messages de service ;
  2. appliquer la liste blanche sur `from.id` ;
  3. appliquer `requireMention` ;
  4. tenter les résolveurs d'approbation ;
  5. appeler `pushToLeadInbox(content, { from: 'telegram:<username|id>', sourceKind: 'telegram', sourceMessageId: '<chatId>:<msgId>', threadId: topicId })`.
  - Gérer `migrate_to_chat_id` : un groupe qui devient supergroupe **change d'identifiant**. Il faut un log d'erreur et un statut visible, voire une mise à jour automatique de la configuration (question ouverte).
- `subscribeOrch` lance le pool sans bloquer (fire-and-forget, déjà géré par le spawner). `unsubscribeOrch(orchId)` retire **tous** les bindings de l'orchestrateur et arrête le bot du dernier. `stopAll` arrête tout.
- **Erreur 409 Conflict** : ne pas boucler en tentant de reprendre la main. Logger `telegram.polling_conflict` avec un backoff long et exposer un statut. Cause probable : Hermes ou une autre instance utilise le même token.
- **Accusé de réception** (équivalent du ⏳ Discord) : `sendChatAction('typing')`, ou la réaction `👀` via `setMessageReaction`. Telegram n'accepte qu'une liste fermée d'emojis de réaction, qui **ne contient pas ⏳** à notre connaissance (à vérifier).

**Chemin sortant** (outils MCP intégrés dans `mcp/tools.ts`, mêmes garde-fous `requireLead` / `requireLeadOrThread` que Discord) :
- `telegram.send_message({ text, topic_id?, reply_to_message_id?, connector? })` :
  - découpage à **4 096 unités UTF-16**, de préférence sur `\n`, sans couper une paire de substitution ;
  - au-delà d'environ 8 parties, envoi via `sendDocument` (`.md`) ;
  - **texte brut en v1** : le MarkdownV2 impose d'échapper 18 caractères. On pourra passer ensuite à `parse_mode: HTML` avec un repli en texte brut, comme Hermes.
- `telegram.create_topic({ name })` → `createForumTopic`, équivalent de `discord.create_thread`. Exige que le bot soit admin avec le droit `can_manage_topics`.
- `telegram.add_reaction` : liste fermée, qui exclut les emojis d'approbation.
- `telegram.send_voice` (TTS) : optionnel, en phase 2.
- **Un manque côté cœur bloque la v1 :** `team.read_inbox` ne renseigne `source` **que** si `sourceKind === 'discord'` (`tools.ts`, l.484). Le lead ne verrait donc ni l'identifiant du message ni le topic Telegram. Il faut un `source` générique `{ kind, message_id, thread_id?, thread_name?, connector? }`, tout en conservant `discord_message_id` pour la compatibilité.

**Notifications système** : `notifierFor(role)` ne connaît que le webhook Discord. Solution proposée : ajouter un seam optionnel `ChannelConnectorProvider.notifyOrch?(orchId, input: NotificationInput)` et un `CompositeNotifier` dans le spawner (Discord + chaque connecteur dont `notifications` vaut true). Les mêmes invariants s'appliquent : délai borné, aucune exception, respect de `muteUntil`. Un plugin pourrait se contenter de `api.events.on`, mais `session.waiting` et `exit_anomaly` passent par le Notifier, pas par le bus.

**Approbations : boutons inline (recommandé) et réponse texte**
- `notifyApprovalRequested` appelle déjà `provider.sendToOrchChannel(orchId, text)` pour tout connecteur non-Discord et persiste l'identifiant renvoyé. Il manque cependant **l'identité de l'approbation** pour construire les boutons. Proposition : étendre le seam de façon additive, avec `sendToOrchChannel(orchId, text, opts?: { approvalId })` ou un `sendApprovalCard`. **Ce nouveau paramètre doit être transmis dans `plugins/api.ts`** (l.803), sinon il est perdu silencieusement.
- La carte affiche trois boutons, `✅ Approuver` / `♾️ Toujours` / `❌ Refuser`, avec `callback_data = "ap:<a|A|d>:<approvalId>"` (36 + 5 octets, sous la limite de 64).
- Sur un `callback_query` :
  1. vérifier la liste blanche sur `from.id` (fail-closed) ;
  2. **mapper le bouton vers l'emoji et appeler `sub.tryConsumeApprovalReaction({ messageId: '<chatId>:<msgId>', emoji, reactor })`**. Le résolveur partagé existant est réutilisé sans changement de logique, et l'idempotence « premier clic gagnant » est gratuite ;
  3. `answerCallbackQuery(confirmation)` (toujours) ;
  4. `editMessageReplyMarkup` pour retirer les boutons et mettre à jour la carte (« Approuvé par X »).
- Le provider doit **préfixer** l'identifiant persisté (`<chatId>:<msgId>`) : `message_id` n'est unique qu'au sein d'un chat. La colonne `discord_message_id` (store, l.130) reçoit cette clé telle quelle.
- La réponse texte (« oui » / « non » en réponse à la carte) passe par `tryConsumeApprovalReply({ referenceMessageId: '<chatId>:<reply_to_message.message_id>' })`.
- Sur `approval.resolved` (décision prise depuis le web ou la console), éditer la carte pour retirer les boutons. Cela demande de garder une correspondance `approvalId` → `(chatId, msgId)`.
- Le texte de la carte (`buildApprovalText`) contient du Markdown Discord (`**`) et la consigne « Réponds à ce message ». Il faut un texte adapté à chaque plateforme.
- La provenance est codée en dur à `discord:<author>` dans `reply.ts` et `reaction.ts`. Il faut un paramètre `platform`.
- `RoleApprovalSettings.discordNotify` est à renommer et généraliser, par exemple `channelNotify` avec un alias de compatibilité.

**Pièces jointes et vocal** :
- L'URL d'un fichier Telegram (`https://api.telegram.org/file/bot<TOKEN>/…`) **contient le token**. Il ne faut **jamais** la pousser dans l'inbox comme le fait Discord avec ses URLs CDN.
- En v1, l'inbox reçoit un marqueur `[photo|document|vocal file_id=…, nom, taille]`. Un outil `telegram.fetch_file(file_id)` télécharge le fichier (jusqu'à 20 Mo) et le dépose dans le workspace de la session via le transport, ce qui reste valable sur un hôte SSH.
- Vocal : avec `openaiApiKey`, Whisper transcrit le fichier OGG directement, puis le contenu poussé dans l'inbox devient « 🎤 (transcription) … ».

**Sécurité** :
- Liste blanche par **identifiant numérique**, car le username peut changer. Elle est fail-closed pour les messages **et** pour les clics.
- `sender_chat` (admin anonyme ou channel post) est refusé par défaut.
- Ajouter le token aux chemins de rédaction pino (`REDACT_PATHS`) et filtrer les erreurs HTTP, qui peuvent contenir l'URL `bot<token>`.
- Avec un futur webhook : secret obligatoire (comme Hermes), chemin aléatoire, `timingSafeEqual`.

## 5. Plusieurs connexions du même type par rôle

Le cœur suppose aujourd'hui **un seul connecteur par type** :
- `retroWireConnectorType` utilise `find`, donc seul le premier connecteur est pris en compte (spawner, l.463) ;
- la préservation des mots de passe cherche l'ancien connecteur par `type` (`roles.ts`, l.500) : le second connecteur hériterait du token du premier ;
- l'UI indexe ses brouillons par type (`RolesPage.tsx`, `drafts[type]`) ;
- `slack-bridge` **remplace** la liaison de l'orchestrateur à chaque `subscribeOrch`.

Prérequis communs à toutes les plateformes :
- un **`id` stable par connecteur** (uuid dans `connectors_json`), transmis via `sub.connectorId` ou dans la configuration ;
- un merge des mots de passe par `id` ;
- une UI en liste avec ajout et suppression.

Points propres à Telegram :
- **Deux connecteurs, un même token, deux chats** (ou deux topics) : cas naturel, avec un seul poller et un routage par `(chatId, topicId)`. Le pool doit être indexé par token, et non par connecteur.
- **Deux tokens** : deux pollers indépendants.
- **Le même `(token, chatId)` deux fois** sur un rôle : à rejeter dans la validation (doublon).
- **Sortant** : `telegram.send_message` prend un paramètre `connector` (id ou label). Par défaut, c'est le connecteur d'où provient le dernier message, ou le premier. Le `source.connector` de l'inbox indique au lead où répondre.
- **Approbations** : `notifyApprovalRequested` s'arrête au **premier** envoi réussi, et le store n'a qu'une colonne d'identifiant de message. Pour publier la carte dans tous les chats, il faudrait une table `approval_messages(approval_id, connector_id, message_key)`. En v1, publier sur le premier connecteur où `notifications` vaut true suffit.
- **Notifications** : une diffusion par connecteur où `notifications` vaut true. Attention au flood : une limite d'environ 20 messages par minute et par groupe (à vérifier).

## 6. Plan d'implémentation

1. **Cœur générique** (~2 j, partagé avec Slack et les autres) :
   - `id` de connecteur et migration douce (id généré à la lecture si absent) ;
   - merge des mots de passe par `id` ;
   - retro-wire sur tous les connecteurs du type ;
   - `source` générique dans `read_inbox` ;
   - plateforme dans la provenance des approbations ;
   - seam `sendToOrchChannel(…, opts)` transmis dans `plugins/api.ts` ;
   - `notifyOrch?` et `CompositeNotifier`.
   - *Tests* : roles route (deux connecteurs du même type, sentinelle préservée pour le bon), spawner (deux `subscribeOrch` distincts), `read_inbox` (`source` pour `telegram`), `api.ts` (opts transmis).
2. **Pool et bot Telegram** (~2 j) : dépendance `grammy` et `@grammyjs/auto-retry` ; `TelegramBotPool` ; `deleteWebhook` + `getMe` au démarrage ; routage chat/topic ; liste blanche ; `requireMention` ; filtre anti-boucle ; gestion de 409 et de la migration de chat.
   - *Tests* (transformer grammY ou faux client) : refcount et démarrage partagé, routage `(chatId, topicId)`, General (`id 1`) jamais envoyé, liste blanche vide qui rejette tout, `is_bot` ignoré, 409 qui déclenche un backoff sans crash.
3. **Provider + schéma + outils MCP** (~1 j) : enregistrement intégré dans `index.ts` ; `telegram.send_message`, `create_topic`, `add_reaction`, `fetch_file`.
   - *Tests* : découpage à 4 096 (emoji en paire de substitution à la frontière, blocs de code), repli en `.md`, droits lead/worker, token absent des messages d'erreur.
4. **Approbations par boutons** (~1 j) : carte et clavier, callback qui réutilise `tryConsumeApprovalReaction` puis `answerCallbackQuery` et `editMessageReplyMarkup`, réponse texte, édition sur `approval.resolved`.
   - *Tests* : clic d'un utilisateur hors liste refusé, double clic qui renvoie `already_resolved`, `callback_data` de 64 octets au plus, clé `<chatId>:<msgId>` sans collision entre deux chats.
5. **UI** (~1 j) : liste de connecteurs, formulaire généré depuis le schéma, avertissement si `can_read_all_group_messages` vaut false, statut (en ligne / conflit 409 / token invalide).
6. **Phase 2** (optionnelle) : STT/TTS (réutiliser `openai.js`), webhook via `registerPublicRouter`, sortie HTML, persistance de l'offset `getUpdates` (dédoublonnage au redémarrage), un topic créé automatiquement par équipe.

## 7. Risques et questions ouvertes

- **Token partagé avec Hermes ou une autre instance** : erreur 409 permanente. Faut-il documenter « un bot dédié par instance swarm-os » et l'afficher clairement dans l'UI ?
- **Privacy mode** : dans un groupe, le lead ne verra rien hors commandes et réponses tant que le privacy mode n'est pas désactivé (puis le bot ré-ajouté) ou que le bot n'est pas admin. Il faut le documenter, et `getMe` permet de le détecter. La liste exacte de ce qui passe en privacy mode (les @mentions passent-elles ?) **n'est pas confirmée**.
- **Redélivrance au redémarrage** : sans offset persisté, les updates non acquittées (conservées 24 h) peuvent être rejouées et dupliquer un message dans l'inbox. Hermes persiste des reçus. Faut-il faire de même via `storage.kv` ou SQLite ?
- **Rate limits** (~1 message/s par chat, ~20/min par groupe, ~30/s globalement, valeurs de la doc Telegram de mémoire, à vérifier) : un lead bavard ajouté aux notifications peut déclencher un flood. auto-retry aide, mais un plafond côté swarm-os est sans doute nécessaire.
- **Fichiers sur un hôte SSH distant** : où déposer `fetch_file` ? Réutiliser le transport existant, en restant sous la limite de 20 Mo.
- **Intégré ou plugin** : l'intégré alourdit `packages/server` (grammY est léger et pur JS). L'alternative est un plugin « first-party » livré dans l'image. À trancher globalement pour toutes les plateformes Hermes.
- **Qui peut approuver ?** Hermes distingue demandeur, `approvers` et admins. swarm-os n'a que la liste blanche du connecteur. Suffit-il que tout utilisateur de la liste puisse approuver ?
- **Emojis de réaction** : vérifier la liste autorisée par Telegram (⏳ / ✅ / ❌ en sont probablement absents). C'est une raison de plus de privilégier les boutons.

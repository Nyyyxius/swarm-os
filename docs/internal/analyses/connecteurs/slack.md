# Connecteur Slack : analyse pour swarm-os

> Analyse en lecture seule, décembre 2026. Plateforme **prioritaire**.
> Sources swarm-os : `examples/plugins/slack-bridge/`, `modules/plugins/{connector-registry,api-types}.ts`,
> `modules/spawner/index.ts` (l.340-500), `modules/discord/{bot,pool,portal}.ts`, `modules/notify/*`,
> `modules/approvals/{discord-notify,reply,reaction}.ts`, `modules/mcp/tools.ts`, `http/routes/roles.ts`,
> `web/src/components/{RolesPage,RoleDialog,DiscordOnboarding}.tsx`, `examples/plugins/discord-agent/lib/*`.
> Sources Hermes : `plugins/platforms/slack/{plugin.yaml,gateway_env.py,adapter.py,adapter_socket_lifecycle.py,block_kit.py}`
> (commit `main` de décembre 2026) et la page de docs `hermesagent.com/docs/user-guide/messaging/slack`.

## 1. Résumé

- **Faisable, sans URL publique** : Socket Mode ouvre une WebSocket sortante, comme la Gateway Discord. Le service fonctionne donc derrière un NAT ou dans Docker, et ne demande ni dépendance native ni démon annexe.
- **Le plugin `slack-bridge` actuel n'est pas utilisable en production.** Il ouvre une connexion Socket Mode par orchestrateur. Or Slack **répartit** les événements entre les connexions d'une même app au lieu de les diffuser à toutes. Chaque équipe ne reçoit donc qu'une partie des messages, et l'app est limitée à 10 connexions. Le plugin n'a pas non plus de liste blanche, et le `thread_ts` est perdu dans `team.read_inbox`.
- **Effort** : (a) connecteur intégré à parité Discord, **L, environ 10 j** (dont environ 2 j de socle « N connexions par rôle », réutilisable pour toutes les plateformes) ; (b) plugin durci et pré-installé, **M, environ 6 j**, mais sans notifications système natives ni onboarding guidé, et avec environ 60 % des modifications du cœur de (a) quand même.
- **Recommandation : (a), intégré**, construit sur le chemin générique (`GenericConnector` + schéma) et non sur la forme « plate » de Discord. Livraison en 3 lots : passerelle de base (4 j), puis approbations et notifications (3 j), puis onboarding UI (2 j).
- **Bloquants à lever dans le cœur, quelle que soit la voie** : la projection `source` de `team.read_inbox` est réservée à Discord, le stockage des approbations est indexé sur `discord_message_id`, et l'identité d'un connecteur se limite à son type (masquage des mots de passe et retro-wire sur le premier connecteur du type).

## 2. Fonctionnement dans Hermes

**Transport et bibliothèque.** Hermes utilise `slack-bolt` (`AsyncApp` + `AsyncSocketModeHandler`) et `slack_sdk` (`AsyncWebClient`) en Socket Mode exclusivement (`adapter.py` l.17-30 et `connect()` l.1759). Un *watchdog* surveille la tâche Socket Mode et la relance (`adapter_socket_lifecycle.py`). Au arrêt, Hermes ferme d'abord la socket et **ensuite** retire le handler, parce que Bolt acquitte avant d'exécuter le listener : un événement acquitté puis perdu n'est jamais renvoyé.

**Identifiants.** `SLACK_BOT_TOKEN` (`xoxb-`) et `SLACK_APP_TOKEN` (`xapp-`, scope `connections:write`) (`plugin.yaml`). `SLACK_BOT_TOKEN` accepte **plusieurs** jetons pour gérer plusieurs workspaces avec la même app : `_load_slack_bot_tokens` crée un client par `team_id`. Point clé : `connect()` prend un **verrou de plateforme sur l'app token** (`_acquire_platform_lock("slack-app-token", …)`), précisément pour que deux profils Hermes n'ouvrent pas de Socket Mode sur la même app et ne se partagent pas les événements. C'est la même contrainte que pour swarm-os (section 4.2).

**Entrant.** Le handler `_handle_slack_message_impl` (l.4660) applique un préfiltre (bots, doublons, sous-types), puis la liste blanche **avant** tout téléchargement (`_early_reject_unauthorized`), puis la gestion des mentions. Il réhydrate ensuite le contexte du fil et télécharge les médias. Dédoublonnage par `ts` : un unfurl de lien produit un `message_changed`.
- **DM vs canal** (docs) : en DM 1:1, le bot répond à tout. Dans un canal, une @mention est requise par défaut (`require_mention`) et le bot répond dans un fil. Dans un fil où il a déjà une session, la mention n'est plus requise (`SLACK_THREAD_REQUIRE_MENTION` permet de durcir). Les MPIM (DM de groupe) suivent les règles des canaux. Le bot ne rejoint pas seul les canaux : il faut `/invite`.
- **Fils** : Slack n'a pas d'objet « thread ». Un fil est identifié par le `ts` du message parent (`thread_ts`). Pour « créer » un fil, Hermes poste un message d'amorce et renvoie son `ts` (`create_handoff_thread`, l.1858).
- **Réactions** : 👀 à la réception, puis ✅ ou ❌ en fin de traitement (`_react`, l.3224-3237), seulement si le bot est adressé. Des réactions peuvent aussi déclencher l'agent (`SLACK_REACTION_TRIGGERS`).

**Sortant.** `send()` convertit le Markdown en mrkdwn (`format_message`, l.3104 : tableaux mis en bloc de code, code protégé, `<!channel>`, `<!here>` et `<!everyone>` neutralisés), puis découpe à `MAX_MESSAGE_LENGTH = 39000` (la limite Slack est de 40 000). Les erreurs `ratelimited` ou 429 déclenchent une relance avec `Retry-After` ou un backoff exponentiel (l.2285, l.5992). Les statuts « en train d'écrire » passent par `assistant.threads.setStatus` (scope `assistant:write`).

**Approbations.** Cartes Block Kit (`_send_exec_approval_prompt`, l.5076) : une section mrkdwn plafonnée à 3000 caractères (au-delà, `invalid_blocks` et la carte n'a plus de boutons), suivie d'un bloc `actions` (`hermes_approve_once`, `_session`, `_always`, `hermes_deny`). Au clic, `_begin_interaction` fait `ack()` puis **vérifie l'autorisation du cliqueur**. Hermes résout ensuite, avec une garde anti double-clic (pop atomique), puis `chat.update` remplace les boutons par la décision (`_finalize_interactive_message`).

**Médias.** Entrant : `url_private_download` est téléchargé avec `Authorization: Bearer xoxb` (scope `files:read`). Les audios sont transcrits (STT). Sortant : `files_upload_v2` (scope `files:write`), avec les images groupées par 10.

**Liste blanche.** `SLACK_ALLOWED_USERS` (ID de membres `U…`/`W…`) est **obligatoire et fail-closed** : sans elle, la passerelle refuse tout (`gateway_env.py` `AUTHZ`, docs). `SLACK_ALLOW_ALL_USERS` est réservé au dev. `SLACK_ALLOW_BOTS` vaut `none`, `mentions` ou `all`. `SLACK_ALLOWED_CHANNELS` complète le dispositif.

**Scopes documentés par Hermes** : `chat:write app_mentions:read channels:history channels:read groups:history im:history im:read im:write mpim:history mpim:read users:read files:read files:write`. En option : `groups:read assistant:write reactions:read`. Événements : `message.im message.mpim message.channels message.groups app_mention`, plus `reaction_added` et `reaction_removed` en option. Hermes génère le manifest via `hermes slack manifest --write`. La page de docs ne publie pas le YAML et je ne l'ai pas lu dans le code CLI : **non confirmé**.

## 3. Équivalent Node.js

| Paquet | Version npm actuelle | Engine | Remarque |
|---|---|---|---|
| `@slack/socket-mode` | **3.2.0** | Node ≥ 20 | v3 : erreurs typées (`SMWebsocketError`…), Node 18 abandonné |
| `@slack/web-api` | **8.7.0** | Node ≥ 20 | v8 : axios remplacé par `fetch` natif, erreurs typées (`WebAPIRateLimitedError.retryAfter`), `files.upload` supprimé (passer par `filesUploadV2`) |
| `@slack/bolt` | 5.2.0 | Node ≥ 20 | embarque express 5, `@slack/oauth`, le receiver HTTP… : **inutile ici** |

- **Choix : `@slack/socket-mode` + `@slack/web-api` en direct**, comme `slack-bridge`. On reproduit le modèle `DiscordBotService` (un service par jeton) sans la couche Bolt : swarm-os a déjà son propre routage, Bolt n'apporterait que du poids et un second express. Ces deux paquets sont en pur JS, sans module natif. `node:24-bookworm-slim` (Dockerfile) et `engines.node >= 22` (package.json racine) sont compatibles.
- **`slack-bridge` cible encore `^2.0.2` / `^7.8.0`** : ce sont les majeures précédentes. Une montée en v3/v8 est nécessaire. **À vérifier** : la v3 de socket-mode n'a plus `ws` dans ses dépendances (WebSocket natif de Node ≥ 22 ?) et l'API d'émission (`on('message')`, `on('interactive')`, `on('slack_event')`) est probablement inchangée. À confirmer avec un test d'intégration.
- **Connexion** : `apps.connections.open` (app token) renvoie une URL `wss://` à usage unique. Le client gère reconnexions et `disconnect` d'avertissement : Slack recycle les sockets toutes les quelques heures. **Chaque enveloppe doit être acquittée en moins de 3 s**, sinon Slack la renvoie (`retry_attempt`) : il faut dédoublonner par `event_id` ou par `(channel, ts)`.
- **Pas de webhook entrant** : pas de vérification de signature (`X-Slack-Signature`) à implémenter. Le mode HTTP Events API est écarté, car il exigerait une URL publique.
- **Limites à connaître** : `apps.connections.open` est en Tier 1 (environ 1 par minute), d'où un vrai risque d'orage de reconnexion avec une socket par orchestrateur. `chat.postMessage` a une limite spéciale d'environ 1 message par seconde et par canal (avec rafales). `chat.update` et `reactions.add` sont en Tier 3 (environ 50 par minute). `conversations.history` et `conversations.replies` sont limités à 1 requête par minute pour les apps *commerciales* non Marketplace créées après mai 2025. Les apps internes d'un workspace (notre cas) en sont exemptées, **à revérifier** au moment de l'implémentation. `WebClient` relance automatiquement les 429.

## 4. Implémentation dans swarm-os

### 4.1 Écarts de `slack-bridge` (état actuel)

| # | Problème | Gravité |
|---|---|---|
| 1 | Une `SocketModeClient` par orchestrateur (`index.js` l.73-74). Avec N équipes sur la même app, Slack **répartit** chaque événement vers une seule socket, donc chaque équipe perd environ (N-1)/N des messages. Au-delà de 10 équipes, la connexion est refusée. Chaque création d'équipe appelle aussi `apps.connections.open` (Tier 1). | **Bloquant** |
| 2 | Aucune liste blanche : tout membre du canal (y compris un invité Slack Connect) pilote le lead. | **Bloquant** (sécurité) |
| 3 | `team.read_inbox` ne projette `source` que pour `sourceKind === 'discord'` (`mcp/tools.ts` l.432-490) : le `ts` et le `thread_ts` Slack sont perdus. La description de l'outil promet pourtant « use the thread_ts from an inbound message's source ». | Élevée |
| 4 | Le filtre `subtype != null` rejette `file_share` : les messages avec pièce jointe sont **ignorés**. | Élevée |
| 5 | `bindings` est indexé par orchId : deux connecteurs Slack sur un même rôle s'écrasent. | Moyenne |
| 6 | L'outil s'appelle `slack-bridge.send` (`mcp-registry.ts` l.80 : `${pluginName}.${name}`), alors que la doc annonce `slack.send`. Pas de découpage des messages longs, pas de conversion mrkdwn, pas de réaction ⏳, pas de `sendToOrchChannel` (les approbations ne passent jamais par Slack). | Moyenne |
| 7 | Pas de notifications système (`Notifier` est câblé uniquement sur le webhook Discord, `spawner.notifierFor`). | Moyenne |

> Constat transverse : **le Discord intégré n'a pas de liste blanche non plus.** Tout membre du canal peut parler au lead et **résoudre une approbation** (`approvals/reply.ts` ne contrôle que la corrélation du message). Le plugin `discord-agent` est, lui, fail-closed (`lib/gateway.js` l.228-319). Le connecteur Slack doit naître fail-closed, et il faut backporter ce comportement dans Discord.

### 4.2 Architecture cible (intégré)

```
modules/slack/
  app.ts        SlackAppService : 1 SocketModeClient + 1 WebClient par app token ;
                routage channelId → Set<SlackSub> ; dédoublonnage ; allowlist ; ack ⏳
  pool.ts       SlackAppPool : Map<appToken, SlackAppService>, refcount par (orchId, connectorId),
                démarrage partagé (Map<token, Promise>) — calqué sur discord/pool.ts
  format.ts     markdown → mrkdwn, échappement & < >, neutralisation <!channel|here|everyone>, chunking
  portal.ts     auth.test, conversations.info, users.info (onboarding + validation)
  blocks.ts     carte d'approbation Block Kit, rendu post-décision
notify/slack.ts           SlackNotifier implements Notifier (via le bot, pas via un webhook)
approvals/slack-notify.ts (ou généraliser discord-notify.ts en channel-notify.ts)
http/routes/slack.ts      POST /api/slack/validate, POST /api/slack/check-channel
```

**Clé du pool = app token.** Une app Slack correspond à une socket Socket Mode, et plusieurs rôles ou orchestrateurs s'y abonnent sur des canaux distincts, ou sur le même canal avec fan-out comme dans `DiscordBotService.subscriptions`. Au démarrage, `auth.test(botToken)` renvoie `team_id`, `user_id` et `bot_id`. On vérifie que deux connecteurs partageant un `appToken` ont le même `botToken` : sinon, rejet 422 à l'écriture du rôle, car une app n'a qu'un bot user par workspace. Il faut documenter « **une app Slack par instance swarm-os** » : une seconde instance (ou un Hermes) branchée sur la même app volerait la moitié des événements. On peut mettre un **verrou consultatif** dans le KV pour détecter deux pools sur le même jeton dans le même process.

**Schéma de config** (type `slack`, `GenericConnector` validé par `PluginConfigSchema`, enregistré `builtin: true`) :

| Champ | Type | Requis | Notes |
|---|---|---|---|
| `name` | string | non | libellé de la connexion (UI), voir section 5 |
| `appToken` | password | oui | `xapp-…`, regex `^xapp-` |
| `botToken` | password | oui | `xoxb-…`, regex `^xoxb-` |
| `channelId` | string | oui | `^[CG][A-Z0-9]{8,}$`. Accepter l'alias `channel` (rétrocompatibilité avec les rôles `slack-bridge`) |
| `allowedUserIds` | string (CSV) | **oui** | `U…`/`W…` ; vide = rien n'entre (fail-closed, avertissement une seule fois) |
| `trigger` | enum `all`/`mention` | non | défaut `all` (canal dédié, parité Discord) ; `mention` = seulement `app_mention` et les fils déjà ouverts |
| `ackReaction` | boolean | non | défaut `true` (⏳ `:hourglass_flowing_sand:`) |
| `notifications` | boolean | non | défaut `true` : notifications système postées dans le canal |
| `includeBotMessages` | boolean | non | défaut `false` |

Les DM (`message.im`) restent **hors v1** : un DM n'a pas de canal de rattachement. Avec plusieurs rôles sur la même app, le routage serait ambigu (il faudrait une connexion « cible DM » désignée). On les traite en v2.

**Abonnement.** `subscribeOrch(config, sub)` appelle `pool.subscribe(appToken, botToken, {orchId, connectorId, channelId, allow, sub})`. `unsubscribeOrch(orchId)` retire **toutes** les liaisons de l'orch et arrête la socket au dernier abonné. `stopAll()` vide le pool. Il faut conserver l'invariant du pool Discord : un orch reste sur le jeton capturé à l'abonnement.

**Entrant** (`socket.on('message')` + `on('app_mention')`) :
1. `ack()` immédiat, puis dédoublonnage par `event_id` (LRU de 1000 entrées) ;
2. on ignore `bot_id`/`app_id` et `user === botUserId`, ainsi que les sous-types autres que `file_share`, `thread_broadcast` ou absent ;
3. pour Slack Connect, on ignore `event.user_team !== team_id` sauf si l'utilisateur est explicitement dans la liste blanche ;
4. liste blanche **avant** tout travail ;
5. approbation par réponse : si `thread_ts` correspond au `ts` d'une carte d'approbation, on appelle `tryConsumeApprovalReply({referenceMessageId: \`${channel}:${thread_ts}\`, …})` ;
6. `pushToLeadInbox(renderSlack(ev), {from: 'slack:<display_name>', sourceKind:'slack', sourceMessageId: ts, threadId: thread_ts, connectorId})` ;
7. réaction ⏳ (`reactions.add`, en best-effort).

Le rendu entrant résout `<@U…>` en `@nom` (`users.info`, cache) et `<url|texte>` en `texte (url)`, et liste les fichiers.

**Sortant : outils MCP** (dans `mcp/tools.ts`, préfixe `slack.`, mêmes gardes que Discord) :
- `slack.send_message({content, thread_ts?, connection?, broadcast?})` : réservé au lead à la racine du canal, un worker ne peut poster que dans un fil (`requireLeadOrThread`). La conversion mrkdwn et le **découpage côté serveur** sont automatiques (contrairement à `discord.send_message`, qui demande au lead de découper) ; l'outil renvoie `{ts, channel}`.
- `slack.create_thread({text, connection?})` : poste un message d'amorce et renvoie `thread_ts` (même principe que Hermes).
- `slack.add_reaction({ts, emoji?})` : liste fermée d'emojis comme `ALLOWED_REACTION_EMOJIS`, convertis en noms Slack (`hourglass_flowing_sand`, `eyes`, `arrows_counterclockwise`, `pray`, `tada`). Les emojis d'approbation sont interdits.
- (v2) `slack.upload_file({path, thread_ts?})` : `filesUploadV2`, chemin borné au cwd de l'orch.
- `team.read_inbox` : généraliser `source` en union discriminée `{kind:'slack', message_ts, thread_ts?, channel_id, connection?}` (en ajout, sans toucher à la variante Discord).

**Longueur et format.** Slack tronque `text` à 40 000 caractères et recommande ≤ 4 000. Un bloc `section` est plafonné à 3 000 caractères et un message à 50 blocs. Recommandation : `text` mrkdwn découpé à **3 900** caractères, en coupant sur un paragraphe, puis une ligne, puis une espace (réutiliser l'algorithme `chunkText` de `discord-agent/lib/reply.js`), sans jamais couper un bloc ``` ouvert. Le premier morceau porte `thread_ts`. mrkdwn diffère du Markdown : `*gras*`, `_ital_`, `~barré~`, `<url|libellé>`, pas de titres ni de tableaux, et `&`, `<`, `>` à échapper. On convertit `**x**` en `*x*`, `# T` en `*T*`, les tableaux en bloc de code et `[l](u)` en `<u|l>`. Alternative : le bloc Block Kit `markdown` (Markdown standard, destiné aux apps IA ; **plafond d'environ 12 000 caractères par message, à vérifier**). C'est plus simple, mais moins robuste pour les fils longs, donc à garder pour une v2.

**Notifications système.** On ajoute `SlackNotifier implements Notifier`, qui poste via le `WebClient` du pool (pas d'Incoming Webhook : cela éviterait le scope `incoming-webhook` et une installation OAuth par canal). Le rendu utilise des *attachments* legacy avec `color` (seul moyen d'avoir la barre de couleur des embeds Discord) ou un bloc `header` avec des `fields`, et un délai maximal de 5 s sans jamais lever d'exception. `spawner.notifierFor(role)` devient un **CompositeNotifier** qui agrège le webhook Discord et chaque connexion Slack où `notifications = true`, avec repli sur le notifier global. `muteUntil` doit être propagé.

**Approbations** (`discord-notify.ts` à généraliser en `channel-notify.ts`) :
- La carte est en Block Kit : section mrkdwn (≤ 3 000 caractères, contenu `requestedSummary` tronqué) et un bloc `actions` à 3 boutons : `swarm_approve` (primary), `swarm_approve_always` et `swarm_deny` (danger), avec `value = approvalId`. Le `text` de repli reprend le protocole de réponse.
- **Interactivity en Socket Mode** : les clics arrivent dans des enveloppes `interactive` (`socket.on('interactive')`), sans Request URL. Le manifest doit contenir `interactivity.is_enabled: true`. Le traitement : `ack()`, contrôle **liste blanche du cliqueur** (fail-closed), puis résolution, puis `chat.update` qui remplace les boutons par « Approuvé par @x ». La garde double-clic est fournie par l'idempotence de `resolveApproval` (`already_resolved`).
- Intégration au cœur sans nouveau résolveur : mapper `action_id` vers l'emoji et appeler `tryConsumeApprovalReaction({messageId, emoji, reactor})` existant (✅, ♾, ❌). Une méthode `tryConsumeApprovalAction` explicite serait plus propre, mais il faudrait la propager dans `api.ts` et dans `connector-registry.ts` (voir les avertissements dans `api-types.ts`).
- Réponse texte dans le fil de la carte (`oui` / `non` / `ne plus demander`) : même résolveur que Discord (`approvals/reply.ts` + `decision.ts`). Réactions `:white_check_mark:`, `:infinity:` et `:x:` en option (scope `reactions:read` + événement `reaction_added`).
- **Stockage** : un `ts` Slack n'est unique que dans son canal. On réutilise la colonne `discord_message_id` avec la valeur `slack:<channel>:<ts>` (sans migration) ou on la renomme en `channel_message_ref` (migration `ensureColumn` + index). Le `by: 'discord:<author>'` codé en dur dans `reply.ts` et `reaction.ts` doit devenir paramétrable (`slack:<user>`).
- Le texte de la carte (`buildApprovalText`) utilise `**gras**` Discord : il faut une variante mrkdwn.

**Pièces jointes entrantes.** Contrairement aux URL CDN Discord, les fichiers Slack (`url_private`) exigent le bearer `xoxb`, donc l'agent ne peut pas les ouvrir. En v1, on liste dans l'inbox `nom (type, taille) — id F…` et on ajoute un outil `slack.fetch_file({file_id})`, qui télécharge (`files.info` puis `fetch` avec en-tête Authorization, taille ≤ 20 Mo) dans `<cwd>/.swarm/inbox-files/`. La redirection vers la page de connexion Slack doit être traitée comme une erreur, comme `is_slack_signin_redirect` côté Hermes.

**Sécurité, récapitulatif.** Liste blanche fail-closed sur les messages, réponses, réactions et boutons. Pas de messages de bots par défaut. Échappement des mentions de diffusion en sortie. Jetons masqués en lecture (`format: password` → `redactConfigForRead`) et **jamais** journalisés (attention au mode debug de `@slack/logger` ; la v8 masque les corps de réponse). `token_rotation_enabled: false`, sinon le `xoxb` expire au bout de 12 h. Pas de signature à vérifier (Socket Mode).

### 4.3 Manifest d'app Slack minimal (prêt à coller)

```yaml
display_information:
  name: swarm-os
  description: Relie un canal Slack au lead d'une équipe swarm-os.
  background_color: "#111827"
features:
  bot_user:
    display_name: swarm-os
    always_online: true
oauth_config:
  scopes:
    bot:
      - chat:write          # poster, chat.update (cartes d'approbation)
      - channels:history    # message.channels (canaux publics)
      - groups:history      # message.groups (canaux privés)
      - channels:read       # conversations.info (onboarding, canal public)
      - groups:read         # conversations.info (canal privé)
      - app_mentions:read   # trigger = mention
      - reactions:write     # ack ⏳
      - reactions:read      # approbation par réaction (optionnel)
      - users:read          # résolution des noms / users.info
      - files:read          # pièces jointes entrantes
settings:
  event_subscriptions:
    bot_events:
      - message.channels
      - message.groups
      - app_mention
      - reaction_added
  interactivity:
    is_enabled: true        # boutons Block Kit — livrés via Socket Mode, pas d'URL
  org_deploy_enabled: false
  socket_mode_enabled: true
  token_rotation_enabled: false
```

Ajouts v2 : `files:write` (envoi de fichiers) ; `im:history`, `im:write` et l'événement `message.im`, avec `features.app_home.messages_tab_enabled: true` pour les DM.

### 4.4 Onboarding opérateur (`SlackOnboarding.tsx`, équivalent de `DiscordOnboarding.tsx`)

1. **Créer l'app depuis le manifest** : bouton « Copier le manifest », puis lien `https://api.slack.com/apps?new_app=1`. Le pré-remplissage via `&manifest_yaml=<urlencodé>` est **à vérifier**.
2. **Installer dans le workspace** (*Install App*), puis copier le **Bot User OAuth Token** `xoxb-`.
3. **Basic Information → App-Level Tokens → Generate**, avec le scope `connections:write`, puis copier `xapp-`.
4. **Valider** : `POST /api/slack/validate {botToken, appToken}`, côté serveur `auth.test` (affiche workspace, bot et `app_id`). L'app token est vérifié par `apps.connections.open` **une seule fois** (Tier 1), sans ouvrir de socket.
5. **Canal** : coller l'ID (clic droit sur le canal, puis *Copy link* ; l'ID est à la fin) et faire `/invite @swarm-os`. Le bouton « Vérifier » appelle `conversations.info` (`is_member`) via `POST /api/slack/check-channel`.
6. **Liste blanche** : coller des Member IDs (profil, puis ⋮, puis *Copy member ID*). Le serveur résout et affiche les noms (`users.info`), et l'UI refuse d'enregistrer si la liste est vide.
7. **Message de test** (optionnel) : un `chat.postMessage` « swarm-os connecté ».

Comme pour Discord, les appels passent par le serveur (CORS, et le jeton ne transite jamais dans les en-têtes du SPA).

## 5. Plusieurs connexions Slack par rôle

Le modèle actuel suppose **un connecteur par type**. Ce qui casse avec deux connecteurs Slack :
- `roles.ts` `parseConnectors` : `previous.find(p => p.type === c.type)` restaure le **jeton du premier** connecteur dans le second quand l'UI renvoie la sentinelle. Il y a donc un risque de fuite ou de mélange de jetons. Il faut un `id` stable par connecteur (UUID généré à la création, renvoyé par l'API) et une restauration par `id`.
- `spawner.retroWireConnectorType` : `.find` remplace `.filter` (seul le premier connecteur était rebranché).
- `ChannelConnectorProvider` : `subscribeOrch(config, sub)` ne connaît pas le connecteur. Il faut ajouter `sub.connectorId` (en ajout ; les plugins l'ignorent). `unsubscribeOrch(orchId)` reste global.
- `RolesPage.tsx` `ConnectorsSection` : brouillons indexés par **type**, une seule instance affichée. Il faut une liste « + Ajouter une connexion » avec un formulaire par instance, un champ `name` et un bouton de suppression.
- **Outils MCP** : le lead doit pouvoir choisir sa connexion. On ajoute un paramètre `connection` (nom ou id), obligatoire seulement s'il y a plusieurs connexions Slack ; sinon `SLACK_AMBIGUOUS_CONNECTION`. `team.read_inbox` expose `source.connection` pour que la réponse reparte au bon endroit.
- **Pool** : deux connexions du même rôle sur la même app partagent la socket (deux canaux sur une app). Sur deux apps différentes, ce sont deux sockets. Clé d'abonnement : `(orchId, connectorId)`.
- **Approbations et notifications** : on poste sur **toutes** les connexions où `notifications=true`, ou sur la première seulement (à décider ; je recommande une option `approvals: boolean` par connexion, vraie sur la première par défaut). La correlation `slack:<channel>:<ts>` reste non ambiguë.
- **Discord** : le pool est indexé `orchToken: Map<orchId, token>`, donc deux bots Discord par rôle sont aussi impossibles aujourd'hui. Ce socle commun profite à toutes les plateformes. Le chiffrer **une fois** (environ 2 j), hors Slack.

## 6. Plan d'implémentation (voie a)

| Lot | Contenu | Effort |
|---|---|---|
| **0. Socle multi-connexion** (commun) | `id`/`name` sur `Connector`, restauration des mots de passe par id, `sub.connectorId`, retro-wire `.filter`, liste UI générique, union `source` dans `read_inbox` | 2 j |
| **1. Passerelle Slack** | `modules/slack/{app,pool,format}.ts`, provider intégré `slack` (`builtin:true`), schéma + validation regex, liste blanche fail-closed, dédoublonnage, fils, ⏳, outils `slack.send_message` / `create_thread` / `add_reaction`, découpage + mrkdwn | 3,5 j |
| **2. Notifications + approbations** | `SlackNotifier` + `CompositeNotifier`, carte Block Kit, handler `interactive`, réponse dans le fil, réactions, généralisation de `discord-notify` et des colonnes ou provenance du store | 2,5 j |
| **3. Onboarding** | routes `/api/slack/{validate,check-channel}`, `portal.ts`, `SlackOnboarding.tsx`, doc `docs/slack.md` + manifest | 1,5 j |
| **4. Fichiers** | rendu des fichiers entrants + `slack.fetch_file` ; (v2) `upload_file` | 0,5 à 1 j |
| **Migration** | `slack-bridge` : son type `slack` entre en collision avec le type intégré réservé (`ConnectorRegistry.register` lève une exception). On renomme le plugin en exemple pédagogique (`slack-bridge-example`, type `slack-example`) et on accepte l'alias `channel` pour les rôles existants | 0,5 j |

**Total ≈ 10 j** (8 j spécifiques à Slack + 2 j de socle). Un premier Slack utilisable (lots 0 et 1) arrive à J+5.

**Tests à écrire** (vitest, `WebClient` et `SocketModeClient` injectés comme `DiscordBotPool.createBot`) :
- `pool.test.ts` : deux orchs sur le même app token donnent **une seule** socket ; refcount ; arrêt au dernier ; démarrage concurrent partagé ; échec de démarrage → `null` sans crash ; app token identique avec bot tokens différents → rejet.
- `app.test.ts` : routage canal → abonnés et fan-out ; liste blanche vide = rien (avertissement une seule fois) ; utilisateur hors liste ignoré ; bot, sous-type `message_changed` et propres messages ignorés ; `file_share` accepté ; doublon `event_id` ignoré ; `thread_ts` transmis ; ⏳ seulement si livré ; Slack Connect (`user_team` étranger) ignoré.
- `format.test.ts` : `**b**` → `*b*`, liens, tableaux, échappement `& < >`, `<!channel>` neutralisé, découpage à 3 900 sans casser un bloc ```, jamais de morceau vide.
- Approbations : clic par un utilisateur hors liste → ignoré et non résolu ; clic → `resolveApproval` + `chat.update` ; double clic → `already_resolved` ; réponse dans le fil → résolveur de réponse ; corrélation `slack:<ch>:<ts>`.
- `roles.ts` : deux connecteurs Slack, sentinelle → chaque jeton restauré depuis **son** id ; regex `xapp-` / `xoxb-` ; `allowedUserIds` vide → rejeté par l'UI et accepté par l'API avec avertissement (à décider).
- `mcp/tools` : un worker hors fil → `PERMISSION_DENIED` ; connexion ambiguë → erreur ; `read_inbox` expose `source.kind='slack'`.
- `notify/slack.test.ts` : délai maximal, ne lève jamais d'exception, `muteUntil` respecté.
- Un test d'intégration **manuel** documenté (workspace de test) : socket-mode v3 et événements `interactive`.

**Voie (b) chiffrée pour comparaison.** On garde le plugin et on le corrige : pool par app token, liste blanche, `sendToOrchChannel` + boutons (via le résolveur de réaction), découpage et mrkdwn, `file_share` (2,5 j). Il faut en plus les changements du cœur, de toute façon nécessaires : source dans `read_inbox`, socle multi-connexion, provenance des approbations (2,5 j). Pré-installation : `COPY examples/plugins/slack-bridge` dans le répertoire des plugins de l'image et `npm install --omit=dev` au build. Le scan `dir` de `host.ts` l'enregistre, mais **désactivé** : l'opérateur doit encore l'activer et accorder ses capacités (1 j). **Environ 6 j.** Ce qui manque dans cette voie : les notifications système (le plugin peut écouter `approval.requested` et `session.status_changed` via `events`, mais doit réimplémenter la logique de `Notifier`) ; l'onboarding guidé (seul le formulaire générique dérivé du schéma est disponible) ; les relances du `guard()` de crash de plugin, et la quarantaine, sur un composant devenu critique.

**Recommandation : (a).** Slack étant la priorité, il doit être de première classe comme Discord, avec onboarding, notifications et approbations. Les 6 j de (b) laisseraient de toute façon 4 j de travail pour atteindre la parité. Le cœur doit être modifié dans les deux voies, et le chemin générique (`GenericConnector` + schéma) évite de multiplier les cas « plats » comme Discord.

## 7. Risques et questions ouvertes

1. **Partage d'app entre instances** : deux swarm-os (dev et prod) ou un Hermes sur la même app Slack se partagent les événements, sans aucun signal d'erreur. Il faut le documenter et le détecter : avertissement si `apps.connections.open` signale d'autres connexions actives (**à vérifier** : l'API expose-t-elle le nombre de connexions ?).
2. **API socket-mode v3** : les noms d'événements et `ack()` sont présumés inchangés depuis la v2. À confirmer avant de coder.
3. **Bloc `markdown` vs conversion mrkdwn** : la limite d'environ 12 000 caractères et le support dans les fils sont à confirmer.
4. **DM** : il faut décider du routage (connexion « cible DM ») avant de les ouvrir. Hors v1.
5. **Slack Connect / Enterprise Grid** : un ID `W…`, des fichiers redirigés vers la page de connexion, le champ `user_team`. À tester si l'utilisateur est concerné.
6. **Rate limits `chat.postMessage`** (environ 1 par seconde et par canal) : un lead verbeux avec un découpage en rafale peut recevoir des 429. `WebClient` relance, mais l'outil MCP doit avoir un délai maximal (5 s comme Discord ? probablement trop court si un 429 survient).
7. **Approbation multi-connexions** : sur quel canal poster la carte, et une seule fois ou partout ? (section 5)
8. **Backport de la liste blanche sur Discord intégré** : c'est un changement de comportement (les rôles existants deviendraient muets si la liste est fail-closed). Prévoir une migration « liste vide = ouvert + avertissement » pour Discord uniquement, ou un drapeau explicite.
9. **Collision du type `slack`** avec les instances qui ont déjà activé `slack-bridge` : la migration doit désactiver proprement le plugin avant d'enregistrer le provider intégré, sinon `register` lève une exception au démarrage selon l'ordre de chargement.

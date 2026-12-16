# Connecteur Signal : analyse de faisabilité

> Analyse en lecture seule, décembre 2026. Référence : Hermes Agent `plugins/platforms/signal/`
> (adapter.py, plugin.yaml, gateway_env.py, register.py, setup.py, standalone.py,
> signal_format.py, signal_rate_limit.py), doc hermesagent.com/docs/user-guide/messaging/signal,
> man `signal-cli-jsonrpc(5)` et README `bbernhard/signal-cli-rest-api`.

## 1. Résumé

- **Faisable**, sans dépendance npm native : le transport se résume à du HTTP sortant (JSON-RPC + SSE) vers un **daemon signal-cli**, qui tourne dans un **conteneur annexe** (JVM ou binaire GraalVM).
- **Effort : M, environ 6 à 8 jours** : provider, pool et outils en 4 à 5 jours, puis 1,5 jour pour la liaison par QR dans l'UI et 1 jour pour la doc, le compose et les tests.
- Le bloquant n'est pas le code. C'est **l'exploitation** : il faut un sidecar signal-cli à maintenir à jour, un numéro dédié ou un appareil lié, et une API **sans authentification** à isoler sur le réseau Docker.
- **Recommandation : un plugin first-party `signal-bridge`** livré dans le dépôt, comme `slack-bridge` et `discord-agent`, et pas un module intégré. Le seam `ChannelConnectorProvider` (avec `sendToOrchChannel` et `tryConsumeApprovalReaction`) suffit déjà. Seules quelques corrections génériques du cœur sont nécessaires (§5).
- On cible l'API **JSON-RPC native de `signal-cli daemon --http`**, comme Hermes, et **pas** l'API REST de `signal-cli-rest-api`.

## 2. Fonctionnement dans Hermes

**Transport** (`adapter.py`) : un daemon signal-cli en mode HTTP (`signal-cli --account +N daemon --http 127.0.0.1:8080`).
- Entrant : **SSE** `GET {url}/api/v1/events?account=<n°>`. Hermes reconnecte avec un backoff exponentiel (2 s → 60 s, jitter de 20 %). Un *health monitor* appelle `GET /api/v1/check` après 120 s sans activité SSE et force la reconnexion.
- Sortant : **JSON-RPC 2.0** `POST {url}/api/v1/rpc`. Méthodes utilisées : `send`, `sendReaction`, `sendTyping`, `getAttachment`, `listContacts`, `getContact`.
- Bibliothèque : `httpx` seulement. Aucun SDK Signal : toute la crypto vit dans signal-cli.

**Identifiants** (`plugin.yaml`, `gateway_env.py`) : `SIGNAL_HTTP_URL` et `SIGNAL_ACCOUNT` (format E.164). Il n'y a **aucun secret**, car le daemon n'a pas d'authentification. Un verrou « signal-phone » empêche deux listeners sur le même numéro (`_acquire_platform_lock`).

**Entrant** (`_handle_envelope`) :
- `chat_id` vaut le numéro (ou l'UUID) de l'expéditeur en DM, et `group:<groupId>` en groupe.
- Filtres appliqués :
  - les messages de soi-même sont ignorés ;
  - le « Note to Self » est accepté via `syncMessage.sentMessage` ;
  - les échos de nos propres envois sont reconnus par une LRU des `timestamp` envoyés (TTL de 300 s) ;
  - les stories sont ignorées ;
  - les enveloppes sans contenu (mise à jour de clé de profil, par exemple) sont ignorées.
- Les messages édités sont relus dans `editMessage.dataMessage`.
- Les mentions (caractère `U+FFFC`) sont remplacées par `@id`. L'auto-mention du bot est retirée.
- **Pas de threads** dans Signal. La « réponse » est une **citation** (`quote.id` = timestamp du message cité, `quote.author`). Hermes garde un FIFO des timestamps envoyés pour reconnaître une citation de ses propres messages.

**Liste blanche** :
- `SIGNAL_ALLOWED_USERS` : numéros ou UUID séparés par des virgules.
- `SIGNAL_ALLOW_ALL_USERS` : réservé au développement.
- `SIGNAL_GROUP_ALLOWED_USERS` : non défini = groupes **désactivés**, des ID = seulement ces groupes, `*` = tous.
- `SIGNAL_REQUIRE_MENTION` : en groupe, ne répondre que si le bot est mentionné.
- Sans allowlist, la gateway propose un **pairing** par code (`hermes pairing approve signal CODE`). Par défaut, tout est refusé.
- Les pièces jointes ne sont téléchargées **que** si l'expéditeur est autorisé (`_is_sender_authorized(...) is True`).

**Médias** :
- Entrant : `getAttachment` renvoie du base64. Le type est deviné par magic bytes. Les notes vocales Android (AAC ADTS) sont remuxées en `.m4a` via ffmpeg pour le STT Whisper. Limite de 100 Mo.
- Sortant : `send` avec `attachments: [chemin]`, par lots de 32. Un **ordonnanceur token-bucket** (`signal_rate_limit.py`) gère le rate-limit des pièces jointes : capacité de 50, `retryAfter` lu sur une erreur `-5` ou `RATE_LIMIT_FAILURE`.

**Formatage** (`signal_format.py`) : le Markdown est converti en texte brut avec des plages `textStyle` (`start:len:BOLD`). Les messages longs sont découpés à 8000 unités UTF-16, en recalculant les styles de chaque morceau. **Pas d'édition** de message (`SUPPORTS_MESSAGE_EDITING = False`).

**Réactions** : Hermes **émet** 👀 au début du traitement, puis ✅ ou ❌ à la fin (`sendReaction` avec `targetAuthor`/`targetTimestamp`, retrait avec `remove: true`). Il ne **consomme pas** les réactions entrantes : une enveloppe `dataMessage.reaction` n'a pas de texte et elle est ignorée.

**Non confirmé** :
- Le mécanisme d'approbation de Hermes sur Signal. Rien dans l'adaptateur : c'est probablement des commandes texte côté gateway.
- La doc de setup (`setup.py`, `register.py`) renvoie vers `bbernhard/signal-cli-rest-api`, alors que l'adaptateur parle l'API **native** de signal-cli (`/api/v1/rpc`), que l'image REST n'expose pas. Cette incohérence apparente côté Hermes reste à vérifier.

**Mise en place côté Hermes** : Java 17+ d'après la doc (les versions récentes de signal-cli demandent probablement Java 21, **à vérifier**). On lie un appareil avec `signal-cli link -n "HermesAgent"` (QR ou URI à scanner dans *Paramètres → Appareils liés*), puis on lance le daemon. L'enregistrement d'un numéro neuf n'est pas documenté.

## 3. Équivalent Node.js

**Il n'existe pas de SDK Node Signal utilisable.** libsignal-client a des bindings Node, mais l'enregistrement, le stockage et le protocole complet restent hors de portée raisonnable. On garde donc signal-cli comme **service annexe** et on lui parle en HTTP. Deux API sont possibles :

| | signal-cli `daemon --http` (recommandé) | `bbernhard/signal-cli-rest-api` |
|---|---|---|
| API | JSON-RPC `POST /api/v1/rpc`, SSE `GET /api/v1/events`, `GET /api/v1/check` | REST `/v2/send`, `/v1/reactions/{n}`, WebSocket `/v1/receive/{n}` (mode json-rpc) |
| Reprise entrante | **`Last-Event-ID`** : le daemon garde les 1000 derniers événements, donc rien n'est perdu au redémarrage de swarm-os | `JSON_RPC_RECEIVE_MODE=manual` met les messages en file tant qu'aucun abonné n'est connecté |
| Multi-comptes | oui : sans `-a`, chaque requête porte `account` | oui (numéro dans l'URL) |
| Liaison | RPC `startLink` (→ `sgnl://linkdevice?...`) puis `finishLink {deviceLinkUri, deviceName}` | `GET /v1/qrcodelink?device_name=` (PNG prêt à afficher) |
| Image Docker | pas d'image officielle trouvée (seulement des images communautaires, ou un Dockerfile maison `eclipse-temurin:21-jre` + tarball) | image maintenue, modes `normal`/`native`/`json-rpc`/`json-rpc-native`. Le mode natif n'existe pas en armv7 |
| Compatibilité Hermes | identique : le portage du code est direct | API différente |

**Choix** : l'API native, pour la parité avec Hermes, la reprise par `Last-Event-ID`, une seule forme de requête et la liaison en JSON-RPC.
- Côté Node, il suffit de `fetch` (undici). Le SSE se lit à la main avec un parseur de lignes `data:`/`id:`, ou via le paquet `eventsource` qui gère `Last-Event-ID`.
- **Aucune dépendance native**, donc rien ne change dans le Dockerfile de swarm-os.
- Il faut un adaptateur fin pour garder la porte ouverte à l'API REST bbernhard plus tard (`SignalTransport` : `send`/`react`/`events`/`getAttachment`/`link`).

**Sortant ou entrant ? Que du sortant.** swarm-os ouvre la connexion SSE vers le daemon. Il n'y a ni URL publique ni webhook, donc ça marche derrière un NAT, comme le Gateway Discord et le Socket Mode Slack.

**Service annexe dans le compose** (à ajouter dans `examples/docker-compose.*.yml`) :
```yaml
  signal-cli:
    build: ./signal-cli          # temurin:21-jre + signal-cli-<ver>.tar.gz (ou binaire -Linux-native en amd64)
    command: ["--config", "/var/lib/signal-cli", "daemon", "--http", "0.0.0.0:8080", "--receive-mode", "on-start"]
    volumes: ["signal-data:/var/lib/signal-cli"]   # clés d'identité : à sauvegarder, c'est le "téléphone"
    # PAS de "ports:" : accessible uniquement par swarm-os via http://signal-cli:8080
```
- **JVM** : environ 200 à 300 Mo de RAM au repos pour le daemon. Le binaire GraalVM natif consomme moins, mais la fiabilité de signal-cli en natif est jugée « expérimentale » par bbernhard.
- **Ne pas embarquer** la JVM dans l'image swarm-os : elle est multi-arch et minimale aujourd'hui.

## 4. Implémentation dans swarm-os

**Forme** : un plugin `examples/plugins/signal-bridge/`, capacités `connectors`, `mcp-tools`, `messaging`, `events`, `db-kv`, `http-routes`. Il enregistre le type `signal` via `api.connectors.register` (`plugins/api.ts` l.770). Le schéma est déclaré dans `plugin.json → connectors[]`.

**Schéma de config du connecteur** (validé par `parseConnectors`, `routes/roles.ts` l.462) :

| champ | type | rôle |
|---|---|---|
| `httpUrl` | string | URL du daemon (par défaut `http://signal-cli:8080`) |
| `account` | string | numéro E.164 du bot (ou ACI si le compte n'a pas de numéro) |
| `chat` | string | cible : `+33…`, UUID, ou `group:<base64>` |
| `allowedUsers` | string | numéros ou UUID séparés par des virgules. **Fail-closed** : vide = tout est ignoré, sauf si `chat` est un DM, auquel cas seul ce correspondant est autorisé |
| `requireMention` | boolean | en groupe uniquement |
| `ignoreAttachments` | boolean | refuser les pièces jointes entrantes |
| `label` | string | nom de la connexion (utile quand le rôle a plusieurs connexions, voir §5) |

Aucun champ `format: password` : le daemon n'a pas de secret. Le numéro est une **donnée personnelle** : il faut le masquer dans les logs (`+33•••••67`), comme le `redact_phone` de Hermes. Si on veut un jour mettre le daemon derrière un proxy authentifié, on ajoutera un champ `authToken` de type password.

**`subscribeOrch` / `unsubscribeOrch` / `stopAll`** : un pool `SignalStreamPool` **par clé `httpUrl|account`**, calqué sur `discord/pool.ts` :
- une connexion SSE par compte, démarrée paresseusement et arrêtée quand le dernier abonnement part ;
- des promesses `starting` pour dédupliquer les démarrages concurrents ;
- `orchId → Set<binding>`, chaque binding portant `{connectorKey, chat, allowlist, sub}` ;
- routage d'une enveloppe : on calcule `chat_id`, on prend les bindings dont `chat` correspond, on applique l'allowlist, puis `sub.pushToLeadInbox(text, {from: 'signal:<nom|n°>', sourceKind: 'signal', sourceMessageId: '<auteur>:<timestamp>'})` ;
- **à persister dans `db-kv`** : le dernier `id` SSE vu, rejoué en `Last-Event-ID` à la reconnexion ;
- **à garder en mémoire** : une LRU des timestamps envoyés pour filtrer les échos `syncMessage`. Ces échos existent surtout avec un appareil **lié**, puisque le téléphone principal reçoit et rediffuse tout.

**Chemin sortant (outils MCP)** : leur nom est qualifié automatiquement en `signal-bridge.<nom>` (`mcp-registry.ts` l.80).
- `send` : `{text, connection?, quote_message_id?}`. Le Markdown est converti en `textStyle` (portage de `signal_format.py`, environ 150 lignes) et le texte découpé à environ 8000 unités UTF-16. Le résultat renvoie `message_id = "<account>:<timestamp>"`.
- `react` : `{message_id, emoji}`, avec un **refus** de ✅ ♾ ❌ 👍 👎, pour qu'un agent ne puisse pas s'auto-approuver. C'est la même règle que `discord.add_reaction` dans `mcp/tools.ts`.
- `send_file` : `{path, caption?}`. Le fichier est lu **dans le conteneur swarm-os**, puis envoyé en `attachments: ["data:<mime>;filename=<n>;base64,…"]`, parce que le daemon ne voit pas le système de fichiers de swarm-os, contrairement à Hermes où tout est sur le même hôte. Limite de 100 Mo, et le token-bucket de `signal_rate_limit.py` est à porter pour les lots.
- En option : un indicateur « en train d'écrire » (`sendTyping`) et la réaction 👀 puis ✅ à la Hermes.

**Notifications système** : aujourd'hui, `Spawner.notifierFor` (spawner l.492) ne construit un notifier par rôle **que** pour le webhook Discord. Le plugin peut s'abonner via `api.events.on('session.status_changed' | 'orchestrator.destroyed' | 'session.budget_exceeded' …)` et poster dans les chats liés à l'orch. C'est faisable, mais cela duplique le formatage de `notify/discord.ts`. Une meilleure solution, côté cœur et commune à toutes les plateformes, serait un seam optionnel `ChannelConnectorProvider.notify?(orchId, NotificationInput)` appelé par un notifier composite.

**Approbations** : le cœur est déjà prêt.
- `notifyApprovalRequested` (`approvals/discord-notify.ts`) appelle `provider.sendToOrchChannel(orchId, text)` pour tout connecteur non-Discord, puis persiste l'id renvoyé dans `discord_message_id` (le nom de colonne est trompeur, mais elle accepte n'importe quelle chaîne).
- **Réponse** : une citation Signal (`quote.id` = timestamp de la carte, `quote.author` = notre compte) devient `sub.tryConsumeApprovalReply({referenceMessageId: quote.id, content, author})`. Si l'appel est consommé, on renvoie la `confirmation` en citation et on **ne pousse pas** le message dans l'inbox.
- **Réaction** : sur une enveloppe `dataMessage.reaction` (`emoji`, `targetAuthor*`, `targetSentTimestamp`, `isRemove`), on ignore `isRemove` et les cibles qui ne sont pas notre compte, puis on appelle `sub.tryConsumeApprovalReaction({messageId: targetSentTimestamp, emoji, reactor})`.
- **Particularité Signal** : ✅, ♾️ et ❌ ne sont **pas** dans la barre rapide par défaut (❤️ 👍 👎 😂 😮 😢), et toucher la réaction d'un autre n'ajoute pas la sienne. **Ce n'est donc pas la peine de pré-poser des réactions.** Le provider doit plutôt **normaliser** 👍 en ✅ et 👎 en ❌ avant d'appeler le resolver, sans toucher au cœur, et le texte de la carte doit l'expliquer. Le « ne plus demander » reste accessible par ♾️ ou par une réponse texte.
- Le texte de la carte contient du Markdown Discord (`**`). Il faut le passer dans le convertisseur Markdown → Signal.
- Clé de corrélation : il faut stocker **seulement le timestamp** comme `messageId` (la recherche se fait par orch). Le risque de collision est négligeable : deux envois du même compte à la même milliseconde.

**Threads** : il n'y en a pas. La citation tient lieu de fil : on fournit `quote_message_id` sur `send`. Le champ `threadId` de `pushToLeadInbox` reste vide.

**Pièces jointes entrantes** : uniquement pour un expéditeur autorisé. On fait `getAttachment` (base64), on écrit le fichier dans un répertoire visible par l'agent, puis on ajoute à la fin du contenu de l'inbox `Pièces jointes :\n<chemin> (<mime>, <taille>)`, comme le bot Discord le fait avec les URL (`discord/bot.ts` l.706). **Question ouverte** : sous transport `ssh`, le chemin doit être traduit pour l'hôte. Il faut réutiliser la logique transport-aware d'`agentAssets.basePath`, ou l'exposer à l'API plugin. On peut aussi lancer le daemon avec `--ignore-attachments` si on n'en veut pas.

**Liaison et enregistrement dans l'UI** : c'est le principal gain d'ergonomie par rapport à Hermes, qui passe par la CLI.
- Une route plugin `POST /plugin-api/signal-bridge/link {httpUrl, deviceName}` appelle `startLink` et renvoie `deviceLinkUri`. Le QR est rendu côté web (paquet `qrcode`, ou un panneau `uiPanels` du plugin pour ne pas toucher `packages/web`).
- La route appelle ensuite `finishLink`, qui reste bloquant jusqu'au scan, avec un timeout court parce que l'URI expire vite. Elle affiche enfin le `number`/`aci` obtenu, à copier dans `account`.
- L'**enregistrement** d'un numéro dédié (`register` → captcha → `verify CODE`) reste en CLI dans la doc : le captcha passe par signalcaptchas.org, et l'existence des RPC `register`/`verify` en mode multi-comptes est **à vérifier**.

**Sécurité** :
- **Allowlist fail-closed** : on la vérifie avant tout push, toute réaction et tout téléchargement de pièce jointe. Les groupes sont refusés sauf s'ils sont explicitement configurés comme `chat`.
- **Pas de webhook, donc pas de signature à vérifier.** En revanche, le **daemon n'a aucune authentification** : quiconque atteint le port lit tous les messages et envoie au nom du numéro. Il ne faut jamais publier le port (`ports:`), seulement le réseau interne du compose, ou `127.0.0.1` sur l'hôte. Il faut l'écrire en gros dans la doc, et l'UI doit avertir si `httpUrl` n'est pas une adresse privée ou un nom de service.
- **Appareil lié sur un téléphone personnel** : le flux SSE contient **toutes** les conversations privées de l'opérateur (DM reçus et `syncMessage` de ses propres envois). L'allowlist et le filtrage par `chat` doivent couper avant tout log. Il faut **recommander un numéro dédié.**
- Le volume `signal-data` contient les clés d'identité : à sauvegarder et protéger comme un secret.

## 5. Plusieurs connexions du même type par rôle

Spécificités Signal :
- Plusieurs connexions peuvent partager **un compte** (même daemon, même SSE) avec des `chat` différents : un DM et un ou deux groupes. Le pool `httpUrl|account` les mutualise et le routage se fait par `chat_id`.
- Plusieurs **comptes** sur un même daemon passent par le mode multi-comptes (`account` dans chaque requête, `?account=` sur `/events`). On ouvre un SSE par compte.
- Deux connexions identiques (même compte, même chat) sur un même orch doivent être dédoublonnées : on ne pousse qu'une fois.

Blocages **génériques du cœur**, à traiter une seule fois pour toutes les plateformes :
1. **Pas d'identifiant de connexion.** `GenericConnector` vaut `{type, config}`, et `parseConnectors` retrouve la config précédente par `find(p.type === c.type)` (`routes/roles.ts` l.500). Avec deux connecteurs du même type, la préservation des mots de passe prend le **premier**. Pour Signal, l'impact est faible puisqu'il n'y a pas de password, mais c'est bloquant pour Slack et Telegram. Il faut un champ `id` stable, ou au moins faire correspondre les connecteurs par index.
2. `sendToOrchChannel(orchId, text)` ne dit pas **quelle** connexion utiliser. Le provider Signal postera la carte d'approbation dans la première connexion, ou dans celles marquées `approvals: true`. Un paramètre `connectorId?` optionnel serait préférable.
3. `team.read_inbox` n'expose `source` que pour `sourceKind === 'discord'` (`mcp/tools.ts` l.484). Pour Signal, le lead **perd** le `message_id` et la connexion d'origine. Il faut généraliser `source` en `{kind, message_id, connection?, chat?}`. À défaut, on préfixe le contenu (`[signal:<label> msg=<id>] …`), ce qui marche mais reste fragile.
4. Les outils sortants ont besoin d'un argument `connection` (le `label`). Il est obligatoire si l'orch a plusieurs liaisons Signal, avec une erreur explicite `AMBIGUOUS_CONNECTION`.

## 6. Plan d'implémentation

1. **Cœur (générique, à mutualiser avec les autres plateformes)**, environ 1 jour :
   - `id` de connecteur avec correspondance par id dans `parseConnectors` ;
   - `source` générique dans `read_inbox` ;
   - `connectorId?` sur `sendToOrchChannel`.
   - Tests : `roles.routes` (deux connecteurs du même type, préservation des mots de passe par id), `read_inbox` (source non-Discord), `connector-send-seam`.
2. **Transport `signal-cli` HTTP**, environ 1,5 jour : client RPC (timeouts, erreurs, rate-limit `-5`), lecteur SSE (backoff, health check, `Last-Event-ID` persisté), parseur d'enveloppes.
   - Tests avec un faux daemon HTTP local (SSE simulé) : reconnexion, reprise par id, enveloppes DM, groupe, édition, sync, réaction, citation, enveloppe vide.
3. **Pool et provider**, environ 1 jour : `subscribeOrch`, `unsubscribeOrch`, `stopAll`, mutualisation par compte, routage par chat, allowlist fail-closed, filtre d'échos.
   - Tests calqués sur `discord/pool.test.ts` : démarrages concurrents, arrêt au dernier désabonnement, refus des non-autorisés, groupe non configuré ignoré.
4. **Outils MCP** `send` / `react` / `send_file`, plus le portage de `signal_format.py`, environ 1 jour.
   - Tests : conversion Markdown → `textStyle`, découpage UTF-16 avec emoji, refus des emoji d'approbation, data URI.
5. **Approbations**, environ 0,5 jour : `sendToOrchChannel`, consommation des citations et des réactions, normalisation 👍/👎.
   - Tests : réaction sur la carte (approuvé), `isRemove` ignoré, réaction d'un non-autorisé ignorée, citation « oui ne plus demander », double décision.
6. **Pièces jointes entrantes et notifications système** (via `events`), environ 1 jour.
7. **Liaison par QR** (route plugin et panneau UI), environ 1 jour. **Doc et compose** (`docs/plugins.md`, exemple `signal-cli` dans les compose, avertissement sur le port non authentifié), environ 0,5 jour.
8. **Test manuel de bout en bout** avec un vrai numéro de test : liaison, DM, groupe, approbation par réaction.

## 7. Risques et questions ouvertes

- **Maintenance de signal-cli** : le serveur Signal casse régulièrement les anciennes versions (de l'ordre de quelques mois). Le sidecar doit être mis à jour activement, ce qui est un coût d'exploitation permanent.
- **Daemon sans authentification** : c'est le risque principal (§4). Faut-il fournir un petit proxy avec un jeton ?
- **Compte** : un appareil lié expose la vie privée de l'opérateur et peut être dé-lié en cas d'inactivité prolongée. Un numéro dédié demande une carte SIM ou un numéro virtuel, plus un captcha, et Signal peut le marquer comme spam en cas d'envois massifs (*proof required*).
- **Image** : il n'y a pas d'image officielle signal-cli (non confirmé). Faut-il fournir notre Dockerfile (temurin 21 + tarball) ou documenter l'image bbernhard, ce qui imposerait un second transport REST ?
- **Version de Java** : 17 d'après la doc Hermes, probablement 21 pour signal-cli ≥ 0.13. **À vérifier.**
- **Chemins des pièces jointes** sous transport `ssh` (agents sur l'hôte) : quel répertoire partagé, et quelle traduction de chemin ?
- **Rate-limit des pièces jointes** côté Signal : il faut porter le token-bucket, sinon des lots d'images seront perdus.
- **Notifications système** : faut-il passer par un seam cœur `provider.notify?` (préférable, commun à toutes les plateformes) ou par un abonnement aux événements dans chaque plugin ?
- **Plugin ou intégré** : si la règle produit devient « toutes les plateformes Hermes visibles d'office dans Connectors », il faudra un mécanisme de **plugins first-party activés par défaut** plutôt que d'intégrer Signal au cœur. Sa dépendance à un service externe plaide pour le garder hors du cœur.

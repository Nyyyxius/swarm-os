# Connecteur IRC — analyse de faisabilité (swarm-os ↔ Hermes Agent)

> Analyse en lecture seule, 2026-12-10. Sources : Hermes `plugins/platforms/irc/{adapter.py,plugin.yaml}` (lus via l'API GitHub), `irc-framework@4.14.0` (sources npm inspectées), code swarm-os cité par chemin.

## 1. Résumé

- **Faisable, effort S/M : 3 à 4 jours** (provider + outils MCP + approbations par commande + tests). Aucune dépendance native, aucun service annexe.
- Le transport est une **connexion TCP/TLS sortante** et persistante : il fonctionne derrière un NAT ou dans Docker, sans URL publique ni webhook.
- **Recommandation : plugin de première partie** (`examples/plugins/irc-bridge/`, sur le modèle de `slack-bridge`) plutôt qu'un connecteur intégré. Le seam `sendToOrchChannel` suffit pour les approbations, sans modifier l'hôte.
- Le point dur est **l'identité** : un pseudo IRC n'est pas authentifié. Il faut une allowlist fermée par défaut, basée sur le compte services (`account-tag`), surtout pour les approbations.
- Pour les connexions multiples par rôle, il faut deux petites corrections côté hôte (§5), communes à toutes les plateformes.

## 2. Fonctionnement dans Hermes

Fichiers lus : `plugins/platforms/irc/adapter.py` (619 lignes), `plugins/platforms/irc/plugin.yaml`.

- **Transport** : asyncio de la bibliothèque standard, sans dépendance. `asyncio.open_connection` avec `ssl.create_default_context()` quand `use_tls` vaut vrai (port 6697 par défaut, sinon 6667). Le code écrit lui-même le parseur de lignes, la réponse PING/PONG et l'enregistrement `PASS`/`NICK`/`USER`, puis attend 001 (`RPL_WELCOME`) pendant 30 s au maximum.
- **Identifiants** : `IRC_SERVER`, `IRC_CHANNEL` (le format `#a,#b` est passé tel quel à `JOIN`), `IRC_NICKNAME`, et en option `IRC_PORT`, `IRC_USE_TLS`, `IRC_SERVER_PASSWORD` (commande PASS), `IRC_NICKSERV_PASSWORD`, `IRC_ALLOWED_USERS`, `IRC_ALLOW_ALL_USERS` et `IRC_HOME_CHANNEL` (canal des notifications et du cron).
- **Pas de SASL.** Hermes envoie `PRIVMSG NickServ :IDENTIFY <mdp>` après 001, attend 2 s fixes, puis fait le `JOIN`. C'est fragile : si NickServ n'a pas fini, le JOIN échoue sur un canal réservé aux comptes enregistrés (+r).
- **Collision de pseudo (433)** : le code essaie `nick_`, puis `nick_1`, `nick_2`, etc. Il suit aussi ses propres `NICK`. Un verrou par profil (`_acquire_platform_lock("irc", server:nick)`) empêche deux profils Hermes d'utiliser la même identité.
- **Entrant** :
  - les CTCP sont ignorés, sauf `/me`, qui est converti en `* nick …` ;
  - **dans un canal, le bot ne répond que s'il est interpellé** (`nick:`, `nick,` ou `nick `), et le préfixe est retiré ;
  - en message privé, tout est traité ;
  - chaque message reçoit un `message_id` en UUID, car IRC ne fournit aucun id ;
  - la lecture est sérielle (`serial_receive_loop = True`).
- **Sortant** :
  - le Markdown est retiré par regex ;
  - le texte est découpé par paragraphe, puis en morceaux de 450 octets UTF‑8 au plus, en coupant de préférence sur une espace ;
  - le budget de taille est calculé exactement : `510 − len("PRIVMSG <cible> :") − 2` ;
  - un `sleep(0.3)` sépare deux lignes : c'est le seul anti-flood ;
  - pour le cron, `_standalone_send` ouvre une connexion éphémère sous le pseudo `<nick>-cron`, avec JOIN, PRIVMSG puis QUIT.
- **Reconnexion** : rien dans l'adaptateur. À la perte de connexion, il appelle `_set_fatal_error(..., retryable=True)` et `_notify_fatal_error()`, et la reprise est laissée à la classe de base ou au gateway (*non vérifié : `gateway/platforms/base.py` n'a pas été lu*).
- **Liste blanche** :
  - les pseudos sont comparés sans tenir compte de la casse (simple `lower()`, sans casemapping RFC 1459) ;
  - au niveau de l'adaptateur, `allowed_users: []` **autorise tout le monde** (ouvert par défaut). Le filtrage fermé passe par `allowed_users_env`/`allow_all_env` du gateway (*non vérifié*) ;
  - l'assistant de configuration prévient lui-même que *« IRC nicks are not authenticated »*.
- **Threads, réactions, médias, vocal, saisie en cours** : rien. `send_typing` est vide (no-op). Les images Markdown sont remplacées par leur URL.
- **Défauts relevés** (à ne pas reproduire) :
  - l'envoi en direct découpe sur `\n` mais **ne retire pas `\r`** et ne valide pas `chat_id`. Le risque d'injection de commande est théorique mais réel ; seul l'envoi autonome (`_standalone_send`) assainit ;
  - l'envoi ne gère pas d'ack ;
  - le `message_id` renvoyé est un horodatage en millisecondes.

## 3. Équivalent Node.js

- **Bibliothèque : `irc-framework` 4.14.0** (kiwiirc, MIT, JavaScript pur, CommonJS, sans types : un `declare module` local suffit). Ses dépendances sont toutes en JS (`iconv-lite`, `socks`, `eventemitter3`, `lodash`…). Le paquet n'a pas bougé depuis 2024-09, ce qui reste acceptable pour un protocole figé. La bibliothèque `irc` (martynsmith) est abandonnée et à exclure.
- **Ce que fournit irc-framework** (vérifié dans les sources) :
  - **TLS** : `tls: true`, `rejectUnauthorized`, certificat client (`client_certificate`) ;
  - **SASL** : PLAIN (`account: { account, password }`) et EXTERNAL (`sasl_mechanism: 'EXTERNAL'` avec certificat client). L'échec émet l'événement `sasl failed` ;
  - **IRCv3** : `message-tags`, `server-time`, `account-tag`, `echo-message` (option), `batch`. Le champ `account` est exposé sur les événements `privmsg` (`command.getTag('account')`) ;
  - **keepalive** : `ping_interval` (30 s) et `ping_timeout` (120 s) ;
  - **reconnexion** : `auto_reconnect: true` par défaut, mais **`auto_reconnect_max_retries: 3`** et `auto_reconnect_max_wait: 300 s`. Pour un service 24/7, il faut ajouter un superviseur applicatif (backoff infini plafonné, sur les événements `close`/`reconnecting`) ;
  - **découpage** : `say()` coupe sur CR/LF, puis par octets (`message_max_length`, 350 par défaut) et par graphème. La protection contre l'injection dans le contenu est donc intégrée ;
  - **proxy** SOCKS en option.
- **Manque : aucun contrôle de flood.** Pas de file d'attente ni de throttle dans `client.js`/`connection.js`. Il faut écrire une file d'émission par connexion, par exemple un seau à jetons : rafale de 4 lignes, puis 1 ligne toutes les ~700 ms. Elle doit aussi plafonner le nombre de lignes par réponse : au-delà de N lignes, tronquer avec « … (suite tronquée) ». Sans cela, une réponse longue du lead provoque un *Excess Flood* et une déconnexion (K-line).
- **NAT/Docker** : la connexion est uniquement sortante, sur le port 6697 (ou 6667). Le seul prérequis est que l'hôte Docker autorise ce flux sortant.

## 4. Implémentation dans swarm-os

**Forme.** Plugin `irc-bridge` (`plugin.json` + `index.js`). Il appelle `api.connectors.register('irc', provider)` et `api.mcp.registerTool(...)`, sur le modèle de `examples/plugins/slack-bridge/index.js`. Rien n'est à toucher dans `DiscordBotPool` ni dans le registre.

**Schéma de configuration** (`PluginConfigSchema` accepte string, number, boolean, enum et `format: 'password'` ; cf. `plugins/config-schema.ts`) :

| champ | type | note |
|---|---|---|
| `server` | string | requis |
| `port` | number | 6697 par défaut |
| `tls` | boolean | `true` par défaut |
| `tlsVerify` | boolean | `true` par défaut (`rejectUnauthorized`) |
| `nick` | string | requis |
| `username`, `realname` | string | optionnels |
| `channel` | string | requis, un seul canal par connecteur (`#…`). Valider `^[#&][^\s,\x07]{1,49}$` |
| `channelKey` | string, **password** | clé `+k` |
| `serverPassword` | string, **password** | commande PASS (ZNC, bouncer) |
| `saslAccount` | string | |
| `saslPassword` | string, **password** | SASL PLAIN, à préférer |
| `nickservPassword` | string, **password** | repli sans SASL : IDENTIFY, puis JOIN **après** la notice NickServ ou un délai |
| `allowedUsers` | string | liste séparée par des virgules ; `account:foo` ou `nick` |
| `requireAccount` | boolean | `true` par défaut : un pseudo sans compte services est refusé |
| `addressing` | enum `mention`\|`all` | `mention` par défaut, comme Hermes |
| `lineDelayMs` | number | 700 par défaut |
| `maxLinesPerReply` | number | 15 par défaut |

Le masquage des champs password à la lecture et la préservation du sentinel à l'écriture sont déjà génériques (`http/routes/roles.ts`, `maskConnector`).

**Cycle de vie du provider.**
- `subscribeOrch(cfg, sub)` :
  1. valide la configuration et refuse si `allowedUsers` est vide et que `addressing` ne force pas un mode ouvert explicite (**fermé par défaut**, contrairement à l'adaptateur Hermes) ;
  2. obtient ou crée le client du **pool** ;
  3. lance `JOIN` du canal (avec la clé) ;
  4. enregistre la liaison `orchId → {client, channel, cfg, sub}`.
- `unsubscribeOrch(orchId)` : retire les liaisons, fait `PART` du canal s'il n'est plus utilisé, et `QUIT` le client quand son compteur de références tombe à 0.
- `stopAll()` : `QUIT` de tous les clients, vide les files d'émission et arrête les timers du superviseur.

**Mutualisation.**
- Le pool est indexé par identité : `server:port:tls:nick:saslAccount`. Deux rôles qui partagent la même identité sur le même réseau partagent **une** connexion, et donc un seul pseudo. Un client peut joindre plusieurs canaux.
- Deux identités différentes donnent deux connexions. Attention aux limites de connexions par IP (souvent 3 à 5 sur Libera).

**Routage entrant (`privmsg`).**
1. Ignorer ses propres messages (`echo-message`), les CTCP (sauf ACTION) et les `NOTICE`. Ne jamais répondre à une NOTICE, pour éviter les boucles entre bots.
2. Retrouver la liaison par `(client, target.toLowerCase())`, en minuscules selon le `CASEMAPPING` de `ISUPPORT`.
3. Filtrer selon l'interpellation et l'allowlist (compte sinon pseudo, selon `requireAccount`).
4. Appeler `sub.pushToLeadInbox(text, { from: 'irc:<nick>', sourceKind: 'irc', sourceMessageId: <msgid tag ou uuid> })`.
5. Les messages privés : les router vers la liaison dont l'allowlist contient l'expéditeur. Si plusieurs liaisons correspondent, c'est ambigu : ignorer et prévenir l'expéditeur. Ou n'activer les messages privés que via une option `acceptDm`.

**Chemin sortant (MCP, réservés au lead).**
- `irc_send({ text, connector? })` : retire le Markdown, passe dans la file anti-flood, découpe à `510 − len(":nick!user@host PRIVMSG #chan :")`. Il faut réserver environ 100 octets pour le préfixe que le serveur relaie aux autres clients ; irc-framework le fait déjà avec 350 par défaut, et 400 serait raisonnable. Retourne `{ ok, lines, truncated }`.
- `irc_status()` (optionnel) : état connecté/registered, pseudo courant, canaux joints. Utile au lead pour diagnostiquer.
- Il n'y a pas d'outil de réaction ni de fil (thread).

**Notifications système.** Le plugin s'abonne à `api.events.on('session.waiting' | 'orchestrator.ended' | 'session.exit_anomaly', …)` et poste une ligne courte dans le canal des orchs liés, par exemple `[swarm] lead en attente d'une entrée`. Il faut une option `notify` (boolean) et un dédoublonnage temporel : risque de rafale au redémarrage, cf. `muteUntil` dans `notify/index.ts`. Le `Notifier` intégré reste Discord-webhook, et rien n'est à changer côté hôte.

**Approbations : commande texte, sans changement côté hôte.** IRC n'a ni réponses référencées (le tag client `+draft/reply` est rarement supporté), ni réactions, ni boutons.
1. **Annonce.** `sendToOrchChannel(orchId, text)` poste le texte d'approbation, sans Markdown et tronqué à 3 ou 4 lignes. Il ajoute :
   `→ répondre : !ok K7Q2 | !toujours K7Q2 | !non K7Q2`
   Il retourne `{ messageId: 'irc:K7Q2' }`. `approvals/discord-notify.ts` persiste cet id via `setDiscordMessageId`, puisque la colonne est opaque.
2. **Commande entrante.** Le plugin reconnaît `^!(ok|oui|toujours|non|no)\s+([A-Z0-9]{4,6})$`. Il vérifie l'émetteur avec l'allowlist **par compte**, obligatoire ici. Il appelle `sub.tryConsumeApprovalReply({ referenceMessageId: 'irc:K7Q2', content: 'ok' | 'toujours' | 'non', author: 'irc:<account>' })`. `decision.ts` connaît déjà `toujours`/`always` pour « ne plus demander ».
3. **Traitement.** Si `consumed`, le plugin poste `confirmation` et ne pousse **pas** le message dans l'inbox. Sinon, il le pousse normalement.
4. **Code.** Le code est aléatoire, de 4 à 6 caractères base32, sans caractères ambigus, et généré par le plugin. Une table `code → orchId` reste en mémoire. Si le code est perdu au redémarrage, c'est sans gravité : l'approbation reste résoluble via l'UI.
- **Point d'attention.** `sendToOrchChannel` ne reçoit que `orchId`. Avec plusieurs connecteurs IRC sur le rôle, le plugin choisit la première liaison qui est « connectée et registered ».

**Pièces jointes et médias.** Non supportés. Une URL dans le texte est laissée telle quelle. Pas de DCC.

**Sécurité.**
- Allowlist fermée par défaut, sur le **compte** (`account-tag`, ou `extended-join` + WHOX en repli) plutôt que sur le pseudo.
- Ne jamais logger les secrets SASL ou NickServ ; `debugOut` d'irc-framework est désactivé.
- Valider `channel` et toute cible contre `\r\n\0` et les espaces.
- `tlsVerify` à `true` par défaut ; le passer à `false` doit afficher un avertissement dans l'UI.
- Plafonner la taille entrante : une ligne IRC fait moins de 512 octets, mais il faut limiter les rafales, par exemple à 20 messages par 10 s et par expéditeur.
- Pas de webhook, donc rien à vérifier côté signature.

## 5. Plusieurs connexions du même type par rôle

- **Côté plugin.** Indexer les liaisons par `(orchId, connectorKey)`, où `connectorKey = hash(server, nick, channel)`, et non par `orchId` seul (contrairement à la `Map` `bindings` de `slack-bridge`). `unsubscribeOrch(orchId)` doit retirer *toutes* les liaisons de l'orch. Le pool par identité permet à deux connecteurs IRC du même rôle, mêmes réseau et pseudo mais canaux différents, de partager une connexion.
- **Outil sortant.** `irc_send` prend un paramètre `connector` optionnel (le nom du canal ou un libellé). Il est requis s'il y a plus d'une liaison et, en cas d'ambiguïté, l'erreur liste les canaux. Le `from` entrant doit inclure le canal (`irc:<nick>@#chan`) pour que le lead sache où répondre.
- **Même canal lié à deux orchs** (deux rôles, même identité). Avec `addressing: mention`, les deux orchs recevraient le même message. Il faut soit refuser la seconde liaison (log `irc.channel_already_bound`), soit exiger des pseudos distincts. Je recommande de refuser.
- **Correctifs hôte**, communs à Slack et aux autres plateformes :
  - `Spawner.retroWireConnectorType` (`spawner/index.ts` ~l.456) fait `role.connectors.find(...)` et ne raccorde donc que le **premier** connecteur du type. Il faut un `filter` suivi d'une boucle ;
  - `sendToOrchChannel(orchId, text)` n'a pas d'argument de connecteur. C'est acceptable (premier connecteur disponible), mais une signature `sendToOrchChannel(orchId, text, connectorIndex?)` serait plus propre ;
  - l'UI `RoleDialog.tsx` doit permettre d'ajouter N entrées du même type (à vérifier dans l'analyse transverse) ;
  - plusieurs identités vers le même serveur depuis une seule IP peuvent buter sur les limites de connexions du réseau ; à documenter.

## 6. Plan d'implémentation

1. **Squelette du plugin** (0,5 j) : `examples/plugins/irc-bridge/{plugin.json,index.js,package.json}`, schéma du §4, `api.connectors.register('irc', …)`, dépendance `irc-framework@^4.14`.
2. **Pool et cycle de vie** (1 j) :
   - `IrcClientPool` indexé par identité, avec compte de références ;
   - connexion avec TLS, SASL PLAIN, repli NickServ (JOIN sur la notice « You are now identified » ou après 5 s), collision 433 → `nick_` ;
   - superviseur de reconnexion : backoff exponentiel plafonné à 5 min, infini, re-JOIN des canaux liés ;
   - `subscribeOrch`, `unsubscribeOrch`, `stopAll`.
3. **Entrant** (0,5 j) : filtre d'interpellation, allowlist compte/pseudo fermée par défaut, casemapping, anti-boucle (NOTICE, bots, soi-même), `pushToLeadInbox`.
4. **Sortant** (0,5 j) : file anti-flood (seau à jetons), plafond de lignes, retrait du Markdown, outils `irc_send` et `irc_status`.
5. **Approbations et notifications** (0,5 j) : `sendToOrchChannel` avec code court, parseur `!ok/!non/!toujours <code>`, `tryConsumeApprovalReply`, abonnement `api.events`.
6. **Correctif hôte multi-connexions** (0,25 j) : `retroWireConnectorType` (`find` → `filter`), plus son test.
7. **Documentation** (0,25 j) : `docs/plugins.md`, section IRC (SASL recommandé, `requireAccount`, limites de connexion).

**Tests** (vitest) :
- *Unitaires* : découpage UTF‑8 aux limites d'octets (émoji, accents) ; retrait du Markdown ; regex de commande d'approbation ; validation du canal (CR/LF, espace, virgule) ; casemapping `rfc1459` (`[]\\` ↔ `{}|`).
- *Seau à jetons* : la rafale, puis le débit, avec timers factices.
- *Allowlist* : vide → refus ; pseudo sans compte avec `requireAccount` → refus ; compte autorisé → accepté.
- *Provider avec un faux serveur IRC* (`net.createServer` local, lignes scriptées : 001, PING, PRIVMSG, 433, fermeture) :
  - entrant → `pushToLeadInbox` ;
  - reconnexion après fermeture, puis re-JOIN ;
  - `unsubscribeOrch` → PART, puis QUIT au dernier ;
  - deux orchs, même identité → une seule connexion TCP.
- *Approbation de bout en bout* : `sendToOrchChannel` → id `irc:XXXX` → `!ok XXXX` → résolveur appelé avec `referenceMessageId: 'irc:XXXX'`, `consumed` → confirmation postée et rien dans l'inbox.
- *Hôte* : `retroWireConnectorType` raccorde les 2 connecteurs du même type.

## 7. Risques et questions ouvertes

- **Usurpation de pseudo.** Sur les réseaux sans `account-tag` (IRC ancien, certains ircd privés), l'allowlist par pseudo est faible. Faut-il interdire les approbations IRC dans ce cas (`requireAccount` forcé pour `!ok`) ? Je recommande que oui.
- **Confidentialité.** Le texte d'approbation (commande shell, chemins) part dans un canal souvent public et parfois journalisé publiquement. Faut-il proposer une option « approbations en message privé vers l'opérateur » ?
- **Flood et K-line.** Les politiques varient selon le réseau ; les valeurs par défaut sont prudentes, mais le lead peut produire de longs textes. Faut-il tronquer, ou paginer à la demande (`!suite`) ?
- **irc-framework.** Pas de types TS, maintenance faible (dernière version en 2024) et `auto_reconnect_max_retries` à 3 par défaut, d'où le superviseur maison. L'alternative est un client minimal maison (~300 lignes comme Hermes), mais SASL et IRCv3 seraient à réécrire. Garder irc-framework.
- **Non vérifié** : la reprise après `_set_fatal_error` et le filtrage `IRC_ALLOWED_USERS` au niveau du gateway Hermes (`gateway/platforms/base.py` non lu) ; le support réel de SASL EXTERNAL et des certificats clients en Docker (montage des fichiers) ; la capacité de `RoleDialog.tsx` à gérer N connecteurs du même type.
- **Bouncers (ZNC, soju).** Avec `serverPassword` au format `user/network:pass`, ça devrait fonctionner, mais la relecture de l'historique (`playback`) pourrait réinjecter d'anciens messages dans l'inbox. Il faut filtrer sur `server-time` antérieur à la connexion.

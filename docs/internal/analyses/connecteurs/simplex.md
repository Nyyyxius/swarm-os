# Connecteur SimpleX Chat — analyse de faisabilité

> Analyse en lecture seule, 2026-12-10. Référence Hermes : `plugins/platforms/simplex/` (adapter.py v1.1.0).
> Sources SimpleX lues : `apps/simplex-chat/Server.hs`, `src/Simplex/Chat/Options.hs`, `bots/README.md`,
> `bots/api/{COMMANDS,EVENTS,TYPES}.md`, `packages/simplex-chat-nodejs/README.md`, dernière release v7.1.5.

## 1. Résumé

- **Faisable**, sans URL publique : swarm-os se connecte en WebSocket à un démon `simplex-chat -p <port>` local. Il n'y a ni webhook ni NAT à traverser.
- **Effort : M, environ 5 à 7 jours.** Le client WS, le pool, l'entrant et le sortant prennent 3 jours ; l'appairage et la liste blanche 1,5 jour ; l'image ou le conteneur annexe 1 jour ; les approbations et les tests 1,5 jour.
- **Recommandation : plugin** (`examples/plugins/simplex-bridge`, puis plugin officiel), pas un connecteur intégré. La plateforme est de niche, elle exige un démon annexe sous AGPL-3.0, et le modèle de sécurité est particulier (WS sans authentification).
- Client Node : écrire un petit client JSON sur `ws`, déjà dépendance de `packages/server`. **Ne pas** utiliser le paquet npm `simplex-chat` : il est sous AGPL-3.0 et charge un module natif téléchargé au premier lancement.
- Point dur : il n'existe **aucun identifiant utilisateur stable et global**. La liste blanche repose sur un `contactId` local au démon, obtenu par un **appairage** (invitation à usage unique ou code).

## 2. Fonctionnement dans Hermes

**Fichiers lus** : `plugins/platforms/simplex/adapter.py` (959 lignes) et `plugin.yaml`. Il n'y a pas de `gateway_env.py`.

- **Transport** : un WebSocket persistant vers le démon (`SIMPLEX_WS_URL`, par défaut `ws://127.0.0.1:5225`), via la bibliothèque Python `websockets`. Les commandes partent sous la forme `{"corrId","cmd":"<commande texte>"}`, les réponses reviennent sous la forme `{"corrId","resp":{type,…}}` et les événements sans `corrId`. Une table `corrId → Future` attend les réponses. Le préfixe `hermes-` sert à filtrer les échos.
- **Reconnexion** : backoff de 2 à 60 s avec jitter et ping WS toutes les 20 s. Le moniteur de santé journalise seulement, sans jamais reconnecter, car le démon peut rester silencieux longtemps.
- **Authentification et identifiants** : aucun. Le démon détient l'identité (profil plus base SQLite). Hermes ne crée ni le profil ni l'adresse : l'opérateur les prépare à la main dans la CLI (`/ad`, `/auto_accept`).
- **Entrant** : les événements `newChatItems` (ou `newChatItem`) sont traités. Hermes ignore `directSnd/groupSnd` (ses propres messages) et ne garde que `rcvMsgContent`. Les types texte, file, image, voice, link et video passent. Les messages texte rapprochés sont regroupés pendant 0,8 s (`HERMES_SIMPLEX_TEXT_BATCH_DELAY`).
- **Sortant** : `/_send @<contactId> json [...]` ou `/_send #<groupId> json [...]`, adressé par identifiant numérique. Hermes évite volontairement la syntaxe `@nom`, qui échoue en silence quand le nom est inconnu. Le texte part sans attendre la réponse. Les messages sont découpés à 8000 caractères, et il n'y a pas d'indicateur de saisie.
- **Threads** : aucun. SimpleX n'a que des citations (`quotedItemId`) ; Hermes ignore `reply_to`.
- **Médias et vocal** :
  - Réception : `rcvFileDescrReady` déclenche `/freceive <fileId>`, mais seulement pour un expéditeur autorisé (fail-closed). Hermes attend ensuite `rcvFileComplete` pendant 45 s au plus ; passé ce délai, la légende part sans le fichier. Les chemins sont relatifs au `--files-folder` du démon, d'où l'option `files_folder` côté adaptateur, qui suppose un **système de fichiers partagé**.
  - Envoi : image avec miniature JPEG en base64 (Pillow ou ImageMagick), voice (`msgContent.type="voice"`) ou fichier.
- **Liste blanche** :
  - `SIMPLEX_ALLOWED_USERS` contient des **`contactId` numériques**. Les noms affichés sont rejetés avec un avertissement, car n'importe qui peut choisir son nom. `SIMPLEX_ALLOW_ALL_USERS` sert au développement.
  - Groupes : `SIMPLEX_GROUP_ALLOWED` (identifiants ou `*`). Sans cette variable, les groupes sont ignorés par défaut. Dans un groupe, l'expéditeur est identifié par son `memberId`.
- **Particularités** :
  - Auto-accept des demandes de contact (`SIMPLEX_AUTO_ACCEPT`, vrai par défaut). *Non confirmé* : Hermes écoute l'événement `contactRequest`, alors que l'API actuelle émet `receivedContactRequest`, et seulement quand l'auto-accept de l'adresse est désactivé. Le gestionnaire Hermes est donc probablement inopérant avec un démon récent, et l'acceptation repose sur le réglage de l'adresse elle-même.
  - Hermes ne rejoint pas les groupes automatiquement.
  - L'envoi « standalone » pour le cron ouvre un WS éphémère. Voir l'avertissement sur la file partagée au §3.
- **Démon** : Hermes cite `docker run simplexchat/simplex-chat-cli`. **Cette image n'existe pas** sur Docker Hub (vérifié le 2026-12-10 : seuls `smp-server` et `xftp-server` sont publiés). La release v7.1.5 publie les binaires `simplex-chat-ubuntu-{22_04,24_04}-{x86_64,aarch64}`.

## 3. Équivalent Node.js

- **Connexion sortante uniquement** : swarm-os est client WS du démon, qui gère lui-même les relais SMP et XFTP. Cela fonctionne derrière NAT, sans URL publique ni signature de webhook.
- **Bibliothèque** : un client maison d'environ 250 lignes sur `ws`. Il gère la table des `corrId`, les reconnexions et le dispatch par `resp.type`, en ignorant les types inconnus comme l'exige la doc bots.
  - Les types sont décrits dans `bots/api/TYPES.md`. Le paquet `@simplex-chat/types` est lui aussi sous AGPL-3.0, donc on retape à la main le sous-ensemble utile.
  - Paquet `simplex-chat` (npm v7.2.0, AGPL-3.0) écarté : il embarque `libsimplex` dans le processus Node, télécharge un module natif au premier usage (au build pour Docker), et sa licence est incompatible avec une intégration dans un projet MIT.
- **Constats tirés du code du démon** (`Server.hs`, `Options.hs`) :
  1. **Aucune authentification ni chiffrement** sur le WS. `-p` n'accepte qu'un numéro de port (`serverPortP = takeWhile isDigit`), et `runLocalTCPServer` écoute sur localhost (« CLI binds only to localhost » selon `bots/README.md`). Le port n'est donc **pas joignable** depuis un autre conteneur sans astuce réseau.
  2. **Les événements ne sont pas diffusés à tous les clients** : chaque client lit la même file partagée `outputQ cc`. Avec deux clients WS connectés, chaque événement n'est livré qu'à **un seul** d'entre eux. Il faut donc **une seule connexion WS par démon** : le pool par `wsUrl` est obligatoire, pas une simple optimisation, et un WS « standalone » éphémère peut voler des messages entrants.
  3. Un démon correspond à une base, donc à un utilisateur actif. Le multi-utilisateur (`/_user`) existe, mais le routage des événements entre utilisateurs n'est *pas confirmé*. Règle retenue : un démon par identité SimpleX.
- **Service annexe** : il faut construire une image `swarm-os-simplex` (debian-slim plus le binaire de release vérifié par `_sha256sums`, multi-arch amd64/arm64). Lancement :
  `simplex-chat -d /simplex/db/bot -p 5225 --files-folder /simplex/files --create-bot-display-name "<nom>" --create-bot-allow-files`
  (`peerType=bot` depuis la 6.4.3).
  - Réseau recommandé : `network_mode: "service:swarm-<projet>"`. Le démon partage alors l'espace réseau de swarm-os, son `127.0.0.1:5225` devient le localhost de swarm-os, et il n'y a aucune exposition.
  - Alternative : un relais `socat` sur un réseau Docker `internal: true`. Il n'apporte toujours aucune authentification, à documenter comme risque.
  - Volumes : base SQLite persistante, sans quoi les `contactId` et toute la liste blanche sont perdus. Dossier `files` partagé en lecture et écriture avec swarm-os pour les pièces jointes.
  - Démarrage du démon dans le conteneur swarm-os lui-même : déconseillé. L'image grossit et un binaire AGPL se retrouve dans l'image MIT publiée.

## 4. Implémentation dans swarm-os

**Schéma de connecteur `simplex`** (`connectors[].config`) :

| Champ | Type | Rôle |
|---|---|---|
| `wsUrl` | string, défaut `ws://127.0.0.1:5225` | Démon cible et clé du pool |
| `chat` | string | Conversation liée : `@<contactId>` ou `#<groupId>` (peut être vide avant appairage) |
| `allowedContacts` | string (CSV de contactId) | Liste blanche des contacts directs, en complément de l'appairage |
| `allowedMembers` | string (CSV de memberId) | Liste blanche dans le groupe ; vide signifie personne, sauf `*` explicite |
| `pairingCode` | string, `format: password` | Secret d'appairage (voir Sécurité) |
| `filesFolder` | string | Chemin, vu depuis swarm-os, du `--files-folder` du démon |
| `autoAccept` | boolean, défaut true | Réglage de l'adresse (`/_address_settings`) |

Aucun champ ne contient de jeton. Seul `pairingCode` est masqué.

- **`subscribeOrch(config, sub)`** : `pool.acquire(wsUrl)`, puis enregistrement de la route `chatRef → {orchId, sub, allowlist}`. À la première acquisition, le pool exécute :
  1. `/user` pour obtenir le `userId` ;
  2. `/_show_address <userId>`, puis `/_address <userId>` si l'adresse manque ;
  3. `/_address_settings` (`autoAccept`, `businessAddress:false`) ;
  4. `/_set accept member contacts <userId> off` et `/_set accept group invitations <userId> off`.

  Le lien d'adresse est stocké dans `api.storage.kv` et exposé par une route `registerRouter` : `GET /plugin-api/simplex-bridge/address`, plus éventuellement un QR dans la documentation.
- **`unsubscribeOrch(orchId)`** : retire toutes les routes de cet orch, puis `pool.release(wsUrl)`, qui ferme le WS au dernier abonné. **`stopAll()`** ferme tous les WS.
- **Entrant** : `newChatItems`, filtré comme dans Hermes (`rcvMsgContent`, pas de `*Snd`). Le message est routé par `chatRef`, puis passe la liste blanche, puis `sub.pushToLeadInbox(text, …)` avec :
  - `from: "simplex:<displayName>#<contactId|memberId>"` (le nom affiché n'est jamais utilisé pour l'autorisation) ;
  - `sourceKind: 'simplex'` ;
  - `sourceMessageId: "simplex:<chatRef>:<itemId>"`.

  Les messages rapprochés sont regroupés pendant 0,8 s, comme dans Hermes.
- **Sortant** (outils MCP enregistrés par le plugin, réservés au lead) :
  - `simplex.send_message {text, quote_item_id?}` : `/_send <chatRef> json [{msgContent:{type:"text",text}, quotedItemId?}]` ;
  - `simplex.send_file {path, caption?}` : le chemin doit se trouver sous `filesFolder` ;
  - `simplex.react {item_id, emoji}` : `/_reaction`, en excluant ✅ ♾️ ❌ comme `discord.add_reaction` ;
  - `simplex.get_address`.

  La cible se résout par `ctx.orchestratorId`, puis la liaison, puis le `chatRef`. Le lead ne choisit jamais un contact arbitraire.
- **Notifications système** : le notifier intégré (`modules/notify`) ne connaît que le webhook Discord. Le plugin s'abonne donc à `api.events.on('session.waiting' | 'orchestrator.ended' | 'session.exit_anomaly')` et poste un texte court dans le `chatRef` de l'orch. Il faut éviter tout doublon avec le webhook Discord quand les deux connecteurs sont présents.
- **Approbations** : implémenter `sendToOrchChannel(orchId, text)`. La commande `/_send` est **attendue** : sa réponse `newChatItems` donne le `chatItem.meta.itemId`, renvoyé sous la forme `messageId = "simplex:<wsUrlHash>:<chatRef>:<itemId>"`. Ce préfixe est indispensable : les `itemId` sont de petits entiers par base et entreraient en collision avec les snowflakes Discord dans `ApprovalStore` (colonne `discord_message_id`).
  - Réponse : un message entrant qui **cite** la carte d'approbation donne `referenceMessageId`, passé à `sub.tryConsumeApprovalReply`.
  - Réaction : l'événement `chatItemReaction` (`added=true`) déclenche `sub.tryConsumeApprovalReaction`.
  - Les chemins JSON exacts de la citation (`chatItem.quotedItem.itemId` ?) et de la réaction (`reaction.chatItem…`) restent *à confirmer* sur un démon réel.
  - Il n'y a pas de boutons, mais on peut déclarer des commandes de bot (`/set bot commands`), par exemple `/approve <id>` et `/deny <id>`.
- **Threads** : sans objet. `threadId` reste indéfini, et la citation tient lieu de fil.
- **Pièces jointes** : `rcvFileDescrReady`, puis `/freceive` **uniquement** si l'expéditeur est autorisé, puis attente de `rcvFileComplete` (45 s). Le chemin est ensuite joint à `filesFolder` et inséré dans le texte de l'inbox (`[pièce jointe] /simplex/files/x.pdf`). Il faut fixer une limite de taille (`autoAcceptFileSize` du démon à 0).
- **Sécurité (fail-closed)** :
  - Liste blanche **vide = personne**. Pour un groupe, `#<groupId>` dans `chat` ne suffit pas : il faut aussi `allowedMembers` (ou `*` explicite).
  - **Appairage** (puisque `contactId` n'est connu qu'après la connexion), deux voies :
    - (a) un outil d'administration génère une **invitation à usage unique** (`/_connect <userId>`, APIAddContact). Le `contactId` issu de `contactConnected` sur ce lien est ajouté à la liste blanche dans `storage.kv`, avec une trace dans le journal ;
    - (b) un contact non autorisé qui envoie `/pair <pairingCode>` est ajouté. La comparaison se fait à temps constant, avec un nombre d'essais limité par contact. Tous ses autres messages sont ignorés, sans réponse, pour ne pas servir d'oracle.
  - Ne jamais autoriser sur `displayName`. Journaliser les `contactId` tronqués (comme `_redact_id` dans Hermes).
  - Pas de signature à vérifier (aucun webhook). Le risque principal est le **port WS sans authentification** : localhost uniquement, ou réseau Docker interne, jamais publié.

## 5. Plusieurs connexions du même type par rôle

- **Clé de pool = `wsUrl`** : un démon correspond à une identité et à **un seul** WS (contrainte de la file partagée, §3). Deux connecteurs `simplex` d'un même rôle peuvent :
  - viser le **même démon** avec deux `chat` différents, par exemple un DM opérateur et un groupe d'équipe. Le dispatch se fait par `chatRef` ;
  - viser **deux démons** (deux bots distincts, ports 5225 et 5226).
- Le sortant devient ambigu : `simplex.send_message` doit accepter `connection` (index ou libellé) ou `chat`, limité aux liaisons de l'orch. Il faut ajouter un champ `label` au schéma.
- **Bogue générique à corriger dans swarm-os** :
  - `ConnectorRegistry.subscribeConnector` est appelé une fois par connecteur, mais `unsubscribeOrch(orchId)` est global. Le provider doit donc indexer ses routes par `(orchId, index)` et tout retirer en bloc ;
  - `parseConnectors` (`http/routes/roles.ts`, ~l.500) retrouve le précédent par `p.type === c.type`. Avec deux connecteurs du même type, le sentinel de mot de passe (`pairingCode`) serait fusionné avec le secret du **premier**. Il faut apparier par index ou par un `id` stable de connecteur ;
  - `notifyApprovalRequested` s'arrête au premier provider qui renvoie un `messageId`. Avec deux liaisons SimpleX, l'approbation ne part que sur la première, ce qui est acceptable mais doit être documenté.
- Deux orchestrateurs, ou deux rôles, liés au même `chatRef` sur le même démon : conflit de routage entrant. Soit on refuse à l'abonnement (journal plus `warn`), soit on duplique vers les deux inbox. Le comportement du pool Discord pour un canal partagé est à aligner.

## 6. Plan d'implémentation

1. **Image annexe** `docker/simplex/Dockerfile` (binaire de release vérifié par sha256, amd64/arm64), exemple `examples/docker-compose.simplex.yml` avec `network_mode: service:` et volumes `db` et `files`, script de premier lancement (`--create-bot-display-name`). Environ 1 j.
2. **Client WS** `simplex-client.js` : `corrId`, attente avec timeout, file de commandes, reconnexion avec backoff, réception et dispatch d'événements tolérant les types inconnus. Tests contre un faux serveur `ws` : corrélation, reconnexion, événements inconnus ignorés, timeout. Environ 1 j.
3. **Pool** par `wsUrl` (acquisition et libération comptées, une seule connexion) et routage `chatRef → subs`. Tests : deux connecteurs sur le même démon, puis deux démons ; `unsubscribeOrch` en bloc ; `stopAll`. Environ 1 j.
4. **Entrant et sortant** : filtres (`*Snd`, `rcvMsgContent`), regroupement des messages, `pushToLeadInbox`, outils MCP. Tests sur des fixtures JSON `newChatItems` (direct, groupe, message propre, édition). Environ 1 j.
5. **Liste blanche et appairage** : `storage.kv`, invitation à usage unique, `/pair`, groupes plus `allowedMembers`. Tests : refus par défaut, nom usurpé, code faux ou juste, limitation des essais, groupe non listé, membre non listé. Environ 1,5 j.
6. **Pièces jointes et approbations** : `/freceive` conditionnel, `sendToOrchChannel`, résolveurs de réponse et de réaction, `messageId` préfixé. Tests : citation de la carte suivie d'une décision, réaction ✅, expéditeur non autorisé ignoré. Environ 1,5 j.
7. **Correctifs côté hôte** (§5 : appariement des mots de passe par index, approbations multi-liaisons), plus `docs/plugins.md` et un guide d'appairage. Environ 0,5 j.
8. Test manuel de bout en bout avec l'appli mobile SimpleX et un démon réel. C'est là qu'on confirme les chemins JSON marqués *à confirmer*.

## 7. Risques et questions ouvertes

- **Licence** : le démon et tous les SDK officiels sont sous AGPL-3.0. Le démon doit rester un processus séparé, avec une image distincte et un client `ws` maison. Faut-il publier l'image `swarm-os-simplex` (binaire AGPL non modifié, plus lien vers les sources) ou seulement un Dockerfile ? Validation juridique à faire.
- **WS sans authentification** : quiconque atteint le port contrôle totalement l'identité du bot. L'isolement réseau est la seule barrière.
- **Événements « volés »** si un autre client (CLI de debug, envoi éphémère) se connecte au même port : à documenter et à détecter si possible (messages manquants, journal « client connected » du démon).
- **Identité fragile** : supprimer puis réajouter un contact, ou perdre la base, change le `contactId` et impose un nouvel appairage. La sauvegarde du volume `db` est critique. La migration de version de base au fil des mises à jour du binaire est *non testée*.
- **Démarrage** : premier lancement interactif ? `--create-bot-display-name` devrait suffire en mode non interactif, *à confirmer*. Où afficher le lien d'adresse et le QR dans l'UI swarm-os ? Aucune surface « statut de connecteur » n'existe aujourd'hui.
- **Latence et fiabilité** des relais SMP publics : faut-il auto-héberger `smp-server` et `xftp-server` pour un usage sensible ?
- **Champs JSON** non vérifiés pour la citation, la réaction et `rcvFileComplete` selon les versions. Hermes gère déjà plusieurs formes (`newChatItem` ou `newChatItems`, `resp` ou niveau racine).
- Le nom de colonne `discord_message_id` d'`ApprovalStore` devient trompeur dès qu'un deuxième canal l'utilise. Un renommage ou une colonne `channel_message_ref` serait à prévoir avec Slack.

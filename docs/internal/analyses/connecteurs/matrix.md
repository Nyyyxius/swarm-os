# Connecteur Matrix — analyse de faisabilité

> Analyse en lecture seule (2026-12-10). Référence : Hermes Agent `plugins/platforms/matrix/`.
> Aucune modification de code ; les points non confirmés sont marqués **[à vérifier]**.

## 1. Résumé

- **Faisable**, et bien adapté à swarm-os : Matrix n'exige **aucune URL publique** (le bot fait du long polling `GET /sync` sortant), donc fonctionne derrière NAT/Docker comme le Gateway Discord.
- **Effort** : **M (4–5 j)** pour une v1 sans chiffrement (entrant/sortant, threads, approbations par réaction, allowlist, tests) ; **+3–4 j (total L, ~8 j)** pour l'E2EE persistant. Hors refonte « plusieurs connexions du même type », mutualisée avec les autres plateformes (~2 j, §5).
- **Recommandation : plugin first-party** (`matrix-bridge`, sur le modèle de `examples/plugins/slack-bridge` / `discord-agent`), v1 **sans E2EE** avec un client HTTP minimal (fetch) ou `@vector-im/matrix-bot-sdk`. L'E2EE est le seul vrai bloquant : la dépendance native `@matrix-org/matrix-sdk-crypto-nodejs` se télécharge en *postinstall*, or l'installeur de plugins lance `npm install --ignore-scripts`.
- Les seams existants (`sendToOrchChannel`, `tryConsumeApprovalReply/Reaction`) suffisent pour les approbations ; les emojis ✅/♾️/❌ de swarm-os sont les mêmes que ceux de Hermes.

## 2. Fonctionnement dans Hermes

Fichiers lus (branche par défaut, via `gh api`) : `plugin.yaml`, `gateway_env.py`, `adapter.py` (3 142 l.), `adapter_sync.py`, `adapter_crypto.py`, `adapter_catch_up.py`, `voice_mention.py` (en-tête). Non lus : `adapter_html.py`, `media_download.py` en détail, `gateway/platforms/base.py`.

**Transport / bibliothèque.** Python `mautrix` (client `mautrix.client.Client` + `HTTPAPI` sur une session aiohttp, proxy HTTP/SOCKS optionnel). Boucle `_sync_loop` : `client.sync(since=next_batch, timeout=30000)` (long polling 30 s, garde-fou externe de 45 s contre les blocages TCP). Erreurs : seules `M_UNKNOWN_TOKEN`, `M_MISSING_TOKEN`, `M_FORBIDDEN` ou un HTTP 401/403 structuré arrêtent la boucle (`adapter_sync.py`) ; tout le reste (5xx, timeouts) est réessayé toutes les 5 s. Les messages sont traités en série (`serial_receive_loop = True`).

**Authentification.** `MATRIX_HOMESERVER` + `MATRIX_ACCESS_TOKEN` (préféré, validé par `whoami` qui résout `user_id` et `device_id`) **ou** `MATRIX_USER_ID` + `MATRIX_PASSWORD` (`client.login(..., device_name="Hermes Agent", device_id=MATRIX_DEVICE_ID)`). Point clé : un token est lié à **un** device ; si `MATRIX_DEVICE_ID` contredit `whoami`, `whoami` l'emporte (une erreur est journalisée), car un token ne peut publier de clés que pour son propre device.

**Entrant.** Handlers `ROOM_MESSAGE`, `REACTION`, `INVITE`. Filtres de `_on_room_message`, dans l'ordre : expéditeur = soi-même (comparaison insensible à la casse ; *fail-closed* si le `user_id` n'est pas résolu, pour éviter l'écho) → identités de bridge/appservice (localpart commençant par `_`) → `MATRIX_IGNORE_USER_PATTERNS` → `MATRIX_ALLOWED_ROOMS` (les DM sont exemptés) → dédup des `event_id` (1 000 derniers) → **délai de grâce au démarrage** (événements de plus de 5 s avant le connect ignorés, avec détection de dérive d'horloge) → éditions `m.replace` ignorées → `m.notice` ignoré (anti-boucle entre bots). Commandes préfixées par `!` (les clients Matrix réservent `/`). Mention requise par défaut dans les salons (`MATRIX_REQUIRE_MENTION`), sauf dans les DM. Un salon avec 2 membres ou moins est classé DM. Rattrapage optionnel après redémarrage : `next_batch` est persisté dans `sync_token.json` (`adapter_catch_up.py`).

**Sortant.** `m.room.message` `m.text` avec `formatted_body` HTML (markdown converti puis assaini), `m.mentions` explicite, découpage en morceaux de 15 000 octets UTF-8 au plus (plafond d'un événement côté serveur : environ 64 KiB ; Hermes vise 45 000 octets de contenu). Timeout d'envoi de 45 s. Indicateur de saisie, accusés de lecture, présence, rédaction.

**Threads.** `m.relates_to: {rel_type: "m.thread", event_id: <racine>, is_falling_back: true, m.in_reply_to: {event_id}}` (`_apply_relation_metadata`). La racine du thread fait office de `thread_id`. Réglages `MATRIX_AUTO_THREAD` (vrai par défaut) et `MATRIX_SESSION_SCOPE` (auto, room ou thread). `create_handoff_thread` poste un message d'amorce dont l'`event_id` devient le `thread_id` : un thread Matrix n'a pas de nom.

**Approbations.** Par réactions : le bot poste la carte, puis y ajoute lui-même ✅ (une fois), 🌀 (session), ♾️ (toujours) et ❌ (refus). `_on_reaction` lit `m.relates_to.{event_id,key}` ; les contrôles portent sur le salon, l'expiration (`MATRIX_APPROVAL_TIMEOUT_SECONDS`, 300 s par défaut), l'auteur de la réaction (`MATRIX_APPROVAL_REQUIRE_SENDER`, vrai par défaut : seul le demandeur peut approuver) et le choix effectivement proposé. Une fois la décision prise, les réactions du bot sont supprimées après 5 s. Une réponse tapée (`!approve`…) est aussi indiquée dans la légende.

**Médias / vocal.** Image, audio, vidéo et fichier dans les deux sens. Upload vers `mxc://` ; en salon chiffré, pièces jointes chiffrées (`decrypt_attachment`). Téléchargement plafonné (`MATRIX_MAX_MEDIA_BYTES`, 100 MiB). Notes vocales MSC3245 avec forme d'onde calculée par ffmpeg. Gestion fine du cas Element X où la mention arrive dans un événement séparé du vocal (`voice_mention.py`).

**E2EE.** `MATRIX_E2EE_MODE` = off, optional ou required. `OlmMachine` mautrix sur `PgCryptoStore` adossé à **SQLite** (`<profil>/platforms/matrix/store/crypto.db`), avec une clé de pickle `user:device`. Le store est réinitialisé si le device change. Au démarrage : vérification que les clés du device publiées sur le serveur correspondent aux clés locales (republication sinon), `share_keys`, puis vérification de la signature croisée via `MATRIX_RECOVERY_KEY`, ou amorçage d'une nouvelle clé écrite une seule fois en 0600 (`MATRIX_RECOVERY_KEY_OUTPUT_FILE`). Confiance minimale `UNVERIFIED` pour le partage des clés. En cas d'échec d'envoi : nouveau `share_keys`, puis un seul retry. Sans déchiffreur, avertissement explicite « salon chiffré sourd » (`_warn_encrypted_drops`). Les dépendances (`python-olm` via cmake/C++, asyncpg, aiosqlite) sont installées à la demande.

**Liste blanche.** `MATRIX_ALLOWED_USERS` (MXID) ; `MATRIX_ALLOW_ALL_USERS` est réservé au dev. **Les invitations ne sont acceptées que d'un utilisateur autorisé** ; sinon n'importe quel utilisateur fédéré pourrait attirer le bot dans un salon. Les invitations mortes sont déclinées.

## 3. Équivalent Node.js

Versions npm relevées le 2026-12-10 :

| Option | Version | Sync | E2EE | Remarques |
|---|---|---|---|---|
| **HTTP brut (fetch)** | — | à écrire (`/sync?since&timeout=30000`) | non | 0 dépendance ; l'API client-serveur est un REST simple (`whoami`, `sync`, `send`, `join`, `redact`, `media`). Environ 400 lignes. |
| `matrix-bot-sdk` (turt2live) | 0.8.0 | intégré (long polling) | oui, Rust natif | Maintenance ralentie ; dépend de `request` (déprécié). |
| **`@vector-im/matrix-bot-sdk`** (fork Element) | 0.12.0, publié 11/2026 | intégré | `RustSdkCryptoStorageProvider(dir, Sqlite)` → **persistant sur disque** | undici ; **Node ≥ 24** ; `@matrix-org/matrix-sdk-crypto-nodejs` ^0.7 (binaire NAPI **téléchargé en postinstall** via `node-downloader-helper`). Utilisé par hookshot **[à vérifier]**. |
| `matrix-js-sdk` | 45.2.0 | intégré | Rust **WASM** (`matrix-sdk-crypto-wasm`) | Pur JS/WASM, sans binaire natif. Mais la persistance du store crypto passe par **IndexedDB**, absent de Node : soit store en mémoire (clés perdues à chaque redémarrage), soit shim (`fake-indexeddb` non persistant, `indexeddbshim` + sqlite3 natif). SDK pensé pour un client complet (lourd, ESM, nombreuses ruptures de version majeure). |
| Pantalaimon (daemon Python) | — | — | proxy E2EE | Service annexe à déployer : le bot parle en clair au proxy. En maintenance minimale **[à vérifier]**. À éviter. |

**Transport.** Connexion **sortante** uniquement (HTTPS vers le homeserver), sans webhook ni URL publique. Un homeserver auto-hébergé dans le même `docker compose` s'adresse par `http://synapse:8008`. L'alternative « appservice » (le homeserver pousse vers une URL) est **à exclure** : elle exige une URL entrante joignable par le homeserver et l'enregistrement d'un fichier `registration.yaml` côté serveur.

**Dépendances natives.** L'image Docker est en `node:24-bookworm-slim` (glibc, amd64 et arm64), ce qui convient aux binaires `crypto-nodejs` (linux-x64-gnu et linux-arm64-gnu publiés **[à vérifier pour arm64]**). Mais :
- l'installeur de plugins (`modules/plugins/installer.ts` l.414) lance `npm install --omit=dev --ignore-scripts` : **le binaire crypto n'est jamais téléchargé**. Reste à vérifier si `@vector-im/matrix-bot-sdk` charge `crypto-nodejs` dès l'import (le plugin planterait alors même sans E2EE) ou seulement à l'activation du chiffrement **[à vérifier]** ;
- en intégré, il faudrait ajouter le paquet à `allowBuilds` (`pnpm-workspace.yaml`) et accepter un téléchargement réseau pendant le build Docker.

**Conclusion.** v1 avec un client fetch maison (ou `@vector-im/matrix-bot-sdk` sans crypto si l'import paresseux se confirme). E2EE en v2 via `@vector-im/matrix-bot-sdk` + `RustSdkCryptoStorageProvider` SQLite, après avoir levé le blocage du postinstall.

## 4. Implémentation dans swarm-os

**Schéma de config du connecteur** (`connectors[].config`, `type: "matrix"`) :

| Champ | Type | Rôle |
|---|---|---|
| `homeserverUrl` | string, requis | URL https du homeserver (option : nom de serveur résolu via `/.well-known/matrix/client`) |
| `accessToken` | string, `format: password` | Recommandé. Token d'un **compte bot dédié** |
| `userId` | string | `@bot:example.org`, requis seulement pour le login par mot de passe |
| `password` | string, `format: password` | Alternative ; implique un `deviceId` persisté (sinon un nouveau device à chaque login) |
| `deviceId` | string | Device stable (indispensable avec l'E2EE) |
| `roomId` | string, requis | `!abc:server` ; un alias `#room:server` serait résolu par `GET /directory/room` |
| `allowedUsers` | string (CSV de MXID) | **Fail-closed** : liste vide = aucun message entrant transmis |
| `requireMention` | boolean (faux par défaut) | Le salon est dédié à l'orchestrateur, d'où ce défaut différent de Hermes |
| `e2ee` | enum off/optional/required | v2 |
| `recoveryKey` | string, `format: password` | v2 (signature croisée) |

Validation dans `routes/roles.ts` via le schéma déclaré par le plugin (`validateConfig`) : regex sur `roomId`/`userId`, `homeserverUrl` en http(s), et exigence de `accessToken` **ou** (`userId` + `password`). Le masquage `format: password` est déjà générique (`redactConfigForRead`).

**Token ou login.** Recommander le token d'un compte bot dédié, obtenu une fois par `POST /_matrix/client/v3/login` (curl), jamais le token d'une session Element personnelle : celle-ci partage le device et casserait l'E2EE des deux côtés. Le login par mot de passe est accepté mais crée un device à chaque connexion si `deviceId` n'est pas fourni (prolifération de devices, clés perdues). Sur un serveur MAS/OIDC (matrix.org, Synapse avec MAS), le login par mot de passe passe par la couche de compatibilité, et les tokens peuvent expirer ou exiger un refresh **[à vérifier]**.

**Cycle de vie du provider** (`ChannelConnectorProvider`) :
- `subscribeOrch(config, sub)` : `pool.acquire(key)` avec `key = homeserver + userId + deviceId`, résolus par `whoami`. On démarre un seul client (et une seule boucle `/sync`) par compte, puis on enregistre `roomId → [{orchId, connectorId, sub}]`. Le bot rejoint `roomId` s'il n'en est pas membre.
- `unsubscribeOrch(orchId)` : retire les liaisons de l'orch ; à zéro référence, arrête la boucle (AbortController sur le fetch long polling) et ferme le store crypto.
- `stopAll()` : arrête tous les clients du pool.
- Boucle de sync : `next_batch` persisté par compte (`api.storage.kv`, clé `sync:<key>`) ; délai de grâce au premier sync (ignorer `origin_server_ts < connectedAt - 5s`) pour ne jamais réinjecter l'historique ; backoff 5 s puis exponentiel ; **arrêt définitif uniquement sur `M_UNKNOWN_TOKEN` / `M_FORBIDDEN` / 401** (reprendre la classification d'`adapter_sync.py`, qui évite les faux positifs sur le texte des pages HTML d'erreur) ; respect de `M_LIMIT_EXCEEDED` / `retry_after_ms`.
- Filtre de sync (`filter` JSON) limité aux salons liés et aux types `m.room.message`, `m.reaction`, `m.room.member` : allège fortement les réponses sur un compte présent dans beaucoup de salons.

**Entrant → inbox.** Pour chaque `m.room.message` d'un salon lié, appliquer dans l'ordre : expéditeur ≠ bot (insensible à la casse, fail-closed), pas de localpart `_…` (bridges), `allowedUsers`, dédup de l'`event_id`, éditions `m.replace` ignorées, `m.notice` ignoré. Puis `sub.pushToLeadInbox(body, { from: 'matrix:@alice:srv', sourceKind: 'matrix', sourceMessageId: event_id, threadId: <racine m.thread>, threadName: <1re ligne de la racine, tronquée> })`. Le texte est extrait de `body` après suppression du *reply fallback* (`> <@x> …`). Avant l'inbox, appeler `sub.tryConsumeApprovalReply({ referenceMessageId: m.in_reply_to.event_id, content, author })` : si `consumed`, poster la confirmation et ne pas transmettre au lead.

**Chemin sortant (outils MCP).** Les outils de plugin sont qualifiés `<pluginName>.<name>` (`mcp-registry.ts` l.80). Pour un plugin `matrix-bridge`, cela donne :
- `matrix-bridge.send_message({ text, thread_id?, reply_to?, connection? })` : réservé au lead ; markdown converti en `formatted_body` HTML assaini (sanitize-html) ; découpage à environ 15 000 octets ; `txnId` unique par envoi (`PUT /rooms/{id}/send/m.room.message/{txnId}`, idempotent en cas de retry) ;
- `matrix-bridge.add_reaction({ event_id, key })` : refuse ✅/♾️/❌ (réservés aux approbations, comme `discord.add_reaction`) ;
- `matrix-bridge.create_thread({ text })` : message racine dont l'`event_id` devient le `thread_id` ;
- `matrix-bridge.upload_file({ path, thread_id? })` : v1.1.

Messages sortants en `m.text` (pas en `m.notice`), afin que les humains reçoivent les notifications push.

**Notifications système** (`session.waiting`, `orchestrator.ended`, `session.exit_anomaly`). Aujourd'hui, seul `DiscordWebhookNotifier` (construit depuis `webhookUrl`) les produit, par orch. Un plugin ne peut pas s'y brancher : `api.events` expose `session.status_changed` et `session.exited`, pas la logique d'inactivité de `session.waiting`. Il faut un seam générique, par exemple `ChannelConnectorProvider.notify?(orchId, NotificationInput)`, que l'orchestrateur appellerait en plus du notifier Discord. Ce changement est commun à toutes les plateformes (à décider avec le rapport Slack).

**Approbations.**
- Carte : `discord-notify.ts` appelle déjà `provider.sendToOrchChannel(orchId, text)` pour tout connecteur non intégré. Le plugin poste la carte, renvoie l'`event_id`, puis **ajoute lui-même** les réactions ✅, ♾️ et ❌ (`m.annotation`). Le stockage passe par `store.setDiscordMessageId`, dont le nom est spécifique à Discord mais qui accepte la chaîne `$event:srv` sans problème (renommer la colonne en `channel_message_id` à terme).
- Réaction : sur `m.reaction` (`m.relates_to.rel_type = m.annotation`), si l'expéditeur figure dans `allowedUsers`, appeler `sub.tryConsumeApprovalReaction({ messageId: relates_to.event_id, emoji: key, reactor: sender })`. `reaction.ts` supprime déjà le sélecteur VS16 (U+FE0F) (Element envoie `♾️` avec ce sélecteur). Les réactions du bot lui-même sont ignorées.
- Réponse : via `m.in_reply_to` (voir ci-dessus).
- À corriger côté cœur : la provenance d'audit est codée en dur `discord:${reactor}` (`reaction.ts` l.118, `reply.ts` l.92) ; ajouter un préfixe fourni par le connecteur.
- Sémantique : swarm-os a 3 choix (✅ once, ♾️ always, ❌ deny) ; le 🌀 « session » de Hermes n'a pas d'équivalent, ce qui ne pose pas de problème.

**Threads.** `threadId` = `event_id` racine (`rel_type: m.thread`). Sortant : relation `m.thread` + `is_falling_back: true` + `m.in_reply_to` (copier `_apply_relation_metadata` de Hermes). Pas de nom de thread natif. Le lead adresse le thread via `thread_id` comme pour Discord.

**Pièces jointes.** v1 entrante : `m.image`/`m.file` transmis en texte avec le nom, la taille et l'URI `mxc://`. Le téléchargement passe par le **média authentifié** (`GET /_matrix/client/v1/media/download/{server}/{id}` avec Bearer ; l'ancien `/media/v3` n'est plus servi sans authentification sur Synapse récent **[à vérifier]**), plafonné en taille. v1.1 : écriture dans le cwd de l'orch. En E2EE, la pièce jointe est chiffrée (AES-CTR, `EncryptedFile`) et se déchiffre avec le SDK.

**Sécurité.**
- `allowedUsers` en **fail-closed**, appliqué aux messages **et** aux réactions **et** aux invitations : accepter une invitation uniquement d'un MXID autorisé, ou ne jamais en accepter et se limiter aux `roomId` configurés (recommandé).
- Pas de webhook, donc pas de signature à vérifier ; l'authenticité repose sur TLS et le token.
- Ne jamais journaliser le token ni l'URL de sync (`access_token` en query si un SDK le place là).
- Salon public : refuser par défaut (`join_rules = public` → avertissement), puisqu'un salon fédéré peut contenir des inconnus.
- Garde-fou E2EE : en mode off, si un `m.room.encrypted` arrive, logguer une erreur explicite une fois par salon (comme Hermes), sinon le bot paraît connecté mais n'entend rien.

**E2EE (v2).** Store `RustSdkCryptoStorageProvider` **SQLite** dans `<dataDir>/plugins/matrix-bridge/<poolKey>/crypto` ; il faut un **répertoire de données par plugin**, que `SwarmPluginApi` n'expose pas (seulement `storage.kv` et des tables SQL), d'où un ajout d'API `api.storage.dataDir()`. Le device doit être stable (`deviceId` dans la config ; le token doit appartenir à ce device). Partage des clés aux devices non vérifiés. Clé de récupération optionnelle pour la signature croisée, sans laquelle Element affiche « non vérifié par son propriétaire » (cosmétique). Le volume `/data` est déjà persistant en Docker. Si le store est perdu, il faut un nouveau device et l'historique devient indéchiffrable, ce qu'il faut documenter. Mode `required` : refuser de démarrer si le crypto est indisponible ; mode `optional` : dégrader avec un avertissement.

## 5. Plusieurs connexions du même type par rôle

Le code actuel suppose **une seule connexion par type et par rôle** :
1. `Connector` n'a **pas d'identifiant** : il faut ajouter `id` (uuid) et `label`, avec une migration de `connectors_json` qui génère les id à la lecture.
2. `routes/roles.ts` l.500 : `previous.find(p => p.type === c.type)` préserve les mots de passe (sentinelle) **à partir du premier connecteur du même type**. Avec deux connexions Matrix, la seconde hériterait silencieusement du token de la première : **bug de sécurité**. Il faut faire la correspondance par `id`.
3. `spawner.retroWireConnectorType` l.463 : un `find` ne câble que le premier connecteur du type ; il faut un `filter`.
4. `ChannelConnectorProvider.unsubscribeOrch(orchId)` et les `Map` indexées par `orchId` dans les plugins (`slack-bridge` : `bindings`) ne permettent qu'une liaison par orch. Il faut indexer par `(orchId, connectorId)`, donc passer `connectorId` dans `PluginOrchSubscription`.
5. Outils MCP : `send_message` doit savoir quelle connexion utiliser, via un paramètre `connection` (label ou id) défaulté à la première, et l'inbox doit exposer `source.connection`.
6. `sendToOrchChannel(orchId, text)` : faut-il poster la carte d'approbation dans **toutes** les connexions ou dans une seule « principale » ? Ajouter un drapeau `approvals: true` par connecteur. La recherche `findByDiscordMessageId(orch, eventId)` reste valable (les `event_id` sont globalement uniques).

**Spécificités Matrix :**
- Plusieurs connexions avec le **même compte** (même token) sur des salons différents : un seul client et un seul `/sync` (pool par compte) avec routage par `room_id`. **Obligatoire avec l'E2EE** : deux OlmMachine sur le même device corrompent les sessions Olm et les one-time keys.
- Deux connexions (ou deux rôles) sur le **même salon** : chaque message serait livré deux fois. Il faut une politique explicite (refuser à la validation, ou fan-out documenté).
- Comptes différents sur un même homeserver : un client par compte ; attention au rate-limit Synapse par utilisateur (`override_ratelimit` via l'API admin pour les bots).

## 6. Plan d'implémentation

1. **Cœur, mutualisé avec les autres plateformes (~2 j)** : `id`/`label` sur `Connector` + migration ; préservation des secrets par `id` ; `filter` dans le retro-wire ; `connectorId` dans `PluginOrchSubscription` et `unsubscribeConnection` ; préfixe de provenance des approbations ; seam `notify?`. *Tests* : `roles.test` (deux connecteurs du même type, sentinelle conservée par id, aucune fuite croisée) ; `connector-registry.test` (retro-wire de N connecteurs) ; `spawner` (désabonnement ciblé).
2. **Plugin `matrix-bridge` v1 (~2 j)** : manifeste + schéma ; client HTTP (whoami, sync avec filtre, send/txnId, react, redact, join) ; pool par compte ; boucle de sync robuste ; filtres entrants ; outils `send_message`, `add_reaction`, `create_thread`. *Tests* (vitest, `fetch` mocké) : classification d'erreurs (401 et `M_UNKNOWN_TOKEN` stoppent, 502 avec HTML contenant « 403 » ne stoppe pas) ; délai de grâce ; dédup ; anti-écho insensible à la casse ; ignorés (bridge `_`, `m.notice`, `m.replace`) ; allowlist vide = rien ne passe ; relation de thread sortante ; découpage UTF-8 ; idempotence `txnId`.
3. **Approbations (~1 j)** : `sendToOrchChannel` + réactions amorcées ; routage `m.reaction` et `m.in_reply_to` vers les resolvers. *Tests* : ♾ avec ou sans VS16, réacteur non autorisé ignoré, réaction du bot ignorée, première réaction gagnante (`already_resolved`).
4. **Notifications + médias v1.1 (~1 j)** : seam `notify`, pièces jointes entrantes (média authentifié) et `upload_file`.
5. **E2EE v2 (~3–4 j)** : lever le blocage du postinstall (liste blanche de scripts dans l'installeur pour des paquets signés, binaire embarqué dans l'image, ou passage en intégré) ; `api.storage.dataDir()` ; `RustSdkCryptoStorageProvider` SQLite ; modes off/optional/required ; avertissement « salon chiffré sourd ». *Tests* : intégration contre un Synapse/Conduwuit éphémère en Docker (CI optionnelle) avec un salon chiffré, un aller-retour, puis un redémarrage montrant que le store persiste et que l'historique reste lisible.
6. **Docs** : `docs/plugins.md` (création d'un compte bot, obtention du token par curl, `override_ratelimit`, homeserver dans le même compose).

## 7. Risques et questions ouvertes

- **E2EE en plugin** : `--ignore-scripts` empêche le téléchargement du binaire `crypto-nodejs`. Faut-il assouplir l'installeur (liste blanche) ou rendre Matrix intégré ? Décision préalable à la v2.
- `@vector-im/matrix-bot-sdk` 0.12 exige **Node ≥ 24** : c'est le cas de l'image Docker, mais pas du minimum de dev (`engines >=22`). Reste à vérifier si l'import échoue sans binaire crypto **[à vérifier]**.
- `matrix-js-sdk` en Node n'offre pas de store crypto persistant natif (IndexedDB) : à écarter pour un bot.
- Serveurs MAS/OIDC (matrix.org, Synapse récent) : durée de vie des tokens de compatibilité, refresh tokens, disponibilité de `m.login.password` **[à vérifier]**.
- Média authentifié (MSC3916) obligatoire selon la version du homeserver ; prévoir un repli sur `/media/v3` pour les serveurs anciens.
- Rate-limit Synapse sur un compte bot bavard (découpage de longues réponses) : documenter `override_ratelimit`.
- Dérive d'horloge de l'hôte : le délai de grâce peut tout jeter (Hermes a dû ajouter une heuristique de détection) ; à journaliser.
- Salon fédéré : des utilisateurs d'autres serveurs peuvent écrire ; l'allowlist par MXID complet est indispensable (pas de comparaison sur le seul localpart).
- Faut-il exiger une mention du bot dans un salon partagé avec d'autres humains ? Le défaut proposé est non (salon dédié).
- Colonne `discord_message_id` et libellés « Discord » dans le module des approbations : dette de nommage à traiter avec la généralisation multi-plateforme.

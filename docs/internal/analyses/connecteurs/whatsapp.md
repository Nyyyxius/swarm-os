# Connecteur WhatsApp : analyse (Baileys et Cloud API)

> Analyse en lecture seule du 2026-12-10. Sources Hermes lues sur `NousResearch/hermes-agent@HEAD` :
> `plugins/platforms/whatsapp/{adapter.py,plugin.yaml,gateway_env.py,bridge_ownership.py}`,
> `plugins/platforms/whatsapp_cloud/{adapter.py,plugin.yaml,setup_wizard.py}`,
> `gateway/platforms/whatsapp_common.py`, `scripts/whatsapp-bridge/{bridge.js,package.json,allowlist.js}`,
> `hermes_cli/web_whatsapp_session.py`, `web/src/lib/api-whatsapp.ts`,
> `apps/docs/content/en/user-guide/messaging/{whatsapp,whatsapp-cloud}.md`.

## 1. Résumé

- **Faisable dans les deux variantes.** Pour Baileys, Hermes fait tourner du Node.js dans un sous-processus. swarm-os est lui-même en Node : **aucun bridge n'est nécessaire**, Baileys tourne dans le processus du plugin. Pour la Cloud API, il faut un `fetch` vers Graph et une route publique ; swarm-os fournit déjà `registerPublicRouter` et `req.rawBody`.
- **Effort.** Baileys : **M, 4 à 6 j** (appairage QR dans l'UI, auth persistée en SQLite, pool, liste blanche, approbations). Cloud API : **S/M, 3 à 4 j**. Le socle « plusieurs connexions par type » est commun à toutes les plateformes et compte en plus (§5).
- **Recommandation : un plugin** `whatsapp`, pas du code intégré. Il déclare deux types de connecteur, `whatsapp` (Baileys) et `whatsapp_cloud`, et partage une lib commune. Baileys passe outre les CGU de WhatsApp et suit un protocole qui casse souvent : il faut pouvoir le mettre à jour hors des releases de swarm-os, et l'opérateur doit l'activer en connaissance de cause.
- **Ordre conseillé : Baileys d'abord.** C'est le cas d'usage swarm-os : un opérateur pilote sa propre équipe, derrière un NAT, sans URL publique. Il faut un numéro dédié. La Cloud API vient ensuite, comme option « conforme » pour qui dispose d'une URL HTTPS publique.
- **Points bloquants.** Aucun côté technique. Il y a un risque CGU de part et d'autre : ban du numéro avec Baileys, politique Meta « AI providers » de janvier 2026 avec la Cloud API (§7).

## 2. Fonctionnement dans Hermes

### 2.1 `whatsapp` (Baileys, compte personnel)

- **Transport.** `adapter.py` (Python) lance un sous-processus Node `scripts/whatsapp-bridge/bridge.js` (`_spawn_bridge_process`). Ce processus ouvre une session WhatsApp Web via `@whiskeysockets/baileys` `7.0.0-rc13` (`makeWASocket`, WebSocket **sortant** vers les serveurs WhatsApp). Le pont expose une API HTTP en loopback (port 3000 et plus) : `GET /messages` (vide une file en mémoire, de 100 messages au plus), `POST /send`, `/edit`, `/send-media`, `/send-poll`, `/send-location`, `/typing`, `/read`, `GET /chat/:id`, `/health`, `/auth-proof`. Le Python **interroge** `/messages` en boucle (`_poll_messages`). Chaque route exige un jeton bearer (`.bridge-token`, en 0600). Tout le code de propriété du pont (pidfile, adoption d'un pont orphelin, `bridge_ownership.py`) n'existe que parce que Python et Node sont deux processus séparés.
- **Auth.** Appairage par QR (`connection.update` → `qr`) : WhatsApp > Appareils connectés. Le QR se renouvelle toutes les 20 s environ. Si le compte exige une passkey, le pont lance Chrome ou Edge via `playwright-core` (cas marginal, interactif uniquement). La session (`creds.json` et les clés Signal) est écrite par `useMultiFileAuthState(SESSION_DIR)` sous `~/.hermes/platforms/whatsapp/session`. La doc demande de la monter en volume persistant dans un conteneur. Le tableau de bord Hermes sait aussi faire l'appairage (`api-whatsapp.ts` : `qr_payload`, start/status/apply).
- **Modes.** `bot` : numéro dédié, les tiers écrivent au bot. `self-chat` : l'opérateur s'écrit à lui-même et les messages `fromMe` sont filtrés.
- **Entrant.** `messages.upsert` → normalisation (texte, citation `contextInfo.stanzaId`, médias via `downloadMediaMessage` en cache local, sondages, localisation, réactions). Le pont écarte ses propres envois par préfixe et par `recentlySentIds`. Les rafales sont regroupées (debounce de 0,3 s).
- **Sortant.** Le markdown est converti au format WhatsApp (`whatsapp_common.format_message` : `**`→`*`, titres → gras, liens → `texte (url)`). Découpe à 4 096 caractères, 300 ms entre deux morceaux. Les réponses sont préfixées « ☤ Hermes Agent » par défaut. Accusés de lecture en option.
- **Fils de discussion.** Il n'y en a pas dans WhatsApp, seulement des réponses citées. Les groupes (`…@g.us`) relèvent de `group_policy` (`pairing` par défaut, ce qui ne laisse rien passer) avec mention requise en option.
- **Liste blanche.** `WHATSAPP_ALLOWED_USERS` (numéros sans `+`) ou `*`. **Sans configuration, tout est refusé** (fail-closed). WhatsApp désigne de plus en plus les expéditeurs par **LID** (`…@lid`) plutôt que par numéro : `allowlist.js` passe par les fichiers `lid-mapping-*.json` de la session, et à défaut par le numéro que Baileys fournit à côté.
- **Robustesse.** Un code 405 signifie qu'une version de WhatsApp Web a été refusée, ce n'est pas une déconnexion de session. La version est alors renégociée (`fetchLatestWaWebVersion`) avec un backoff de 3 s à 5 min. `DisconnectReason.loggedOut` impose un nouvel appairage. Un suivi de santé du déchiffrement repère les erreurs « Bad MAC ».
- **Approbations.** Elles passent par le texte, jamais par un sondage. Les sondages servent aux questions de clarification.

### 2.2 `whatsapp_cloud` (Meta Business Cloud API)

- **Transport.** Python pur : `httpx` pour l'envoi vers `https://graph.facebook.com/v20.0/{phone_number_id}/messages`, et un **serveur webhook `aiohttp`** (port 8090, `/whatsapp/webhook`) pour l'entrant. Une **URL HTTPS publique est obligatoire** : la doc recommande `cloudflared` ou ngrok.
- **Identifiants.** `PHONE_NUMBER_ID` (l'ID de 15 à 17 chiffres, *pas* le numéro), `ACCESS_TOKEN` (`EAA…`, valable 24 h s'il est temporaire, sinon un jeton System User permanent), `APP_SECRET` (clé HMAC), `VERIFY_TOKEN` (pour la poignée de main GET), et en option `WABA_ID` et `APP_ID`.
- **Sécurité du webhook (`adapter.py` l.737-788).** Le GET d'abonnement renvoie `hub.challenge` si `hub.verify_token` correspond (comparaison à temps constant), et répond 503 si aucun jeton n'est configuré. Le POST lit le corps brut (3 Mo au plus, sinon 413), répond **503 si `app_secret` est absent** et **401 si `X-Hub-Signature-256`** (`sha256=` + HMAC-SHA256 du corps brut) est invalide. Le JSON n'est analysé qu'ensuite. Une requête valide reçoit toujours 200, sinon Meta la renvoie pendant 7 jours. Le module déduplique par `wamid` et vérifie l'identité (`metadata.phone_number_id`, `entry.id` = WABA).
- **Entrant.** Parcours de `entry[].changes[].value.messages`. Les `statuses` sont seulement journalisés. Gestion du texte, des images, des notes vocales (`.ogg` transcrites), des documents, des `interactive` (`button_reply` et `list_reply`) et du contexte de réponse (`context.id`). Les médias passent par `GET /{media-id}` puis un téléchargement authentifié. La v1 ne gère **que les messages directs**.
- **Sortant.** Texte, médias, et messages **interactifs natifs** : au plus 3 boutons (titre de 20 caractères), ou une liste. Les approbations d'exécution s'affichent en boutons « ✅ Approve / ❌ Deny ». Lecture et « en train d'écrire… » via `status: read` + `typing_indicator`.
- **Fenêtre de 24 h.** Un message libre n'est accepté que dans les 24 h qui suivent le dernier message de l'utilisateur. Au-delà, Graph renvoie l'erreur `131047` et seul un **template pré-approuvé** passe. Hermes **n'implémente pas** les templates. En mode développement, Meta limite les envois à **5 numéros vérifiés** (avec le numéro de test fourni).
- **Liste blanche.** `WHATSAPP_CLOUD_ALLOWED_USERS` (wa_id, ou BSUID : un identifiant propre à l'entreprise, que Hermes prend en compte). Sans configuration, tout est refusé.

**Non confirmé.** Je n'ai pas vérifié le détail des tarifs Meta (tarification par message depuis 2025 ; à ma connaissance les messages « service » envoyés dans la fenêtre sont gratuits). L'API v20.0 utilisée par Hermes est probablement ancienne aujourd'hui.

## 3. Équivalent Node.js

| | Baileys | Cloud API |
|---|---|---|
| Lib | `@whiskeysockets/baileys` (MIT, `latest` = 7.2.0, Node 20 ou plus) | Aucun SDK nécessaire : `fetch` natif vers Graph + `crypto.createHmac` |
| Réseau | **WebSocket sortant uniquement**, compatible NAT et Docker | **Webhook entrant** : URL HTTPS publique (tunnel ou reverse proxy) |
| Dépendances natives | **Aucune.** En 7.x, la crypto passe par `baileys-core` / `whatsapp-rust-bridge` (Rust compilé en **WebAssembly**), `libsignal` est en JS. `sharp`/`jimp`/`audio-decode`/`link-preview-js` sont des peers optionnelles (miniatures, aperçus) | Aucune |
| Services annexes | Aucun : **pas de bridge ni de démon**, Baileys tourne dans le processus du plugin | Tunnel (`cloudflared`) si swarm-os n'est pas exposé |
| Compatibilité plugin | Respecte « pas de module natif » (docs/plugins.md §2). Le `preinstall` de Baileys (simple contrôle de version de Node) est ignoré par `--ignore-scripts`, ce qui est sans effet. **À valider** : `npm install` dans l'image `node:24-bookworm-slim` et chargement du `.wasm` | RAS |

La moitié des 1 800 lignes de `adapter.py` côté Baileys (pidfile, ports, jeton du pont, adoption) **disparaît**. Il ne reste que l'équivalent de `bridge.js` (≈ 600 lignes utiles) et de `whatsapp_common.py` (liste blanche, conversion markdown, découpe).

## 4. Implémentation dans swarm-os

### 4.1 Forme : plugin `whatsapp` avec deux types de connecteur

Le manifeste suit le modèle `examples/plugins/slack-bridge/plugin.json`. Capacités : `connectors`, `mcp-tools`, `messaging`, `db-kv` (ou tables privées), `http-routes` (panneau QR), `http-public` (webhook Cloud), `events` (notifications). Ajouter `uiPanels: [{ id: "pairing" }]`. Baileys n'est chargé qu'à la première souscription d'un connecteur `whatsapp` (`import()` dynamique), pour qu'un utilisateur de la seule Cloud API n'en paie pas le coût.

### 4.2 Schémas de config (scalaires uniquement, cf. `config-schema.ts`)

**`whatsapp` (Baileys)**
- `session` (string, requis) : slug de la session d'auth (`perso`, `bot-equipe`). C'est la **clé de mutualisation** et de stockage. Le numéro n'est connu qu'après l'appairage.
- `chatId` (string, requis) : JID de la conversation du lead (`33612345678@s.whatsapp.net` ou `…@g.us`). C'est l'équivalent de `channelId`.
- `allowedUsers` (string, requis) : numéros séparés par des virgules, ou `*`. **Vide = rien ne passe.**
- `mode` (enum `bot|self-chat`, `bot` par défaut), `requireMention` (boolean, pour les groupes), `replyPrefix` (string), `notifyEvents` (boolean, faux par défaut).
- Pas de champ password : le secret, c'est la session appairée, stockée hors du rôle.

**`whatsapp_cloud`**
- `phoneNumberId` (requis), `accessToken` (**password**, requis), `appSecret` (**password**, requis : sans lui on répond 503, comme Hermes), `verifyToken` (**password**, requis), `wabaId` (optionnel), `apiVersion` (par défaut, une version récente à fixer), `chatId` (wa_id de l'opérateur), `allowedUsers` (requis), `notifyEvents`.

### 4.3 Cycle de vie et mutualisation

- **Pool par `session`** (Baileys) ou par `phoneNumberId` (Cloud), sur le modèle de `DiscordBotPool`. Une seule socket WhatsApp par session, quel que soit le nombre de rôles ou d'orchestrateurs abonnés. **C'est obligatoire** : deux sockets sur les mêmes identifiants s'éjectent mutuellement (conflit `connectionReplaced`).
- `subscribeOrch(config, sub)` : démarre la session ou la réutilise, et enregistre une liaison `{orchId, chatId, allowlist, sub}`. Pour un message entrant, on cherche les liaisons dont le `chatId` correspond, on contrôle la liste blanche, puis `sub.pushToLeadInbox(texte, { from: 'whatsapp:<nom|numéro>', sourceKind: 'whatsapp', sourceMessageId: key.id })`. Si **plusieurs orchestrateurs partagent la même conversation**, on diffuse à tous, comme Discord avec un canal partagé.
- `unsubscribeOrch(orchId)` : retire les liaisons. La socket est fermée (`sock.end()`, **jamais `logout()`**) quand plus personne ne l'utilise. `stopAll()` ferme tout sans toucher à la session persistée.
- Reconnexion : backoff, renégociation de version sur 405, état `loggedOut` affiché dans le panneau, et **aucune suppression automatique** de la session.

### 4.4 Persistance de la session d'auth (Baileys)

- **Ne pas utiliser `useMultiFileAuthState`.** Baileys lui-même le réserve aux démonstrations. Il vaut mieux un `AuthenticationState` sur mesure dans une table privée `plugin_whatsapp_auth(session, key, value)`, avec `creds` et clés Signal sérialisés via `BufferJSON`. Ces données atterrissent dans le SQLite sous `/data`, **déjà un volume Docker** (`Dockerfile` l.213). Pas de nouveau volume, survie aux mises à jour du plugin, sauvegarde avec le reste.
- Prévoir des écritures groupées (Baileys écrit beaucoup de pre-keys) et une **suppression explicite** de la session depuis le panneau, pour désappairer.
- Ce sont des données sensibles : elles donnent un accès complet au compte WhatsApp. À documenter.

### 4.5 Appairage QR dans l'UI

- Panneau plugin (`uiPanels`, iframe servi par `registerRouter` sous `/plugin-api/whatsapp/pairing`, derrière l'auth). Liste des sessions et de leur état (`paired`, `connecting`, `qr`, `loggedOut`, `405`), bouton « Appairer » : `POST /plugin-api/whatsapp/sessions/:session/pair` démarre une socket temporaire. Le QR est diffusé en SSE ou en polling et rendu en SVG avec la lib JS `qrcode`. On l'annule après expiration.
- Proposer aussi l'**appairage par code** (`sock.requestPairingCode(numéro)`), plus pratique si l'UI est consultée depuis le téléphone lui-même.
- Jamais de QR dans les journaux (Hermes protège `bridge.log` en 0600 pour cette raison).
- Plus tard, l'idéal serait un bouton « Appairer » dans `RolesPage` à côté du champ `session`. Il faut pour cela un **point d'extension « action de connecteur »** que l'API de plugin n'a pas aujourd'hui. Pour la v1, un lien vers le panneau suffit.

### 4.6 Webhook Cloud API

- `registerPublicRouter` → `GET|POST /public/plugins/whatsapp/cloud/:phoneNumberId`. Le paramètre de chemin permet de retrouver le bon `appSecret` et le bon `verifyToken` quand il y a plusieurs connexions.
- Le POST reprend Hermes à l'identique : 503 sans secret, HMAC-SHA256 sur `req.rawBody` comparé avec `crypto.timingSafeEqual`, 401 si invalide, puis analyse et **200 immédiat**, le traitement se faisant ensuite. Contrôles supplémentaires : `object === 'whatsapp_business_account'`, `metadata.phone_number_id` et `entry.id`, déduplication par `wamid` (LRU).
- ⚠️ Avant le dispatch, `req.rawBody` n'est rempli que pour un Content-Type JSON, ce que Meta respecte. La limite de corps du serveur est d'environ 64 Ko au minimum (`main.ts` l.177) et la doc Meta annonce jusqu'à 3 Mo : **à vérifier**. Un webhook avec plusieurs entrées pourrait recevoir un 413, que Meta renverrait ensuite en boucle.
- L'URL complète s'affiche dans le panneau à partir de `SWARM_OS_PUBLIC_URL` (`config.publicUrl`). Sans URL publique, le panneau l'indique et renvoie vers la documentation sur `cloudflared`.

### 4.7 Chemin sortant (outils MCP, `leadOnly`, exposés sous la forme `whatsapp.<nom>`)

- `whatsapp.send({ text, connection?, reply_to? })` : texte converti au format WhatsApp, découpe à 4 096 caractères. `connection` est obligatoire si l'orchestrateur a plusieurs connexions WhatsApp (§5). `reply_to` produit une citation.
- `whatsapp.react({ message_id, emoji, connection? })`. Exclure ✅/♾️/❌, comme `discord.add_reaction`, pour ne pas fabriquer d'approbation.
- `whatsapp.send_file({ path, caption?, connection? })`, en v2.
- Le contexte vient de `PluginToolContext.orchestratorId` → liaisons de cet orchestrateur. Côté Cloud, si l'erreur `131047` survient, renvoyer au lead un message clair (« fenêtre de 24 h expirée, l'opérateur doit écrire en premier ») plutôt qu'une erreur brute.

### 4.8 Notifications système

`Notifier` n'existe qu'en version webhook Discord (`notify/discord.ts`). Pour la v1 : avec `notifyEvents=true`, le plugin s'abonne via `api.events.on` à `session.waiting`, `orchestrator.ended`, `session.exit_anomaly` et `session.budget_exceeded`, filtre sur ses orchestrateurs et poste un texte court. Côté Cloud, l'envoi échouera hors fenêtre : ces alertes ne sont donc **pas fiables sans template « utility »**. Il faut le documenter, ou ajouter en v2 un champ `alertTemplate` (nom et langue du template approuvé).

### 4.9 Approbations

- **Publication** : implémenter `sendToOrchChannel(orchId, text)`. Elle renvoie `key.id` (Baileys) ou le `wamid` (Cloud). Le cœur le stocke dans `approval_requests.discord_message_id` : la colonne est mal nommée mais générique, et la recherche est bornée par `orchestrator_id`.
- **Réponse citée** : Baileys `contextInfo.stanzaId`, Cloud `context.id` → `sub.tryConsumeApprovalReply({ referenceMessageId, content, author })`. Si `consumed`, le message ne va pas dans la boîte de réception et on renvoie `confirmation` en réponse citée.
- **Réaction** : Baileys `reactionMessage.key.id` + `text`, Cloud `type: reaction` (`reaction.message_id` et `emoji`) → `tryConsumeApprovalReaction`. Les deux variantes le permettent.
- **Boutons (Cloud uniquement)** : un `button_reply` porte `context.id` (le wamid de la carte). On peut le convertir en `tryConsumeApprovalReaction({ messageId: context.id, emoji: '✅'|'♾️'|'❌' })`. Mais **envoyer** les boutons suppose de savoir que le texte est une approbation, alors que le point d'extension `sendToOrchChannel` ne transmet que du texte. Il faudrait l'étendre de façon additive (`sendApprovalCard?(orchId, { text, choices })`), et le faire suivre dans `plugins/api.ts` (cf. l'avertissement dans `api-types.ts`). Côté Baileys, les boutons ne marchent pas sur les comptes non Business : on s'en tient à la réaction et à la réponse.

### 4.10 Threads et pièces jointes

- WhatsApp n'a pas de fils de discussion : `threadId` reste vide. Si un rôle veut séparer des flux, on utilise un groupe WhatsApp par équipe (`chatId` = `…@g.us`).
- Médias entrants : les URL WhatsApp ne sont pas publiques (chiffrées côté Baileys, sous jeton côté Cloud). Contrairement à Discord, qui pousse simplement les URL (`discord/bot.ts` l.706), il faut **télécharger**. v1 : un marqueur `[image reçue : <légende>]`. v2 : enregistrement dans un dossier accessible au lead (par exemple `<cwd de l'orchestrateur>/.swarm-os/whatsapp-media/`) et chemin poussé dans le message. Les notes vocales (sans transcription intégrée à swarm-os) ne sont pas prévues en v1.

### 4.11 Sécurité

- **Liste blanche fail-closed obligatoire** : le champ est requis et `*` doit être explicite. Un numéro WhatsApp reçoit les messages de n'importe qui, contrairement à un canal Discord privé. Normaliser les identifiants (`+`, `:device`, suffixe), et **résoudre les LID** via `sock.signalRepository.lidMapping` (Baileys 7) avant comparaison. Un LID inconnu est refusé et journalisé avec un indice.
- Messages `fromMe` : ignorés en mode `bot` (sinon le lead se répond à lui-même). En `self-chat`, ne garder que la conversation de l'opérateur et écarter nos propres envois par ID (LRU, comme `recentlySentIds`).
- Cloud : signature obligatoire, 503 sans secret, `verifyToken` vérifié à temps constant, jetons masqués (`format: password`).
- Ne jamais journaliser le QR, le contenu des messages ou les numéros complets (masquage partiel, comme Hermes).

## 5. Plusieurs connexions du même type par rôle

Le code actuel suppose **une connexion par type** à plusieurs endroits :

1. `spawner.retroWireConnectorType` : `role.connectors.find(c => c.type === type)` ne branche que la **première** connexion. Il faut un `filter`.
2. `routes/roles.ts` l.500 : la conservation des mots de passe (`prevGeneric = previous.find(p.type === c.type)`) ferait **hériter la 2ᵉ connexion Cloud de l'`accessToken` de la 1ʳᵉ** si l'opérateur laisse la valeur masquée. Il faut un **identifiant stable par connexion** (champ `id` sur `GenericConnector`, généré côté serveur) et un rapprochement par cet `id`.
3. `RolesPage.tsx` l.1794-1839 : brouillons indexés par `type`, donc un seul formulaire par type. Il faut une liste avec « + Ajouter une connexion WhatsApp ».
4. `ChannelConnectorProvider.unsubscribeOrch(orchId)` coupe toutes les connexions de l'orchestrateur, ce qui convient pour détruire ou redémarrer. En revanche, une **modification de rôle** qui retire une seule connexion n'a pas de désabonnement fin. On peut s'en accommoder (le changement s'applique au redémarrage), ou ajouter `connectorId` dans la souscription.
5. `approvals/discord-notify.ts` : la boucle s'arrête dès que le **premier** fournisseur plugin renvoie un ID. Avec deux connexions WhatsApp (ou WhatsApp + Slack), une seule reçoit la carte. C'est acceptable (la première gagne) mais à documenter. Diffuser partout exigerait plusieurs `discord_message_id` par approbation.
6. Outils MCP : avec deux connexions dans le même orchestrateur, `whatsapp.send` doit connaître la cible. Paramètre `connection` = `id` ou libellé, refus explicite si ambigu. `from` dans la boîte de réception : `whatsapp:<connexion>:<expéditeur>` pour que le lead sache où répondre.

Spécifique à WhatsApp : deux connexions Baileys sur la **même `session`** sont légitimes (deux conversations, un seul compte) et passent par le pool. Deux `session` différentes représentent deux comptes et donc deux sockets. Le même raisonnement vaut pour Cloud avec `phoneNumberId`. Un seul webhook peut servir plusieurs numéros d'une même app Meta : on route d'après `metadata.phone_number_id`.

## 6. Plan d'implémentation

0. **Socle multi-connexions** (commun à toutes les plateformes, hors estimation WhatsApp) : `id` de connecteur, `filter` dans le rebranchement, conservation des mots de passe par `id`, liste dans l'UI.
1. **Lib commune** `lib/common.js` (0,5 j) : `normalizeId`, `matchesAllowlist` (avec un résolveur LID injectable), `toWhatsAppMarkdown` (portage de `whatsapp_common.format_message`), `chunk(4096)`.
   *Tests* : tableaux de conversion markdown (reprendre `tests/conformance/vectors/whatsapp.json` de Hermes si la licence le permet), liste blanche (vide → refus, `*`, `+33…`, `…:12@s.whatsapp.net`, LID résolu ou non).
2. **Baileys : stockage d'auth SQLite** (0,5 j). *Tests* : cycle complet écrire, relire, `BufferJSON` ; suppression de session.
3. **Baileys : pool et fournisseur** (1,5 j) : pool par session, `subscribeOrch`/`unsubscribeOrch`/`stopAll`, entrant (filtrage `fromMe`, liste blanche, routage par `chatId`, déduplication), reconnexion (405, `loggedOut`). *Tests* avec un faux `makeWASocket` (émetteur d'événements) : deux orchestrateurs sur la même session → une socket ; le dernier désabonnement ferme la socket sans `logout` ; expéditeur hors liste → rien n'est poussé ; message `fromMe` en mode bot → ignoré ; 405 → pas d'effacement.
4. **Panneau d'appairage** (1 j) : routes `pair`/`status`/`delete`, SSE du QR, code d'appairage. *Tests* : le QR n'apparaît jamais dans les journaux ; un appairage concurrent sur une session déjà active est refusé (409).
5. **Outils MCP et approbations** (1 j) : `whatsapp.send`/`react`, `sendToOrchChannel`, réponse citée → résolveur, réaction → résolveur. *Tests* : réponse citée « ok » à la carte → `consumed`, rien dans la boîte ; réaction ✅ → approbation ; `connection` ambigu → erreur.
6. **Cloud API** (2,5 j) : webhook public (GET de vérification, POST HMAC), client Graph (envoi, médias, interactif), traduction `131047` → message clair, déduplication par wamid, conversion bouton → réaction. *Tests* : signature valide, invalide ou absente (200/401/401), `appSecret` absent → 503, `verify_token` faux → 403, `phone_number_id` étranger → ignoré, wamid en double → un seul envoi dans la boîte, corps de plus de 64 Ko (limite serveur).
7. **Notifications** en option, via `api.events` (0,5 j).
8. **Docs** `docs/connectors/whatsapp.md` : CGU et risque de ban, numéro dédié, montage de `/data`, tunnel pour Cloud, fenêtre de 24 h, 5 numéros de test.
9. **Vérification de bout en bout** dans l'image Docker : `npm install --ignore-scripts` et chargement WASM de Baileys sur `node:24-bookworm-slim` amd64 **et** arm64 (l'image est multi-arch).

## 7. Risques et questions ouvertes

- **CGU et ban (Baileys).** WhatsApp interdit les clients non officiels. Les risques : restriction ou bannissement du numéro, plus probable en cas de premier contact sortant ou d'envois en masse. À faire : numéro dédié obligatoire dans la doc, pas d'envoi sans message entrant préalable, avertissement à l'activation du plugin. Rien de ceci n'est hébergé ou distribué par swarm-os, l'opérateur installe le plugin.
- **Instabilité du protocole.** Les refus 405 et les changements de LID et de chiffrement obligent à mettre Baileys à jour vite. Hermes fixe encore une `7.0.0-rc13` alors que `latest` = 7.2.0, et l'API a changé entre la 6 et la 7. C'est un argument de plus pour un plugin versionné à part.
- **Politique Meta « AI providers » (Cloud API).** Depuis le 15 janvier 2026, les conditions de la WhatsApp Business Solution interdisent la distribution d'**assistants IA généralistes** via l'API Business. Un usage interne (un opérateur et sa propre équipe d'agents) n'est vraisemblablement pas visé, mais Meta garde l'appréciation. **À faire valider** avant de présenter la Cloud API comme la voie « sans risque ».
- **Contraintes Cloud.** Il faut un compte Meta Business, une URL publique stable (un tunnel rapide change d'adresse à chaque redémarrage), un jeton System User (les jetons temporaires expirent en 24 h), et 5 numéros au maximum en mode développement. Sans template, les alertes proactives échouent hors fenêtre. Prise en charge des templates : v2 ?
- **Données sensibles dans SQLite.** La session Baileys donne un accès complet au compte. Faut-il la chiffrer au repos avec une clé dérivée de la config de l'instance ?
- **Médias entrants.** Où les déposer pour que le lead y accède, en particulier quand le transport SSH vise un hôte Windows (v0.12) ?
- **Taille du corps du webhook** (≈ 64 Ko côté serveur contre 3 Mo côté Meta) : à mesurer, et augmenter la limite pour `/public/plugins/*` si nécessaire.
- **Point d'extension UI « action de connecteur »** (bouton Appairer dans le formulaire du rôle) et **point d'extension `sendApprovalCard`** (boutons natifs) : à décider au niveau de l'API de plugin, au profit d'autres plateformes aussi (boutons Slack, Telegram).
- **Groupes** : les gérer en v1 côté Baileys (`chatId` = `@g.us` + `requireMention`) ? La Cloud API ne gère que les messages directs.

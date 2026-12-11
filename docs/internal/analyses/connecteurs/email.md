# Connecteur Email (IMAP/SMTP, OAuth2 Gmail / Microsoft 365) — analyse

> Analyse du 2026-12-10, faite sans modifier le code. Référence Hermes : `NousResearch/hermes-agent@b071c23`.
> Code swarm-os lu : `plugins/connector-registry.ts`, `plugins/api-types.ts`, `plugins/config-schema.ts`,
> `spawner/index.ts` (wireConnectors / notifierFor), `roles/index.ts`, `http/routes/roles.ts`,
> `approvals/{reply,discord-notify,store}.ts`, `notify/index.ts`, `examples/plugins/{slack-bridge,discord-agent}`.

## 1. Résumé

- **Faisable entièrement en sortant** (IMAP + SMTP sortants, aucune URL publique) : ça marche derrière NAT/Docker. Les dépendances sont du JS pur (`imapflow`, `nodemailer`, `mailparser`, plus `mailauth` en option), sans module natif.
- **Effort : M, 6–7 j** pour IMAP IDLE + SMTP avec mot de passe d'application, liste blanche, vérification d'expéditeur, fils, pièces jointes et approbations par réponse. **L, environ 11–12 j** avec OAuth2 Google/Microsoft (XOAUTH2). Microsoft 365 l'exige de fait.
- **Recommandation : plugin first-party** (`email-bridge`, livré avec swarm-os mais hors du serveur) pour le transport. Il faut aussi **3 petites généralisations du cœur** : id de message d'approbation non spécifique à Discord, provenance `by`, et notifications système par connecteur.
- Point dur : la **sécurité**. Le `From:` est falsifiable. Un email ne doit être accepté, et surtout une approbation par email ne doit être validée, que si l'expéditeur est authentifié (DMARC/SPF/DKIM alignés via `Authentication-Results` épinglé). Sinon, le connecteur refuse.
- Microsoft Graph et Gmail API natifs (`msgraph_webhook` côté Hermes) : à reporter. Leur mode push exige une URL publique.

## 2. Fonctionnement dans Hermes

Fichiers lus : `plugins/platforms/email/{adapter.py (1047 l.), plugin.yaml, gateway_env.py}`, `gateway/platforms/msgraph_webhook.py`, et la doc `hermesagent.com/docs/user-guide/messaging/email`.

| Aspect | Hermes |
|---|---|
| Transport | **IMAP en polling** (stdlib `imaplib`, `UID SEARCH UNSEEN` toutes les `EMAIL_POLL_INTERVAL`=15 s). **Pas d'IDLE**, ce que la doc confirme. Envoi par **SMTP** (`smtplib`). Une nouvelle connexion IMAP à chaque poll, une connexion SMTP à chaque envoi. |
| Sécurité TLS | `EMAIL_{IMAP,SMTP}_SECURITY` = `tls` / `starttls` / `plain`. Une faute de frappe ne rétrograde jamais en clair. `*_TLS_VERIFY` est désactivable (avec avertissement hors loopback) pour Proton Bridge. Repli SMTP IPv4-only. |
| Auth | `EMAIL_ADDRESS` + `EMAIL_PASSWORD` (**mot de passe d'application**, LOGIN). **Aucun OAuth2/XOAUTH2** dans l'adaptateur. Le message d'erreur 535 renvoie vers les mots de passe d'application Gmail/Outlook. |
| Entrant | Au premier connect, tous les UID existants sont marqués « vus » (pas de rattrapage). Ensuite : **préfetch borné des en-têtes** (`From`, `Authentication-Results`, en-têtes d'automate, 64 KiB max), autorisation, et seulement ensuite `FETCH RFC822`. Un rejet donne `\Seen` sans télécharger le corps. |
| Dédoublonnage | `_seen_uids` en mémoire (plafond 2000, moitié haute conservée), avec un instantané par adresse qui survit à la recréation de l'adaptateur. Pas de persistance disque. Pas de suivi d'UIDVALIDITY (non vu). |
| Corps | `text/plain` en priorité, sinon un HTML nettoyé par regex (`_strip_html`, « naïf »). Décodage de charset tolérant (`_safe_decode`, table d'alias). Sujet préfixé `[Subject: …]` sauf pour un `Re:`. Max 50 000 caractères. |
| Fils | `_thread_context[expéditeur] = {subject, message_id}`, **en mémoire, un seul fil par correspondant**. La réponse met `Re: <sujet>` et `In-Reply-To` = `References` = le dernier Message-ID seulement, sans toute la chaîne. Message-ID généré `<hermes-xxxx@domaine>`. |
| Pièces jointes | Entrant : images (vérif des magic bytes) et documents mis en cache local, `skip_attachments`. Sortant : `MEDIA:/chemin` donne `MIMEBase` octet-stream. Images distantes : lien dans le corps. |
| Liste blanche | `EMAIL_ALLOWED_USERS` (adresses complètes, CSV ou liste JSON). **Refus d'une entrée qui ne correspond qu'à la partie locale** (`alice`), parce que l'expéditeur choisit le domaine. Minuscules ASCII seulement (piège U+212A). Pairing `pair`/`decline` optionnel. `EMAIL_ALLOW_ALL_USERS` déconseillé. |
| Anti-usurpation | **Authentification d'expéditeur activée par défaut** (GHSA-rxqh-5572-8m77). Seul le **premier** `Authentication-Results` compte, et son authserv-id doit égaler `EMAIL_AUTHSERV_ID` (ex. `mx.google.com`). Accepté sur `dmarc=pass` (header.from aligné), `spf=pass` aligné sur smtp.mailfrom (une seule clause), ou `dkim=pass` avec header.d aligné (DMARC relâché). Le parseur gère les commentaires et chaînes entre guillemets. Sans épinglage, tout est refusé. Désactivable via `EMAIL_TRUST_FROM_HEADER`. |
| Anti-boucle | Expéditeurs automatiques ignorés (motifs `noreply`, `mailer-daemon`… et en-têtes `Auto-Submitted`, `Precedence: bulk/list`, `List-Unsubscribe`…). Ses propres mails sont ignorés. Analyse de `From:` durcie (longueur max 2048, une seule boîte, aller-retour `getaddresses`). |
| Robustesse | Fermeture garantie des sockets (fuite de descripteurs #79889). Un message empoisonné n'interrompt pas le lot. IMAP `ID` (RFC 2971) envoyé seulement si annoncé (163/NetEase). Une erreur d'auth SMTP est non retryable. |
| msgraph_webhook | Ce **n'est pas un connecteur email** : récepteur générique de *change notifications* Graph (aiohttp, port 8646). Poignée de main `validationToken`, `clientState` comparé en temps constant, liste blanche CIDR obligatoire si l'écoute est publique, dédoublonnage par `id`, rendu en prompt JSON. Il n'envoie rien (`send` = log) et sert surtout le pipeline Teams. **Exige une URL entrante.** |

Non confirmé : comportement multi-comptes (« multiplex ») cité en commentaire mais non lu. Le plugin communautaire `plugin-catalog/gmail.yaml` (Gmail API via OAuth Google Workspace) est une interface desktop, pas une passerelle.

## 3. Équivalent Node.js

| Besoin | Bibliothèque | Remarques |
|---|---|---|
| IMAP | **`imapflow`** (postalsys) | Async/await. **IDLE natif** avec ré-IDLE automatique (`maxIdleTime` ; Gmail coupe vers 29 min). Repli NOOP/polling si le serveur n'a pas IDLE. Événements `exists`/`expunge`, `fetch` par plage d'UID, `mailboxOpen` expose `uidValidity` / `uidNext`. Auth `{ user, pass }` **ou `{ user, accessToken }` (XOAUTH2)**. |
| SMTP | **`nodemailer`** | `auth: { type: 'OAuth2', user, clientId, clientSecret, refreshToken }` rafraîchit le jeton tout seul (événement `token` pour persister). Pool SMTP (`pool: true`). Champs `inReplyTo`/`references`, `messageId` personnalisable, pièces jointes par chemin ou buffer. |
| Analyse MIME | **`mailparser`** (`simpleParser`) | `text`, `html`, et `text` **généré depuis le HTML** via `html-to-text` si pas de partie texte. Aussi `messageId`, `inReplyTo`, `references[]`, `headers` (Map), `attachments[]` (buffer, contentType, filename, size, `related` pour inline/cid). Décodage de charsets via iconv-lite. |
| HTML vers texte | `html-to-text` (dépendance de mailparser) | Remplace le regex naïf de Hermes. |
| Retrait des citations | `email-reply-parser` (port JS) ou heuristique maison (`>`, `On … wrote:`, `Le … a écrit :`, `-----Original Message-----`) | **Indispensable pour les approbations** (cf. §4). |
| Auth d'expéditeur | Port des ~120 lignes Hermes (`Authentication-Results` épinglé). En option, **`mailauth`** pour revérifier DKIM + alignement DMARC à partir du message brut. | SPF n'est pas revérifiable après coup (IP du client SMTP inconnue via IMAP). DKIM peut casser après un passage par une liste de diffusion. |
| OAuth Microsoft | `@azure/msal-node` (device code ou client credentials) | Scopes IMAP/SMTP : `https://outlook.office.com/IMAP.AccessAsUser.All`, `SMTP.Send` (délégué) ; mode app-only possible via `https://outlook.office365.com/.default` avec principal de service Exchange (à vérifier). |
| OAuth Google | `google-auth-library` (code d'autorisation, loopback/redirect) | Scope `https://mail.google.com/` (**restreint**). Le device flow Google n'accepte pas ce scope (à vérifier). |
| Graph / Gmail API (plus tard) | `@microsoft/microsoft-graph-client`, `googleapis` | Graph : **delta query** en polling sortant (OK derrière NAT). Les webhooks exigent une URL publique (cf. msgraph_webhook). Gmail : `users.history.list` en polling, ou `watch` + Pub/Sub **pull** (sortant). |

**Connectivité** : IMAP 993/TLS et SMTP 587/STARTTLS ou 465/TLS, connexions sortantes seulement. **Pas d'URL publique ni de démon annexe.** Proton Mail demande Proton Bridge (démon local, STARTTLS, certificat auto-signé), donc option `tlsVerify: false` limitée au loopback, comme Hermes.

**Mot de passe d'application vs OAuth2** (à revérifier au moment de l'implémentation) :
- Gmail perso : le mot de passe d'application fonctionne (2FA requise). Google Workspace : un admin peut l'interdire, OAuth devient alors nécessaire. Piège OAuth Google : une app en statut « Testing » a des **refresh tokens qui expirent au bout de 7 jours**, et le scope restreint impose une vérification pour un usage externe.
- Microsoft 365 : l'auth basique IMAP est désactivée depuis 2022. SMTP AUTH basique est en cours de retrait (annoncé 2026). **OAuth2 obligatoire en pratique.** Outlook.com perso exige aussi l'auth moderne : la doc Hermes, qui conseille un mot de passe d'application Outlook, semble périmée.
- Fastmail, iCloud, Yahoo, Zoho, OVH, serveur auto-hébergé : mot de passe d'application ou mot de passe IMAP.
- Les refresh tokens Microsoft **tournent** : il faut persister le nouveau à chaque rafraîchissement. On ne peut pas le stocker dans `connectors_json` (le provider n'écrit pas le rôle), donc stockage KV du plugin, clé par identifiant de connexion.

## 4. Implémentation dans swarm-os

**Schéma de config** (`PluginConfigSchema` : seulement des scalaires, pas de tableaux, donc les listes en CSV) :

| Champ | Type | Note |
|---|---|---|
| `address` | string, requis | Adresse de la boîte. |
| `imapHost`, `imapPort` (993), `imapSecurity` (`tls`/`starttls`) | string/number/enum | |
| `smtpHost`, `smtpPort` (587), `smtpSecurity` (`starttls`/`tls`) | idem | Sécurité déduite du port par défaut. |
| `authMethod` | enum `password` / `oauth2-google` / `oauth2-microsoft` | Phase 2 pour OAuth. |
| `password` | **password** | Mot de passe d'application. |
| `oauthClientId`, `oauthClientSecret` (**password**), `oauthTenant` | string | Refresh token hors schéma (KV plugin, flux d'autorisation par route). |
| `allowedSenders` | string CSV, **requis** | Adresses complètes uniquement, une partie locale seule est refusée. **Vide = rien n'est accepté** (fail-closed, contrairement à Discord qui écoute tout le canal). |
| `approvers` | string CSV | Sous-ensemble autorisé à répondre aux approbations (défaut = `allowedSenders`). |
| `authservId` | string | Ex. `mx.google.com`, `*.prod.outlook.com` (valeur exacte à trouver dans un en-tête réel ; ajouter un bouton « tester »). |
| `trustFromHeader` | boolean, défaut false | Opt-out explicite avec avertissement UI. |
| `routeAddress` | string | Alias `+tag` (ex. `bot+infra@…`) pour partager une boîte entre plusieurs équipes (cf. §5). |
| `folder` (INBOX), `skipAttachments`, `maxAttachmentMb` (10) | | |
| `notifyTo` | string | Destinataire des notifications système (optionnel). |
| `tlsVerify` | boolean, défaut true | false autorisé seulement pour un hôte loopback (Proton Bridge). |

Exemple de connecteur stocké (avec l'`id` proposé au §5) :

```json
{ "type": "email", "id": "c-7f3a", "label": "support",
  "config": { "address": "bot+infra@exemple.fr", "imapHost": "imap.gmail.com", "smtpHost": "smtp.gmail.com",
              "authMethod": "password", "password": "•••", "allowedSenders": "alice@exemple.fr,bob@exemple.fr",
              "authservId": "mx.google.com", "routeAddress": "bot+infra@exemple.fr" } }
```

Exemple de message poussé dans l'inbox du lead :

```
[email:support] de:alice@exemple.fr | sujet:Déploiement staging | msg:<CAF1x@mail.gmail.com>
Peux-tu relancer le déploiement de staging et me dire si les migrations passent ?
Pièces jointes : /workspace/.inbox/email/<orchId>/CAF1x/logs.txt (12 Ko)
```

**Provider (`ChannelConnectorProvider`)** :
- `subscribeOrch(config, sub)` : obtient ou crée une **`MailboxClient` mutualisée par clé `imapHost|address|folder`** (comme `DiscordBotPool` par token). Les limites de connexions IMAP simultanées (Gmail : 15 par compte) l'imposent. La souscription s'ajoute à la liste de routage du client.
- `MailboxClient` : un `ImapFlow` en IDLE. Sur `exists` : `fetch` des UID > `lastUid`, d'abord en-têtes seuls (`From`, `Authentication-Results`, `Auto-Submitted`…, comme le préfetch Hermes), puis la source complète si le message est autorisé. Reconnexion avec backoff exponentiel. Erreur d'auth : arrêt et statut « needs attention » (log et `api.notify.custom`).
- `unsubscribeOrch(orchId)` : retire les souscriptions de l'orch et ferme le client quand il n'en reste plus. `stopAll()` : ferme tout (logout IMAP, `transporter.close()`).
- **Dédoublonnage** : `lastUid` persisté (KV plugin) par `(compte, dossier, UIDVALIDITY)`. Un changement d'UIDVALIDITY repart de `uidNext` sans rejouer. Un **LRU de Message-ID** traités (KV, environ 5000 entrées) couvre le cas d'un même mail reçu deux fois (CC + alias, copie de liste). On ne s'appuie **pas** sur `\Seen` : un humain qui lit la boîte casserait le flux, et Gmail ne gère pas les mots-clés IMAP personnalisés. Au premier démarrage, on part de `uidNext` (pas de rattrapage, comme Hermes).
- **Entrant vers l'inbox** : `sub.pushToLeadInbox(contenu, { from: 'email:<adresse>', sourceKind: 'email', sourceMessageId: <Message-ID>, threadId: <racine du fil>, threadName: <sujet sans Re:/TR:> })`. Racine = `references[0]`, sinon `inReplyTo`, sinon `Message-ID`. Le contenu est un en-tête `[email] de:<adresse> | sujet:… | msg:<Message-ID>`, puis le corps **sans les citations**, puis la liste des pièces jointes. **Limite de 16 KiB** (`SWARM_OS_MAX_MESSAGE_SIZE_KB`) : au-delà, on tronque et on écrit le corps complet dans un fichier.
- **Pièces jointes entrantes** : écrites dans un répertoire lisible par le lead (`<workspace>/.inbox/email/<orchId>/<msgid>/…`), noms assainis (pas de `..`, pas de séparateurs), plafond de taille et de nombre, inline `cid:` ignorés par défaut. ⚠️ Avec le transport `ssh` (v0.12), le workspace de l'agent est sur l'hôte et non dans le conteneur : il faut passer par le chemin traduit `/workspace` ou par `host-exec` (à valider).
- **Sortant : outils MCP** (préfixés par le nom du plugin `email-bridge.*` ; en intégré ce serait `email.*`) :
  - `email-bridge.reply { in_reply_to, text, attachments?[] }` : répond à un message reçu. Destinataire = expéditeur d'origine, sujet `Re:`, `In-Reply-To` et **`References` = chaîne complète** (persistée en SQLite/KV : `messageId → {references, subject, from, connectionId}`, ce qui survit aux redémarrages, contrairement à Hermes).
  - `email-bridge.send { to, subject, text, attachments?[] }` : nouveau fil. **`to` limité à `allowedSenders` ∪ `notifyTo`** (fail-closed : empêche l'agent d'écrire à n'importe qui, ce qui ferait de lui un relais de spam ou d'exfiltration).
  - Texte brut UTF-8, plus une partie HTML optionnelle générée depuis le Markdown (phase 2). Message-ID `<swarm-<uuid>@<domaine>>`. En-têtes `Auto-Submitted: auto-replied` pour éviter les boucles de répondeurs.
  - Pièces jointes sortantes : chemins **confinés au workspace de l'orch** (realpath et préfixe), taille max.
  - Préambule du lead (cf. `discord-agent/lib/preamble.js`) : « réponds uniquement via `email-bridge.reply` avec `in_reply_to` = l'id `msg:` ».
- **Notifications système** : `Spawner.notifierFor()` ne sait construire qu'un `DiscordWebhookNotifier`. Deux options : (a) le plugin écoute `api.events.on('orchestrator.destroyed' | 'session.exited' | 'approval.requested' …)` et envoie lui-même à `notifyTo`, sans toucher au cœur mais sans `session.waiting` (pas d'événement équivalent repéré, à vérifier) ; (b) **recommandé** : étendre `ChannelConnectorProvider` avec un `notify?(orchId, NotificationInput)` optionnel, et un `CompositeNotifier` dans `notifierFor` qui diffuse vers chaque connecteur qui l'implémente. Throttling obligatoire (une notification par minute et par kind), sinon une rafale `session.waiting` remplit la boîte. Le `muteUntil` existant s'applique.
- **Approbations par réponse email** (chemin P4/P5 existant) :
  - Envoi : implémenter `sendToOrchChannel(orchId, text)`. On envoie à `approvers` un mail `[swarm-os] Approbation requise — <orch> :: <session>` avec un Message-ID **déterministe et non devinable** `<appr-<approvalId>-<rand>@domaine>`, et l'on renvoie `{ messageId }`. `discord-notify.ts` le persiste déjà via `setDiscordMessageId`.
  - Réception : pour une réponse dont `In-Reply-To` (ou un élément de `References`) correspond à un id persisté, appeler `sub.tryConsumeApprovalReply({ referenceMessageId, content: corpsSansCitations, author })`. **Il faut retirer les citations**, sinon le mail cité (« ✅ oui/approve ou ❌ non/deny ») rend la décision ambiguë. Si la réponse est consommée, la `confirmation` est renvoyée en réponse dans le fil et rien n'arrive dans l'inbox.
  - Conditions : l'expéditeur figure dans `approvers` **et** il est authentifié (DMARC/aligné). **Jamais** de `trustFromHeader` pour une approbation, même si l'option est active pour la conversation.
  - **Pas de lien « Approuver » en GET** dans le mail : Outlook Safe Links et les antivirus de passerelle préchargent les liens et approuveraient à la place de l'humain. Seulement un lien vers la page web authentifiée.
  - Pas de réactions ni de boutons en email : la réponse texte est l'unique contrôle natif.
- **Généralisations du cœur requises** : `findByDiscordMessageId` / colonne `discord_message_id` deviennent `channel_message_id` (+ `channel_type`) ; `by: discord:${author}` dans `reply.ts` devient `by: ${sourceKind}:${author}` (ajouter `sourceKind` à `ApprovalReplyInput`) ; `buildApprovalText` est formaté pour Discord (`**`, emoji, 1900 caractères), donc il faut un rendu par canal ou laisser le provider reformater.

## 5. Plusieurs connexions email par rôle

- **Identifiant de connexion** : aujourd'hui `GenericConnector = { type, config }` n'a **pas d'id**. Le cœur doit ajouter `id` (uuid stable) et `label` à chaque connecteur. Sinon :
  - `parseConnectors` restaure les mots de passe masqués (`•••`) avec `previous.find(p.type === c.type)`, donc **la 1ʳᵉ connexion du type** : le mot de passe de la boîte A serait écrit dans la boîte B. Il faut apparier par `id`. Ce bug est bloquant pour le multi-connexion.
  - `unsubscribeOrch(orchId)` coupe toutes les connexions de l'orch. Acceptable, mais un `subscribeOrch` de remplacement idempotent (comme fait slack-bridge) **écraserait la 2ᵉ connexion**. Le provider doit indexer par `(orchId, connectionId)`, et le cœur doit transmettre `connectionId` dans `PluginOrchSubscription`.
  - `sendToOrchChannel(orchId, …)` est ambigu : quelle boîte envoie l'approbation ? Ajouter `connectionId` ou un drapeau `approvals: true` par connexion.
- **Outils MCP** : `email-bridge.reply` déduit la connexion de `in_reply_to` (mapping persistant messageId → connectionId), sans ambiguïté. `email-bridge.send` prend un paramètre `from`/`connection` (adresse ou label), obligatoire dès qu'il y a plus d'une connexion. `email-bridge.list_connections` expose les labels au lead.
- **Mutualisation** : deux connecteurs (même rôle ou rôles différents) sur **la même boîte** partagent un client IMAP. Le routage se fait par `routeAddress` (`Delivered-To` / `X-Original-To` / `To` contenant l'alias `+tag`). Sans alias, un mail est livré à toutes les souscriptions de la boîte : avertissement dans l'UI, ou refus de sauvegarde si deux équipes visent la même boîte sans alias.
- **En-tête d'inbox** : inclure le label de connexion (`[email:support]`) pour que le lead distingue les boîtes.
- Pas de limite fonctionnelle côté protocole. La contrainte réelle est le quota de connexions IMAP par compte, d'où la mutualisation.

## 6. Plan d'implémentation

1. **Cœur (prérequis multi-connexion, commun aux autres plateformes)** : `id` et `label` par connecteur, migration des `connectors_json` existants, préservation des mots de passe par `id`, `connectionId` dans la souscription et dans `sendToOrchChannel`. *Tests* : roles route (deux connecteurs du même type, sentinelle sur le 2ᵉ ⇒ son propre secret conservé) ; spawner (deux subscribe pour une orch).
2. **Squelette du plugin `email-bridge`** (manifeste, schéma, capabilities `connectors`, `mcp-tools`, `db-kv`, `notify`, `events`), `MailboxPool` + `MailboxClient` imapflow (IDLE, reconnexion, `lastUid` / UIDVALIDITY). *Tests* : serveur IMAP factice (`hoodiecrow-imap` ou mock d'imapflow) ; reprise après coupure sans doublon ; changement d'UIDVALIDITY.
3. **Filtrage** : port de `_extract_email_address`, `_is_automated_sender`, `_verify_sender_authentication` et du parseur `Authentication-Results`, avec **reprise des cas de test Hermes** (`tests/gateway/test_email_sender_identity.py`, `test_email.py` : guillemets, commentaires, plusieurs clauses SPF, header.d non aligné, U+212A, entrée par partie locale seule). Fail-closed si `authservId` est vide.
4. **Entrant** : mailparser, HTML vers texte, retrait des citations, troncature à 16 KiB, pièces jointes (assainissement, plafonds), dédoublonnage par Message-ID. *Tests* : jeux `.eml` (multipart/alternative, HTML seul, charsets exotiques, pièce jointe malveillante `../../x`, mail en double).
5. **Sortant** : nodemailer, `reply` avec chaîne `References`, `send` restreint à la liste blanche, persistance du mapping des fils. *Tests* : en-têtes générés ; refus d'un destinataire hors liste ; pièce jointe hors workspace refusée.
6. **Approbations** : généralisation `channel_message_id` / `by` ; `sendToOrchChannel` ; routage des réponses via `tryConsumeApprovalReply`. *Tests* : réponse « oui » citée sous l'original ⇒ approuvé ; expéditeur non authentifié ⇒ ignoré ; approbateur hors liste ⇒ ignoré ; réponse tardive ⇒ « déjà traitée ».
7. **Notifications** : `notify?` optionnel du provider et `CompositeNotifier`, avec throttling. *Tests* : rafale ⇒ un seul mail ; `muteUntil`.
8. **OAuth2 (phase 2)** : routes publiques du plugin pour le callback Google, device code Microsoft, stockage KV du refresh token avec rotation, bouton UI « Connecter ». *Tests* : rafraîchissement simulé, rotation persistée, révocation ⇒ statut d'erreur.
9. **Docs** : `docs/plugins.md` / guide opérateur (trouver son authserv-id, créer un mot de passe d'application, alias `+tag`).

## 7. Risques et questions ouvertes

- **Usurpation** : sans `authservId` correct, tout est rejeté. C'est voulu, mais c'est une source de support. Prévoir un outil de diagnostic qui affiche le premier `Authentication-Results` du dernier mail reçu. Le MTA doit retirer les en-têtes entrants qui revendiquent son propre authserv-id (RFC 8601), sans quoi l'épinglage n'est qu'une convention.
- **Injection de prompt** : un email est du contenu externe. La liste blanche réduit le risque, mais un mail transféré peut contenir des instructions hostiles. Marquer clairement la provenance dans l'inbox.
- **Exfiltration** : l'outil `send` est restreint à la liste blanche. Faut-il aussi interdire toute pièce jointe sortante par défaut ?
- **Boîte dédiée obligatoire** : l'agent a un accès IMAP complet et le secret est stocké dans `connectors_json` (SQLite, masqué en lecture API seulement). Chiffrement au repos ? (hors périmètre, commun à tous les connecteurs.)
- **Microsoft 365** : sans OAuth2, pas de support réaliste. Le mode app-only (client credentials + principal de service Exchange) est à valider : c'est le plus simple pour un serveur, sans interaction ni expiration.
- **Google « Testing »** : refresh token valable 7 jours. Documenter « publier l'app en interne (Workspace) » ou utiliser un mot de passe d'application.
- **Transport ssh** : chemins des pièces jointes entrantes et sortantes entre le conteneur et l'hôte Windows (à valider avec `ssh-exec.ts`).
- **Latence** : IDLE donne une livraison quasi instantanée, mais certains serveurs n'ont pas IDLE (repli polling, 30 s par défaut).
- **Volume** : un expéditeur autorisé en boucle avec un répondeur automatique ; l'anti-automate et `Auto-Submitted` couvrent la plupart des cas. Ajouter un rate-limit entrant par expéditeur.
- **Graph / Gmail API natifs** : à reporter. Ils ne seraient utiles que si IMAP/SMTP est désactivé par la politique du tenant (Exchange `ImapEnabled=false`). Utiliser alors le polling delta, pas le webhook.
- Question : faut-il intégrer le connecteur au serveur pour profiter du chemin d'approbation sans plugin ? L'avis ici est non : les généralisations du cœur suffisent et le plugin garde les dépendances hors du serveur.

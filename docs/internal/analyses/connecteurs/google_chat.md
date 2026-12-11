# Connecteur Google Chat : analyse de faisabilité

> Analyse en lecture seule, 2026-12-10. Référence Hermes : `plugins/platforms/google_chat/`
> (branche `main` de NousResearch/hermes-agent). Code swarm-os de référence : `master` @ 36fcef5.

## 1. Résumé

- **Faisable**, sans dépendance native : `@google-cloud/pubsub` (gRPC en JS pur) + `@googleapis/chat` + `google-auth-library`.
- **Effort : M, environ 5 à 7 jours.** Il faut 3 à 4 jours pour un plugin en mode Pub/Sub pull avec texte, fils et outil MCP, puis 2 à 3 jours pour les approbations par cartes v2, le mode HTTP et les petites extensions côté hôte.
- **Recommandation : un plugin officiel** (`examples/plugins/google-chat`, sur le modèle de `slack-bridge`), pas un connecteur intégré. Trois raisons : la plateforme est réservée à Google Workspace, sa configuration GCP est lourde et ses dépendances sont volumineuses.
- **Mode par défaut : Pub/Sub pull.** Il n'a pas besoin d'URL publique, ce qui convient à swarm-os en Docker derrière un NAT. Le mode HTTP endpoint reste une option, branchée sur `/public/plugins/google-chat/…`.
- **Bloquants côté hôte** (à traiter avec les autres plateformes) : il manque un identifiant stable par connexion, nécessaire pour avoir plusieurs connexions du même type. Il faut aussi une méthode d'envoi d'approbation plus riche que `sendToOrchChannel(text)`, et un chemin de notifications système qui ne passe pas uniquement par Discord.

## 2. Fonctionnement dans Hermes

Fichiers lus :
- `plugins/platforms/google_chat/adapter.py` (1 841 l.)
- `cards.py`, `oauth.py` (en-tête), `plugin.yaml`
- `gateway/platforms/api_server.py` (route `POST /api/platforms/{platform}/events`, l. 1458-1500 et 1576)

**Transport entrant, deux modes exclusifs** (`_validate_config`, l. 494) :
- **Pub/Sub pull** : `GOOGLE_CHAT_SUBSCRIPTION_NAME=projects/<p>/subscriptions/<s>`. `pubsub_v1.SubscriberClient.subscribe()` ouvre un *streaming pull* sortant, avec un superviseur à backoff exponentiel et jitter, et une erreur fatale après 10 échecs (`_run_supervisor`, l. 713). Le contrôle de flux vaut par défaut `max_messages=1`. Le type d'événement vient de l'attribut `ce-type` (CloudEvents). Le callback s'exécute sur un thread gRPC et confie le traitement à la boucle asyncio. Il fait toujours un `ack()`, même en cas d'erreur, pour éviter une redistribution sans fin.
- **HTTP callback** : `GOOGLE_CHAT_HTTP_EVENTS_URL`. La passerelle HTTP commune de Hermes (`api_server.py`) reçoit le POST et appelle `adapter.verify_http_event_request(auth_header)`. Cette méthode vérifie l'ID token OIDC Google avec `id_token.verify_oauth2_token`, contrôle l'audience (`GOOGLE_CHAT_HTTP_EVENTS_AUDIENCE`, qui vaut l'URL par défaut) et compare `email` à `GOOGLE_CHAT_HTTP_EVENTS_SERVICE_ACCOUNT_EMAIL`. Le refus est sûr par défaut (*fail-closed*) : un vérificateur qui plante renvoie 401. Vient ensuite `dispatch_http_event(payload)`, qui renvoie toujours `{}` : Hermes ne répond jamais de façon synchrone et passe toujours par l'API REST.
- **Trois formats d'enveloppe** sont acceptés (`_extract_message_payload`, l. 760) :
  - le format *Workspace Add-ons* `{chat:{messagePayload}}` ;
  - le format natif `{type:"MESSAGE", message, space}` ;
  - un format « relay » à plat.

**Authentification** : un compte de service (SA) fourni sous forme de chemin ou de JSON en ligne (`GOOGLE_CHAT_SERVICE_ACCOUNT_JSON`), avec repli sur ADC (`_load_sa_credentials_from`, l. 270). Les portées sont `chat.bot` et `pubsub`. La lib Python `googleapiclient` est synchrone : chaque appel passe par `asyncio.to_thread` avec 3 tentatives sur 429/5xx.

**Messages sortants** : `spaces.messages.create` (`_create_message`). Le texte est découpé à 4 000 caractères (la limite de Chat est 4 096). `format_message` (`cards.py`) convertit le Markdown vers le dialecte Chat : `**x**` devient `*x*`, `[t](u)` devient `<u|t>`, les titres deviennent du gras, et les caractères invisibles sont retirés. Chat n'a pas d'API « en train d'écrire » : Hermes poste une carte « Hermes is thinking… » puis la remplace (patch) par la réponse.

**Fils** :
- Le fil est `message.thread.name` (`spaces/X/threads/Y`), transmis en `thread.name` à la création (voir `_create_kwargs`).
- Une heuristique avec un compteur persistant `_ThreadCountStore` gère les DM. Un message de premier niveau, pour lequel Chat crée un fil automatiquement, reste dans la conversation principale. Une réponse dans un fil existant ouvre un fil latéral.
- En espace de groupe, chaque fil est isolé.
- `_resolve_thread_id` choisit dans cet ordre : `metadata.thread_id`, puis `reply_to`, puis le dernier fil entrant de l'espace.

**Médias** :
- *Entrée* : `media.download` via `attachmentDataRef.resourceName`, avec l'identité du bot. Une protection contre le SSRF n'autorise que des hôtes Google (`_TRUSTED_ATTACHMENT_HOSTS`). Le téléchargement n'a lieu que si l'expéditeur est autorisé.
- *Sortie* : **`media.upload` refuse l'authentification par compte de service.** Hermes impose donc un OAuth par utilisateur (commande `/setup-files` en DM, jetons stockés par e-mail, `oauth.py`). Sans ce jeton, il poste un avis textuel avec le chemin du fichier.
- Pas de vocal natif.

**Liste blanche** : `GOOGLE_CHAT_ALLOWED_USERS` (e-mails) et `GOOGLE_CHAT_ALLOW_ALL_USERS`, appliquées par le runner commun (`authz_mixin`). L'identifiant canonique est l'e-mail de l'expéditeur.

**Autres particularités** :
- Filtre anti-boucle : un message avec `sender.type == "BOT"` est ignoré.
- Déduplication sur `message.name`, car la livraison Pub/Sub est *at-least-once*.
- L'ID du bot est résolu via `members.list` ou l'événement `ADDED_TO_SPACE`, puis mis en cache.
- **Les clics de carte sont acquittés puis ignorés** (« v2 feature, deferred », l. 868). Le `platform_hint` (l. 1803+) demande même au modèle de ne pas générer de boutons. Les boutons de `send_clarify` (action `hermes_clarify`) sont donc postés sans que leur retour soit traité dans le code lu. **Point non confirmé** : un autre module pourrait router ces clics.

**Non confirmé** :
- comportement exact des enveloppes Pub/Sub pour `CARD_CLICKED` ;
- usage réel du format « relay ».

## 3. Équivalent Node.js

| Besoin | Paquet | Remarque |
|---|---|---|
| Auth SA + vérification des jetons entrants | `google-auth-library` | `new GoogleAuth({credentials, scopes:['…/chat.bot']})` ; `OAuth2Client.verifyIdToken({idToken, audience})` |
| API Chat REST | `@googleapis/chat` (sous-paquet léger de `googleapis`) | `chat.spaces.messages.create/patch/get`, `media.download`. Éviter le méta-paquet `googleapis`, qui est très lourd. Alternative : `@google-apps/chat` (client gRPC) |
| Entrée Pub/Sub | `@google-cloud/pubsub` | `subscription.on('message', m => …; m.ack())` en streaming pull sortant. **Aucune URL publique.** `@grpc/grpc-js` est en JS pur, donc sans module natif. Environ 10 à 15 Mo dans `node_modules` |
| Cartes v2 | JSON brut | Pas de SDK nécessaire |

**Connexion sortante ou URL publique : point clé pour swarm-os.**
- **Pub/Sub pull (recommandé)** : seul le flux gRPC sortant vers `pubsub.googleapis.com:443` est nécessaire, ce qui fonctionne derrière un NAT ou en Docker.
  - Coût de mise en place : projet GCP **avec facturation activée**, topic + abonnement pull, rôle `Pub/Sub Publisher` pour `chat-api-push@system.gserviceaccount.com` sur le topic, rôle `Subscriber` pour le compte de service sur l'abonnement.
  - Limite : les réponses sont **asynchrones uniquement** (pas de réponse synchrone, pas de dialogues). Pour mettre à jour une carte, il faut patcher le message entier.
- **HTTP endpoint (option)** : nécessite une URL HTTPS publique (reverse proxy, tunnel). Google documente trois variantes de vérification (page « Verify requests from Chat ») :
  1. Application non add-on avec audience égale à l'URL : ID token OIDC, `email == chat@system.gserviceaccount.com`.
  2. Application non add-on avec audience égale au numéro de projet : JWT auto-signé par `chat@system.gserviceaccount.com`. On le vérifie avec `verifySignedJwtWithCertsAsync` et les certificats `…/x509/chat@system.gserviceaccount.com`.
  3. Application *Workspace add-on* : ID token, `email == service-<n>@gcp-sa-gsuiteaddons.iam.gserviceaccount.com`.

  Le mode HTTP permet de **répondre de façon synchrone à un clic** (`actionResponse: UPDATE_MESSAGE`).
- **Pas de service annexe** (pas de bridge, pas de daemon). Hors du code, il faut un compte **Google Workspace Business ou Enterprise** : la documentation officielle l'impose, et les comptes Gmail grand public ne peuvent pas créer d'application Chat. Il faut aussi configurer l'application dans la console « Google Chat API » du projet (nom, avatar, connexion, visibilité).
- **Limite produit** : dans un espace, l'application ne reçoit que les messages qui la **@mentionnent** (et les commandes slash). Seuls les DM livrent tout. `argumentText` contient le texte sans la mention. Recevoir *tous* les messages d'un espace passe par la Workspace Events API, avec d'autres portées et l'accord d'un administrateur. Hors périmètre ; **non vérifié** en détail.

## 4. Implémentation dans swarm-os

### 4.1 Schéma de connecteur (`manifest.connectors[].schema`)

Le sous-ensemble disponible dans `config-schema.ts` (scalaires à plat, `format:'password'`) suffit :

| Champ | Type | Rôle |
|---|---|---|
| `serviceAccountJson` | string, **password** | JSON de la clé SA collé en ligne. Les retours à la ligne collés dans un `<input>` sont des espaces hors chaînes, et `private_key` contient des `\n` échappés : le JSON reste donc valide. Un chemin vers un fichier sous `/data` est aussi accepté. |
| `inboundMode` | enum `pubsub` \| `http` | `pubsub` par défaut |
| `subscription` | string | `projects/<p>/subscriptions/<s>` (mode pubsub, validé par regex) |
| `space` | string | `spaces/AAAA…` : l'espace lié à ce lead (obligatoire) |
| `httpAudience` | string | Mode http : URL publique complète ou numéro de projet |
| `allowedUsers` | string | E-mails séparés par des virgules |
| `allowedDomains` | string | Domaines Workspace autorisés (optionnel) |
| `allowAllUsers` | boolean | `false` par défaut (refus par défaut) |
| `requireMention` | boolean | Purement informatif dans un espace, car Chat l'impose déjà |

Sans `required` côté schéma, le plugin valide lui-même dans `subscribeOrch` et logge `google_chat.subscribe_skipped`, comme `slack-bridge`.

### 4.2 Provider (`ChannelConnectorProvider`)

**Pool** clé = `client_email` du SA + `subscription` (ou `audience` en HTTP). C'est indispensable : **deux abonnés en streaming pull sur un même abonnement Pub/Sub se partagent les messages en round-robin**. Ouvrir un client par orchestrateur ferait perdre des messages au hasard.

Une entrée de pool contient :
- un `PubSub` + un abonnement ;
- un client Chat authentifié ;
- `routes: Map<space, Set<binding>>` ;
- un dédoublonneur (LRU sur `message.name`) ;
- un compteur de références.

| Méthode | Comportement |
|---|---|
| `subscribeOrch(config, sub)` | Parse/valide la config, construit les credentials, obtient ou crée l'entrée de pool, puis enregistre le binding `{orchId, connectionKey, space, allowlist, sub}`. Au premier binding : `subscription.get()` pour un diagnostic précis (NotFound / PermissionDenied), puis `on('message')` et `on('error')` avec un superviseur à backoff (le client Node reconnecte en partie lui-même). |
| `unsubscribeOrch(orchId)` | Retire tous les bindings de l'orchestrateur. À refcount 0 : `subscription.close()`, `pubsub.close()`. |
| `stopAll()` | Ferme toutes les entrées de pool. |

**Traitement d'un message entrant** :
1. `ack()` d'abord, comme Hermes.
2. Parser les deux formats (natif et add-on).
3. Écarter `sender.type==='BOT'`.
4. Dédupliquer.
5. Router par `space.name`.
6. Appliquer l'allowlist (e-mail ou domaine). Un expéditeur refusé est ignoré, avec un log de debug.
7. Appeler `sub.pushToLeadInbox(argumentText, …)` avec :
   - `from: 'gchat:<email>'` ;
   - `sourceKind: 'google_chat'` ;
   - `sourceMessageId: message.name` ;
   - `threadId: thread.name` ;
   - `threadName` : absent, car les fils Chat n'ont pas de nom (éventuellement les 40 premiers caractères).

**Mode HTTP** : capacité `http-public`, route `POST /public/plugins/google-chat/events/:poolKey`. Les étapes : vérifier le Bearer (variante 1 ou 2 selon `httpAudience` : URL contre numéro), refuser par défaut avec 401, puis suivre le même pipeline. `main.ts` monte cette zone **avant** l'authentification et **après** le bootGate : pendant l'auto-resume, Google recevra des 503. Chat ne réessaie pas toujours, ce qui peut faire perdre des messages au démarrage (**à vérifier**).

### 4.3 Chemin sortant : outils MCP

Les outils de plugin sont qualifiés `<plugin>.<tool>` (`mcp-registry.ts:80`). Avec un plugin nommé `google-chat` :

- **`google-chat.send_message`** : `{ text (≤ 4000, découpé), thread_id?, connection? }`, lead uniquement. Il appelle `messages.create`, avec `thread.name` et `messageReplyOption=REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD` si `thread_id` est fourni. Le Markdown est converti (portage de `format_message`).
- **`google-chat.create_thread`** : `{ text, thread_key }`. Crée un fil via `thread.threadKey`, une clé définie par l'application, ce qui le rend idempotent.
- **`google-chat.update_message`** (optionnel) : `messages.patch`, utile pour un statut de progression. C'est l'équivalent du marqueur « thinking » de Hermes, sans le reproduire en MVP.
- **Pas d'équivalent à `add_reaction`** au MVP. L'API `spaces.messages.reactions` exige une **authentification utilisateur** (non confirmé pour l'authentification application).

### 4.4 Notifications système

Aujourd'hui, `Spawner.notifierFor` (`spawner/index.ts:492`) ne fabrique qu'un `DiscordWebhookNotifier` depuis `webhookUrl`. Deux pistes :
- **(a) Rapide** : un `GoogleChatWebhookNotifier` intégré, à partir d'un champ `webhookUrl` d'un **webhook entrant d'espace Chat**. C'est un POST JSON `{text}` ou `{cardsV2}` vers `https://chat.googleapis.com/v1/spaces/…/messages?key=…&token=…`. L'URL contient un secret, donc champ password. Aucun projet GCP n'est requis, mais un compte Workspace l'est. Environ 0,5 jour.
- **(b) Générique (recommandé, partagé avec Slack et les autres)** : une méthode optionnelle `notifyOrch?(orchId, input: NotificationInput)` sur `ChannelConnectorProvider`. `notifierFor` composerait le webhook Discord et les providers qui l'exposent. Ne pas oublier de la relayer dans le provider protégé reconstruit dans `plugins/api.ts` (piège signalé dans `api-types.ts:278`).

### 4.5 Approbations (humain dans la boucle)

**Le point fort de Chat : les cartes v2 à boutons**, impossibles avec un webhook Discord. Proposition :

1. **Envoi** : `approvals/discord-notify.ts` appelle `provider.sendToOrchChannel(orch.id, text)`, qui ne transmet que du texte. Il faut ajouter un point d'extension optionnel :

   ```ts
   sendApprovalToOrchChannel?(
     orchId: string,
     a: { approvalId: string; title: string; summary: string },
   ): Promise<{ messageId: string } | null>
   ```

   Le provider poste une carte avec trois boutons (`Approuver`, `Toujours`, `Refuser`). Chaque bouton porte `onClick.action.function = 'swarm_approval'` et `parameters: [{key:'decision', value:'approve'|'always'|'deny'}]`. Le `messageId` retourné est `spaces/X/messages/Y`. Il est stocké via `store.setDiscordMessageId`, dont la colonne `discord_message_id` est mal nommée mais générique en pratique. À renommer à terme en `channel_message_id`.
2. **Clic** (événement `CARD_CLICKED`, reçu en Pub/Sub comme en HTTP ; **la livraison des clics via Pub/Sub est à valider par un spike**) :
   - vérifier l'allowlist sur `event.user.email` ;
   - traduire la décision en emoji (`approve` vers ✅, `always` vers ♾, `deny` vers ❌) ;
   - appeler **`sub.tryConsumeApprovalReaction({ messageId: event.message.name, emoji, reactor: 'gchat:'+email })`**.

   Le résolveur P5 existant (`approvals/reaction.ts`) est réutilisé tel quel, sans nouveau code côté hôte, et son idempotence (« le premier clic gagne ») s'applique. Ensuite, la carte est mise à jour pour afficher « Approuvé par X » : en HTTP par une réponse synchrone `UPDATE_MESSAGE`, en Pub/Sub par `messages.patch` (avec `updateMask=cardsV2`).
3. **Réponse texte** : Chat n'a pas le `reference.messageId` de Discord. On poste donc la carte **dans son propre fil** (`threadKey = approval-<id>`). Un message humain dans ce fil appelle `tryConsumeApprovalReply({ referenceMessageId: <name de la carte>, content, author })`. Le provider garde pour cela une table `thread.name → message de la carte`.

### 4.6 Fils, pièces jointes, sécurité

- **Fils** : décrits aux §4.2 et §4.3. Reprendre la règle DM de Hermes est optionnel. Au MVP, on transmet toujours `thread.name` au lead, qui décide de répondre ou non dans le fil.
- **Pièces jointes entrantes** :
  - ne télécharger que si l'expéditeur est autorisé ;
  - `media.download` avec l'identité du bot, plafond de taille ;
  - liste blanche des hôtes Google (protection SSRF, comme Hermes) ;
  - fichier stocké sous `/data/plugins/google-chat/…`, son chemin ajouté au texte de l'inbox.

  Optionnel au MVP : par défaut, on indique seulement `[pièce jointe : nom, type MIME]`.
- **Pièces jointes sortantes** : **hors MVP**, car `media.upload` exige l'OAuth utilisateur. Il faudrait un flux OAuth complet (client OAuth, consentement, stockage chiffré des jetons de rafraîchissement). Alternative : un lien vers un fichier servi par swarm-os.
- **Sécurité** :
  - allowlist refusée par défaut (vide et `allowAllUsers=false` : tout le monde est refusé) ;
  - vérification du jeton en mode HTTP (3 variantes) ; ne jamais logger le JSON du SA ;
  - rédaction des chemins `projects/…/subscriptions/…` et des e-mails de SA dans les logs, comme le fait Hermes ;
  - protection SSRF sur les téléchargements ;
  - filtre anti-boucle `sender.type==='BOT'`.

## 5. Plusieurs connexions du même type par rôle

Impacts **côté hôte**, partagés avec les autres plateformes :
1. **Identité de connexion** : `ChannelConnectorProvider.unsubscribeOrch(orchId)` et `slack-bridge` raisonnent « une liaison par orchestrateur ». `slack-bridge.subscribeOrch` commence même par `unsubscribeOrch(orchId)` et écraserait donc la connexion précédente. Il faut un champ `id` stable sur `GenericConnector`, transmis dans `sub` (par exemple `sub.connectionId`), et des providers qui indexent par `(orchId, connectionId)`.
2. **Masquage des mots de passe** : `parseConnectors` (`routes/roles.ts:500`) prend le **premier** connecteur précédent du même type (`previous.find(p.type === c.type)`). Avec deux connecteurs `google_chat`, le sentinel `•••` de la deuxième connexion **réinjecterait la clé SA de la première**. Il faut apparier par `id`, ou à défaut par index.
3. **Reconnexion différée** : `retroWireConnectorType` (`spawner/index.ts:463`) fait `find` et ne branche que la **première** connexion du type. Il faut un `filter`.
4. **Approbations** : `notifyApprovalRequested` boucle sur les connecteurs et s'arrête au premier envoi réussi. Avec plusieurs espaces, il faut définir un ordre explicite, par exemple un drapeau `approvals: true` sur une seule connexion.
5. **Outil MCP** : `send_message` doit accepter `connection` (id ou libellé). Sans ce paramètre, il cible la connexion par défaut, la première. Le message entrant doit dire au lead de quelle connexion il vient, par exemple `from: 'gchat[<label>]:<email>'`.

Impacts **propres à Google Chat** :
- Une application Chat correspond à un projet GCP et à une identité de bot. Deux connexions qui utilisent la même application dans deux espaces partagent le **même abonnement**. Le pool (§4.2) doit les fusionner et router par `space` ; ouvrir deux clients ferait perdre des messages.
- Deux connexions identiques (même application, même espace) sur deux orchestrateurs : chaque message serait distribué aux deux, comme pour un canal Discord partagé. À signaler dans l'interface.
- En mode HTTP, chaque application a sa propre URL : le chemin `/events/:poolKey` et une audience par application.

## 6. Plan d'implémentation

**Étape 0 : prérequis hôte communs** (1 à 1,5 j, à mutualiser avec Slack et les autres)
- `id` sur `GenericConnector` (migration douce : génération à la lecture si absent) et `sub.connectionId`.
- Appariement des secrets par `id` dans `parseConnectors`/`mergeConfigForWrite`, et `filter` dans `retroWireConnectorType`.
- Méthodes optionnelles `sendApprovalToOrchChannel` et `notifyOrch`, relayées dans `plugins/api.ts`.
- Tests :
  - `routes/roles.test` : deux connecteurs du même type gardent chacun leur secret ;
  - `connector-registry.test` : reconnexion différée de N connexions ;
  - `connector-send-seam.test` : relais des nouvelles méthodes.

**Étape 1 : plugin, Pub/Sub et texte** (2 j)
- `examples/plugins/google-chat/` : `plugin.json` (capacités `connectors`, `mcp-tools`, `messaging`, `http-public` en option), parseur d'enveloppe, pool, allowlist, `send_message`, `create_thread`, `format_message`.
- Tests avec `vitest` et des faux clients `PubSub`/`chat` injectés :
  - parsing des formats natif et add-on ;
  - filtre BOT ;
  - déduplication ;
  - routage par espace ;
  - allowlist refusée par défaut ;
  - un seul abonné par abonnement partagé ;
  - refcount et fermeture ;
  - découpage à 4 000 caractères ;
  - conversion Markdown (cas de `cards.py`).

**Étape 2 : approbations par cartes** (1 à 1,5 j)
- Construction de la carte, gestion de `CARD_CLICKED`, appel de `tryConsumeApprovalReaction`, patch de la carte, réponse dans le fil vers `tryConsumeApprovalReply`.
- Tests :
  - une carte donne un `messageId` persisté ;
  - un clic depuis un e-mail non autorisé est ignoré ;
  - deuxième clic : `already_resolved` ;
  - fil d'approbation, réponse « oui », décision prise.

**Étape 3 : mode HTTP** (1 j)
- Route publique, les trois variantes de vérification, réponse synchrone `UPDATE_MESSAGE` au clic.
- Tests :
  - jeton absent, invalide, mauvaise audience ou mauvais e-mail : 401 ;
  - le vérificateur lève une exception : 401 ;
  - jeton valide : envoi vers l'inbox.

**Étape 4 : notifications et documentation** (0,5 à 1 j)
- `notifyOrch` (ou le notifier par webhook entrant).
- Guide de configuration GCP dans `docs/plugins.md` : APIs Chat et Pub/Sub, topic et abonnement, rôles IAM, configuration de l'application Chat, visibilité.
- Spike manuel sur un vrai tenant Workspace.

## 7. Risques et questions ouvertes

- **Accès Workspace** : sans tenant Business ou Enterprise, il est impossible de tester de bout en bout. Prévoir un tenant de test, et vérifier si un compte Workspace d'essai suffit.
- **Facturation GCP obligatoire** pour Pub/Sub. Le coût est négligeable à ce volume, mais c'est une friction pour l'utilisateur.
- **Mentions** : dans un espace, seuls les messages qui @mentionnent le bot arrivent. Le résultat est différent de Discord et Slack, et il faut l'expliquer dans l'interface. Les DM ne sont pas concernés.
- **Clics de carte via Pub/Sub** : non démontré par Hermes, qui les ignore. Faire un spike avant de s'engager sur l'étape 2. Repli : approbation par réponse dans le fil.
- **Fichiers sortants** : bloqués sans OAuth utilisateur. Faut-il un flux OAuth complet, ce qui apporte du stockage de jetons et une surface de sécurité supplémentaire ?
- **Quotas de l'API Chat** : de l'ordre de 1 écriture/s par espace (**à vérifier**). Prévoir une file d'envoi par espace et une relance sur 429.
- **Taille des dépendances** : `@google-cloud/pubsub` avec grpc-js et protobufjs. C'est acceptable dans un plugin installé à la demande, moins dans l'image de base. C'est un argument de plus pour le plugin.
- **Format des événements** : les applications « Workspace add-on » récentes et les applications Chat classiques n'ont ni la même enveloppe ni le même e-mail de jeton. Il faut gérer les deux, comme Hermes.
- **Une seule identité de bot par projet GCP** : pour avoir plusieurs bots distincts, il faut plusieurs projets.
- **Messages perdus pendant le démarrage** (mode HTTP, 503 du bootGate). Le mode Pub/Sub n'a pas ce problème, car les messages restent dans l'abonnement jusqu'à l'ack : c'est un argument de plus pour en faire le défaut.

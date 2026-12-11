# Connecteur SMS (Twilio) — analyse de faisabilité

> Analyse en lecture seule (décembre 2026). Référence : Hermes Agent `plugins/platforms/sms/`.

## 1. Résumé

- **Faisable** sans dépendance native : API REST Twilio (Basic auth + `fetch`) et vérification du
  webhook en une quinzaine de lignes de `crypto` (HMAC-SHA1).
- **Effort : M, environ 4 à 6 jours** : 3 à 4 j de plugin (webhook + polling, approbations, segments,
  tests) et 1 à 2 j de correctifs du cœur, communs à toutes les plateformes. Délai externe en plus :
  l'enregistrement A2P 10DLC (US) prend de quelques jours à quelques semaines.
- **Recommandation : un plugin** `sms-bridge` (modèle `examples/plugins/slack-bridge`), pas un
  connecteur intégré : payant au segment, réglementé, lié à un fournisseur. L'API plugin couvre
  presque tout (`connectors`, `mcp-tools`, `http-public`, `storage.kv`, `events`, `schedule`).
- **Écart avec Hermes : entrant par polling de l'API Messages par défaut** (aucune URL publique, adapté
  à Docker derrière un NAT). Le webhook signé reste une option.

## 2. Fonctionnement dans Hermes

Fichiers lus : `plugins/platforms/sms/adapter.py` (362 l.), `plugin.yaml`, `gateway_env.py`,
`__init__.py`, `gateway/platforms/shared_ingress.py` (en-tête), et la page de documentation
`hermesagent.com/docs/user-guide/messaging/sms`.

- **Fournisseur : Twilio uniquement** (`label: SMS (Twilio)`). Le dépôt ne contient aucun adaptateur
  SMS Telnyx, Vonage, Plivo ou AWS : `plugin-catalog/telnyx-provider.yaml` est un fournisseur
  d'inférence, pas de messagerie. Les identifiants sont partagés avec la compétence « telephony ».
- **Transport sortant** : `POST https://api.twilio.com/2010-04-01/Accounts/{SID}/Messages.json` en
  formulaire (`From`, `To`, `Body`) avec Basic auth `SID:AuthToken`, via `aiohttp`. Le SDK `twilio`
  n'est pas utilisé.
- **Transport entrant** : un serveur `aiohttp` écoute `POST /webhooks/twilio` (port 8080 sur
  127.0.0.1 par défaut) et répond toujours par un TwiML vide. Les réponses de l'agent repartent par
  l'API REST, jamais par TwiML. Aucun mode polling. La doc conseille cloudflared ou ngrok pour
  exposer le port.
- **Signature** : l'en-tête `X-Twilio-Signature` est vérifié par
  `HMAC-SHA1(authToken, URL + concat(clé+valeur des paramètres triés))` en base64, comparé en temps
  constant. `SMS_WEBHOOK_URL` est **obligatoire** : c'est l'URL publique exacte saisie dans la console
  Twilio, et l'adaptateur refuse de démarrer sans elle. Il essaie aussi la variante de l'URL avec ou
  sans le port par défaut (`_port_variant_url`). Un jeton vide fait échouer la vérification (fail
  closed). `SMS_INSECURE_NO_SIGNATURE=true` désactive la vérification, pour le développement seulement.
- **Durcissement** : corps limité à 64 Kio (413), déduplication par `MessageSid` pendant 24 h (la
  signature n'a pas de nonce : un rejeu n'est détecté que par le SID), anti-écho sur le propre
  numéro, numéros masqués (`redact_phone`), traitement asynchrone (Twilio attend une réponse rapide).
- **Sessions, médias** : une session par numéro entrant (`chat_id = From`), pas de fil. Texte seul :
  `NumMedia` et `MediaUrlN` (MMS) sont ignorés, pas de vocal.
- **Mise en forme** : Markdown retiré, invite système « plain text, ~1600 characters »,
  `MAX_SMS_LENGTH = 1600` (environ 10 segments) puis découpage (`send_chunks`). **Hermes ne calcule
  ni les segments ni l'encodage GSM-7 / UCS-2.**
- **Liste blanche** : `SMS_ALLOWED_USERS` (E.164 séparés par des virgules). Tout est refusé par
  défaut. `SMS_ALLOW_ALL_USERS` est déconseillé. Le flag `allowlist_suppresses_pairing: True` indique
  qu'il existe un mécanisme d'appairage ailleurs dans le cœur, que je n'ai pas vérifié.
- **Plusieurs profils** : un profil secondaire ne lie pas son propre port. Il est servi derrière
  `/p/<profil>/webhooks/twilio` sur l'écouteur du profil par défaut (`shared_ingress.py`), chacun
  vérifié avec son propre secret. Un seul `TWILIO_PHONE_NUMBER` par profil.
- **Non couvert par Hermes** : coût, A2P 10DLC, MMS, approbations par SMS, plusieurs numéros par
  profil.

## 3. Équivalent Node.js

| Besoin | Option retenue | Alternative |
|---|---|---|
| Envoi | `fetch` + Basic auth (aucune dépendance) | SDK `twilio` (npm, pur JS, lourd) |
| Signature du webhook | `crypto.createHmac('sha1', …)` + `timingSafeEqual` | `twilio.validateRequest()` |
| Entrant sans URL publique | **polling** de `GET …/Messages.json?To={num}&DateSent>=…` | AWS End User Messaging SMS → SNS → SQS (long-poll) |
| Entrant avec URL publique | route publique `/public/plugins/sms-bridge/twilio` | tunnel Cloudflare, ngrok, Tailscale Funnel |

- **Polling (défaut proposé)** : toutes les 5 à 15 s, lecture des messages du numéro (filtre `To` et
  `DateSent>=` au jour près, puis filtre client sur `direction=inbound`). Déduplication par SID, repère
  haut persisté dans `storage.kv` (pas de rejeu après redémarrage), messages antérieurs à
  l'abonnement ignorés. Lectures d'API non facturées, latence sans importance pour du SMS.
  - Sécurité : aucune requête entrante, donc rien à usurper. Une **API Key** Twilio (`SK…`),
    révocable, suffit à la place de l'Auth Token principal.
  - À confirmer : sans URL « A message comes in » sur le numéro, Twilio journalise bien le message.
- **Webhook (option)** : Twilio poste du `x-www-form-urlencoded`. Le `express.json` global
  (`http/main.ts:179`) ignore ce type, donc `req.rawBody` est indéfini et le flux intact. Le plugin
  le lit lui-même (`URLSearchParams`, 64 Kio max). La signature porte sur l'URL et les paramètres
  triés, pas sur les octets bruts.
  - **L'URL signée est l'URL publique saisie dans Twilio**, pas celle vue derrière le proxy. Il faut un
    champ `publicWebhookUrl` explicite (comme `SMS_WEBHOOK_URL` dans Hermes).
  - La route publique est montée **après le bootGate** (`main.ts:331-353`) : 503 pendant
    l'auto-resume. Twilio ne réessaie pas (seulement une « Fallback URL »), donc il faut un
    **rattrapage par polling** au démarrage, même en mode webhook.
  - Répondre `<Response/>` immédiatement (Twilio coupe à 15 s), puis traiter.
- **Aucun service annexe** ni daemon, aucune dépendance native : fonctionne tel quel dans Docker.

## 4. Implémentation dans swarm-os

### 4.1 Schéma de config du connecteur `sms`

`PluginConfigSchema` n'accepte que des scalaires plats (`config-schema.ts`), donc les listes sont des
chaînes séparées par des virgules.

| Champ | Type | Rôle |
|---|---|---|
| `accountSid` | string, requis | `AC…` |
| `authToken` | password | Requis en mode webhook (clé HMAC). Optionnel si une API Key est fournie |
| `apiKeySid` / `apiKeySecret` | string / password | REST (envoi, polling), recommandé |
| `fromNumber` | string, requis | E.164, ou `messagingServiceSid` en option |
| `allowedNumbers` | string, requis | E.164 séparés par des virgules. **Vide = rien n'est accepté** |
| `operatorNumber` | string | Destination des approbations et notifications (par défaut, le premier autorisé) |
| `inboundMode` | enum `polling` \| `webhook` | Défaut `polling` |
| `pollIntervalSec` | number | Défaut 10 (minimum 3) |
| `publicWebhookUrl` | string | Requis si `webhook` : URL exacte saisie dans la console Twilio |
| `maxSegments` | number | Défaut 4. Au-delà, le texte est tronqué avec « … » et l'outil le signale |
| `gsmFold` | boolean | Remplace les caractères hors GSM-7 (ê, ç, â, emoji, guillemets typographiques) pour rester en 160/153 |
| `notifyEvents` | enum `none` \| `critical` \| `all` | Notifications système par SMS (défaut `critical`) |
| `approvals` | boolean | Défaut `true` |

Validation propre au plugin : format E.164 (`^\+[1-9]\d{6,14}$`), et `publicWebhookUrl` en `https:`.

### 4.2 Provider (`subscribeOrch` / `unsubscribeOrch` / `stopAll`)

- **Pool par `(accountSid, fromNumber)`** : un client REST et un poller (ou une entrée de routage
  webhook) partagés par tous les orchestrateurs et rôles sur ce numéro. Libéré au départ du dernier
  abonné (`unsubscribeOrch`), `stopAll` vide tout.
- **Webhook** : une seule route publique, routage par `AccountSid` puis `To`, signature vérifiée avec
  l'`authToken` **de cette ligne**, puis liste blanche (`From`), anti-écho, déduplication par SID.
- **Entrant** : `sub.pushToLeadInbox(text, { from: 'sms:+1514…', sourceKind: 'sms',
  sourceMessageId: SID })`, sans `threadId`. `pushToLeadInbox` réveille déjà le lead.
- **Plusieurs orchestrateurs sur un numéro** (plusieurs équipes d'un même rôle) : le SMS n'a pas de
  salon. En sortie, préfixer par `[nom-equipe]` dès qu'il y a plus d'un abonné. En entrée, router
  `@equipe texte` vers l'équipe nommée, sinon vers la dernière équipe qui a écrit à ce numéro
  (conversation « collante »), sinon diffuser à tous.

### 4.3 Chemin sortant (MCP)

- `sms-bridge.send` (lead seulement) : `{ text, to? }`. `to` vaut par défaut le dernier expéditeur,
  sinon `operatorNumber`, et **doit figurer dans `allowedNumbers`** (jamais de numéro arbitraire :
  coût, abus). L'outil retire le Markdown, applique `gsmFold` puis `maxSegments`, et renvoie
  `{ ok, sid, segments, encoding: 'GSM-7'|'UCS-2', truncated }` : le lead voit le coût.
- Erreurs Twilio remontées telles quelles, avec deux cas traités à part : **21610** (destinataire
  désabonné par STOP → alerte `api.notify.custom`) et **30034** (10DLC non enregistré, à confirmer).

### 4.4 Segmentation et coût

- **GSM-7** : 160 caractères pour un SMS seul, **153 par segment** dès qu'il y a concaténation. Les
  caractères étendus (`^ { } [ ] ~ \ | €`) comptent double.
- **UCS-2** : un seul caractère hors GSM-7 suffit à basculer : emoji, `ê`, `â`, `î`, `ô`, `û`, `ç`
  minuscule, `œ`, guillemets typographiques. On passe alors à **70 caractères, puis 67 par segment**.
  C'est le cas courant en français québécois. `é`, `è`, `à`, `ù` et `É` sont bien dans GSM-7.
- **Tarifs Twilio** (novembre 2026, USD, par segment) :

  | Poste | Montant |
  |---|---|
  | SMS sortant, US et Canada | 0,0083 $ |
  | SMS entrant, US et Canada | 0,0083 $ |
  | Frais opérateur, Canada sortant | 0,0064 à 0,0087 $ (Bell 0,0087, Rogers 0,0084, Telus 0,0073) |
  | Frais opérateur, US sortant | 0,0035 à 0,005 $ |
  | Numéro local (location mensuelle) | 1,15 $ |
  | Numéro sans frais (location mensuelle) | 2,15 $ |
  | Message en échec | 0,001 $ |

- **Exemple** : la carte d'approbation actuelle (`buildApprovalText`) fait environ 300 caractères
  avec 🔐, ✅ et ❌. En UCS-2, cela donne 5 segments, soit environ 0,08 $ par approbation vers Bell.
  Une fois nettoyée, elle tient en environ 140 caractères GSM-7, soit 1 segment et environ 0,017 $.
  Un lead bavard (10 réponses de 600 caractères par jour) coûte 1 à 3 $ par mois et par équipe.
- **À prévoir dans le plugin** : un compteur de segments par jour dans `storage.kv`, avec un plafond
  quotidien configurable qui coupe l'envoi au-delà.

### 4.5 Conformité (A2P 10DLC, Canada)

- **Envoi vers des destinataires US depuis un numéro long US (10DLC)** : l'enregistrement A2P 10DLC
  est **obligatoire** pour tout trafic applicatif, particuliers compris (doc Twilio).
  - Il faut une marque et une campagne vérifiée manuellement.
  - « Sole Proprietor » ne demande pas de numéro fiscal et est ouvert aux US et au Canada. Il permet
    une seule campagne et environ 1 000 segments par jour chez T-Mobile.
  - « Low-Volume Standard » et « Standard » exigent un numéro fiscal (le NE canadien est accepté).
  - Frais **non confirmés** (la page de tarifs ne les donne pas) : de mémoire, une marque coûte
    4 à 44 $ une fois, la vérification d'une campagne 15 $, puis 1,50 à 10 $ par mois. Le trafic non
    enregistré paie des frais opérateur majorés ou est bloqué.
- **Alternative US** : un numéro sans frais avec « Toll-Free Verification » (hors 10DLC). C'est
  souvent plus simple pour un usage opérateur unique.
- **Canada vers Canada** (numéro canadien, opérateur canadien) : la page de tarifs ne mentionne
  aucun enregistrement, et 10DLC est un régime US. **À confirmer** : le traitement par Twilio d'un
  numéro canadien qui écrit à un destinataire US.
- **Compte d'essai** : envoi vers des numéros vérifiés seulement, avec préfixe « Sent from your Twilio
  trial account ». Suffisant pour un prototype à un seul opérateur.
- **Désabonnement** : `STOP`, `ARRET`, etc. sont interceptés par Twilio (Advanced Opt-Out) et bloquent
  tout envoi ultérieur. **Ne jamais proposer « STOP » comme refus.** `NON` n'est pas un mot-clé.
- Cas d'usage déclaré : notifications à un opérateur consentant (campagne « Account Notification »
  ou « Low Volume Mixed »), pas de marketing.

### 4.6 Notifications système

Le notifier intégré par rôle ne sait parler qu'à un webhook Discord. Le plugin s'abonne donc à
`api.events.on(...)`, filtre sur ses orchestrateurs et envoie à `operatorNumber`, avec un anti-rafale
(par exemple une notification par équipe toutes les 5 minutes). **Vérifié** : `session.waiting` et
`orchestrator.ended` sont des types du `Notifier` et ne figurent pas dans `SwarmEventKind`
(`events.ts`). Il faut les dériver :
- `critical` : `orchestrator.destroyed`, `session.exited`, `session.budget_exceeded` ;
- `all` : ajoute `session.status_changed` vers l'état d'attente. Ce niveau génère beaucoup de SMS.

Sinon, il faudrait une petite évolution du cœur : exposer `NotificationInput` aux plugins.

### 4.7 Approbations par réponse « OUI / NON »

Le SMS n'a **ni réponse-citation ni réaction**. On reste pourtant sur le contrat existant, sans
toucher au cœur :
1. `sendToOrchChannel(orchId, text)` envoie la carte au(x) `operatorNumber` et renvoie le SID Twilio
   comme `messageId`. `notifyApprovalRequested` le persiste (`setDiscordMessageId`).
2. Le plugin ajoute un **code court** (par exemple `A7K`) au texte et garde la correspondance
   `(orch, numéro, code) → SID` dans `storage.kv`, pour survivre à un redémarrage.
3. Sur un SMS entrant `OUI A7K`, `NON A7K`, ou `OUI`/`NON` nu (accepté **seulement si une seule
   approbation est en attente** pour ce numéro), le plugin appelle
   `sub.tryConsumeApprovalReply({ referenceMessageId: SID, content, author: 'sms:+1…' })`.
   `parseApprovalDecision` (`decision.ts`) connaît déjà `oui`, `non` et « ne plus demander ». Si la
   réponse est consommée, la `confirmation` repart par SMS ; sinon le message va au lead.
4. Sur `approval.resolved` (décision prise sur le web ou la console), le plugin purge le code.

**Points du cœur à régler** :
- `buildApprovalText` produit du Markdown, des emoji et « Réponds **à ce message** » : le réécrire
  dans le plugin est fragile. Mieux vaut un 3ᵉ argument optionnel structuré à `sendToOrchChannel`
  (`{ kind: 'approval', approvalId, orchName, sessionName, summary }`).
- `notifyApprovalRequested` **essaie les connecteurs plugin avant le bot Discord intégré** et
  s'arrête au premier succès : un connecteur SMS ajouté à un rôle Discord **détournerait toutes les
  approbations vers le SMS**. Il faut diffuser à tous (le store gère `already_resolved`) ou un ordre
  de priorité configurable.
- **Sécurité** : l'usurpation d'expéditeur SMS est rare mais possible. Le code court sert de nonce ;
  un `approvalPin` optionnel est envisageable pour les rôles sensibles.

### 4.8 Pièces jointes et sécurité

- **MMS** : en v1, simple mention `[N pièce(s) jointe(s) MMS ignorée(s)]` dans la boîte. Plus tard,
  téléchargement de `MediaUrlN` (Basic auth si activé sur le compte). US et Canada seulement, 0,022 $.
- **Liste blanche fail-closed** : `allowedNumbers` vide → pas d'abonnement (journalisé). Expéditeur
  normalisé en E.164 avant comparaison.
- **Webhook** : signature obligatoire. Une éventuelle option « insecure » passerait par une variable
  d'environnement serveur, jamais par l'UI. 64 Kio max, déduplication par SID (24 h), anti-écho.
- **Journaux** : numéros masqués (`+1514***1234`), texte jamais journalisé.

## 5. Plusieurs connexions du même type par rôle

Exemples de cas : un numéro US et un numéro canadien, ou deux comptes Twilio (client et interne).

**Constats dans le cœur actuel**, communs à toutes les plateformes :
- Ni `subscribeOrch` ni `unsubscribeOrch(orchId)` ne reçoivent d'identifiant de connecteur : le
  provider tient une **liste** d'abonnements par orchestrateur. Il ne doit pas appeler
  `unsubscribeOrch` au début de `subscribeOrch` (comme `slack-bridge/index.js:71`), ce qui écrase la
  connexion précédente.
- `retroWireConnectorType` (`spawner/index.ts:463`) utilise `find` : **seul le premier** connecteur
  du type est câblé à chaud. Il faut un `filter`.
- La préservation des mots de passe masqués (`routes/roles.ts:500`) prend le **premier** connecteur
  précédent du même type : le second hériterait du jeton du premier. Il faut un `id` stable.
- L'UI (`RolesPage.tsx:1816`) indexe ses brouillons par `type`, donc une seule instance par type.

**Spécifique au SMS** :
- Clé d'abonnement `(accountSid, fromNumber)`. Deux connecteurs du même rôle sur le même numéro
  doivent être refusés, ou fusionnés par union des listes blanches.
- `sms-bridge.send` reçoit un paramètre `from?` (ou `connection?`) pour choisir la ligne, avec par
  défaut la ligne par laquelle le dernier message entrant est arrivé.
- Approbations sur une seule ligne (`approvals: true`), sinon la carte est payée en double. Plafonds
  de coût tenus par ligne.

## 6. Plan d'implémentation

1. **Cœur (commun, 1 à 2 j)** : `id` stable par connecteur passé à `subscribeOrch`
   (`sub.connectorId`), `retroWire` avec `filter`, mots de passe préservés par `id`, UI multi-instances,
   politique de diffusion de `sendToOrchChannel`, contexte structuré pour les approbations.
2. **Plugin `sms-bridge`, socle (1 j)** : manifeste (`connectors`, `mcp-tools`, `messaging`,
   `http-public`, `storage`), client REST `fetch`, segments GSM-7 / UCS-2, `gsmFold`,
   `sms-bridge.send`, liste blanche.
3. **Entrant en polling (0,5 à 1 j)** : poller par ligne, repère haut persistant, déduplication.
4. **Entrant en webhook (0,5 à 1 j)** : route publique, formulaire, signature (variantes de port),
   routage `AccountSid`/`To`, rattrapage par polling au démarrage.
5. **Approbations et notifications (1 j)** : codes courts, `sendToOrchChannel`,
   `tryConsumeApprovalReply`, `events.on`, anti-rafale, plafond quotidien.
6. **Documentation** : `docs/plugins.md`, guide Twilio (numéro, 10DLC ou Toll-Free Verification).

**Tests (vitest)** :
- signature : vecteur officiel Twilio, variantes `:443`, jeton vide et paramètre altéré refusés ;
- segments : 160/161 et 153/154 (GSM-7), étendus comptés double, `ê`/emoji → 70/67, `gsmFold`,
  troncature à `maxSegments` ;
- liste blanche : vide → aucun abonnement, numéro non autorisé ignoré, normalisation E.164 ;
- polling (`fetch` simulé) : repère haut, pas de rejeu après redémarrage, déduplication par SID ;
- webhook : 403 sans signature, 413 au-delà de 64 Kio, anti-écho, TwiML vide immédiat ;
- approbations : `OUI` nu avec un seul en attente, plusieurs sans code (→ boîte), code correct,
  `already_resolved`, réponse non reconnue (→ boîte) ;
- pluralité : deux lignes par orchestrateur, désabonnement partiel, deux orchestrateurs sur un numéro
  (préfixe et `@equipe`), préservation des mots de passe par `id` (test de route).

## 7. Risques et questions ouvertes

- **Coût et dérive** : un lead en boucle peut envoyer des centaines de segments. Le plafond quotidien
  et le retour `segments` sont indispensables.
- **Délai réglementaire** : la validation 10DLC peut prendre des semaines et être refusée. Documenter
  les deux voies (10DLC ou numéro sans frais vérifié).
- **Webhook** : Twilio ne réessaie pas et le bootGate renvoie 503, d'où le rattrapage par polling.
- **STOP** : un opérateur qui tape « STOP » se coupe lui-même du service (erreur 21610).
- **Questions à confirmer** :
  - frais 10DLC exacts ;
  - traitement d'un numéro canadien qui écrit vers les US ;
  - comportement de Twilio sans URL entrante sur le numéro (polling pur) ;
  - mécanisme d'appairage de Hermes (`allowlist_suppresses_pairing`), non lu.
- **Autres fournisseurs** (hors du périmètre Hermes) :
  - **Telnyx** : webhook signé Ed25519, tarifs plus bas ;
  - **AWS End User Messaging** : entrant via SNS puis SQS, donc **sans URL publique** ;
  - passerelle Android (SIM personnelle) : évite la réglementation A2P, mais sa conformité aux
    conditions d'utilisation est douteuse.

  Concevoir le plugin avec une interface `SmsProvider` (`send`, `pollInbound`, `verifyWebhook`)
  permettrait de les ajouter sans refonte.

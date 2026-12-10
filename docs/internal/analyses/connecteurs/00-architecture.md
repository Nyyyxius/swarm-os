# Connecteurs — architecture transversale (socle commun multi-plateformes)

> Analyse en lecture seule, 2026-12-10. Périmètre : le socle commun, aucune plateforme en particulier.
> Les rapports par plateforme (`connecteurs/<nom>.md`) s'appuient sur le design proposé ici.

## 1. Résumé

- **Faisable sans refonte** : le registre (`ConnectorRegistry`), le stockage (`connectors_json` = tableau) et le formulaire générique piloté par schéma existent déjà. Mais l'identité d'un connecteur est aujourd'hui **le couple (orchId, type)**. Plusieurs connexions du même type cassent l'abonnement, le désabonnement, la préservation des secrets, l'outil sortant et les approbations.
- **Effort du socle : L, environ 15 j** (fourchette 13 à 18 j, un développeur) : id stable par connecteur, API provider v2, migration, outil MCP générique `connector.*`, notifications et approbations réparties sur tous les connecteurs (fan-out), liste de connexions dans l'UI, liste blanche des auteurs appliquée par l'hôte.
- **Recommandation** : un même contrat `ChannelConnectorProvider` v2 pour tout le monde. Les plateformes **officielles sont intégrées** (`packages/server/src/modules/connectors/<plateforme>/`, chargées à la demande, activables comme les built-in features). Les plugins restent la voie des plateformes exotiques ou à risque (démon annexe, dépendances natives, webhook public, CGU).
- **Pourquoi l'UI n'affiche que Discord** : aucun provider n'est enregistré à part `discord`. Le formulaire générique de `RolesPage` n'apparaît que si un plugin `connectors` est installé et activé. `slack-bridge` n'est qu'un exemple, absent de l'image. La modale `RoleDialog` (création) code Discord en dur.

## 2. État actuel : flux complet UI → route → registre → spawner

### 2.1 Enregistrement des types
- `packages/server/src/index.ts:339-360` : notifier global (`SWARM_OS_DISCORD_WEBHOOK_URL`), `DiscordBotPool`, puis `connectorRegistry.register('discord', new DiscordConnectorProvider(pool), {schema: DISCORD_CONNECTOR_SCHEMA, builtin})`. **C'est le seul type enregistré au démarrage.**
- Plugins : `api.connectors.register(type, provider)` (`plugins/api.ts:770-815`). Le libellé et le schéma viennent de `manifest.connectors[]` (`manifest.ts:115-123`). Le provider est entouré d'une garde (crash → quarantaine), et `sendToOrchChannel` est transmis s'il existe.
- `ConnectorRegistry.register` (`connector-registry.ts:74-123`) : `Map<type, provider>`, refuse d'écraser un built-in, puis rattache les orchestrateurs déjà vivants (`retroactiveWirer`). Le `dispose()` appelle `stopAll()`.

### 2.2 UI
- `GET /connector-types` (`routes/roles.ts:629-631`) renvoie `registry.types()`.
- **`RolesPage.tsx` › `ConnectorsSection` (l.1769-2032)** : affiche `DiscordOnboarding` en dur (l.1984), puis **un bloc par type plugin** : `pluginTypes = types.filter(t => t.type !== 'discord' && t.schema)` (l.1824), avec un brouillon indexé **par type** (`drafts[t.type]`, l.1794/1816). Il n'existe ni liste « Ajouter une connexion », ni libellé, ni plusieurs instances.
- **`RoleDialog.tsx`** (création depuis `NewOrchestratorDialog.tsx:496`) : trois états Discord (l.133-135) et un tableau construit uniquement avec Discord (l.285-308). **N'appelle pas `listConnectorTypes`.**
- Conséquence : sans plugin installé, l'UI ne montre que Discord. `examples/plugins/slack-bridge` n'est copié ni dans l'image (`Dockerfile`) ni dans `/data/plugins`, et aucun mécanisme ne préinstalle de plugin. L'opérateur doit le copier, lancer `POST /plugins/scan`, puis laisser l'hôte installer les dépendances npm.

**Bugs existants relevés au passage :**
1. `RolesPage` **supprime en silence**, à l'enregistrement, tout connecteur dont le type n'a pas de schéma ou dont le plugin est désactivé (l.1824 et 1826-1850 : seuls les `pluginTypes` sont reconstruits). Exemple : le connecteur « marqueur » `discord-agent` (sans schéma) disparaît dès qu'on enregistre la section.
2. `team.read_inbox` ne renvoie `source` que si `sourceKind === 'discord'` (`mcp/tools.ts:432-439` et `484-493`). Le `thread_ts` Slack poussé par `slack-bridge` est donc **perdu pour le lead**.
3. L'outil sortant de `slack-bridge` s'appelle en réalité `slack-bridge.send`, car il est préfixé par le nom du plugin (`docs/plugins.md:163`). Le manifeste et la doc §6 disent `slack.send`.
4. Le bot Discord intégré n'a **aucune liste blanche d'auteurs** : seuls les bots et les messages système sont filtrés (`discord/bot.ts:513-514`). N'importe quel membre du canal parle au lead (souvent en `bypassPermissions`) et peut **approuver** (`approvals/reply.ts`, `reaction.ts` : aucun contrôle de l'auteur).

### 2.3 Route → stockage
- `parseConnectors` (`routes/roles.ts:462-512`) :
  - `discord` est validé dans un format plat (`webhookUrl/channelId/botToken`).
  - Les autres types exigent un provider enregistré (sinon 422 `UNKNOWN_CONNECTOR_TYPE`) et sont validés contre le schéma (sous-ensemble plat de scalaires, `config-schema.ts`).
  - Le secret est préservé en **cherchant le précédent connecteur de même type** : `previous.find(isDiscordConnector)` (l.424) et `previous.find(p => p.type === c.type)` (l.500-503).
- Masquage à la lecture par `maskConnector` (l.519-526), fondé sur les champs `format:'password'` du schéma.
- `roles/index.ts:30-71` : `DiscordConnector` (format plat) | `GenericConnector {type, config}` ; sérialisé dans `roles.connectors_json`.

### 2.4 Spawner
- `wireConnectors` (`spawner/index.ts:346-351`) s'exécute à la création, à la reprise et au redémarrage (l.579, 1196). Il parcourt **tous** les `role.connectors` et appelle `subscribeConnector` pour chacun (l.360-450). Celui-ci construit un `PluginOrchSubscription` (push vers l'inbox du lead, réveil, résolveurs d'approbation par réponse ou réaction) puis lance `provider.subscribeOrch(config, sub)` sans attendre (fire-and-forget).
- `retroWireConnectorType` (l.456-468) : `role.connectors.find(c => c.type === type)` → **seule la première** connexion du type est rattachée.
- `unsubscribeConnectors(orchId)` (l.476-482) → `registry.unsubscribeAll(orchId)` → `provider.unsubscribeOrch(orchId)` **sur tous les providers**.
- `notifierFor(role)` (l.492-501) : le premier `discord.webhookUrl` remplace le notifier global. Les autres types ne reçoivent **aucune** notification système.
- **Aucun recâblage quand le rôle est modifié** : un PATCH `/roles/:id` ne touche pas les équipes vivantes. Les changements ne s'appliquent qu'aux équipes créées ou reprises ensuite.

### 2.5 Chemins sortants
- MCP `discord.send_message` / `create_thread` / `add_reaction` (`mcp/tools.ts:1028-1208`) passent par `resolveDiscordContext` (l.260-294) : `role.connectors.find(isDiscordConnector)`, puis `pool.botForOrch(orchId)`.
- Approbations : `notifyApprovalRequested` (`approvals/discord-notify.ts`) essaie d'abord le premier connecteur plugin doté de `sendToOrchChannel` (l.83-117, `return` au premier succès), puis le bot intégré, puis le webhook. L'id du message est stocké dans **une seule colonne** `approval_requests.discord_message_id` (`store.ts:227/251/312`). Le réglage par rôle `approval.discordNotify` est spécifique à Discord (`hooks.ts:719-726`).

## 3. Plusieurs connecteurs du même type par rôle : ce qui casse

Le stockage accepte déjà un tableau (`connectors_json`) et la route accepte deux entrées `{type:'slack'}`. Tout ce qui se trouve en aval suppose au plus un connecteur par type et par orchestrateur.

| Zone | Comportement actuel | Effet avec 2 connexions du même type |
|---|---|---|
| Identifiant | aucun (`type` + index implicite) | impossible de désigner une connexion (UI, MCP, logs, approbations) |
| Préservation des secrets (`routes/roles.ts:424, 500`) | `find` par type | le sentinel de la 2ᵉ connexion récupère le token de la **1ʳᵉ**. Mauvais secret enregistré, en silence |
| Brouillon UI (`RolesPage` l.1794) | `drafts[type]` | une seule instance éditable par type |
| `subscribeOrch(config, sub)` | aucun id de connexion transmis | le provider ne peut pas distinguer deux souscriptions du même orchestrateur |
| `slack-bridge` `bindings: Map<orchId,…>` (`index.js:36, 71`) | `unsubscribeOrch(orchId)` avant chaque `subscribe` | la 2ᵉ connexion **ferme** la 1ʳᵉ (le dernier écrit l'emporte) |
| Pool Discord `orchToken: Map<orchId, token>` (`pool.ts:25, 47`) | un token par orchestrateur | 2 tokens : `orchToken` écrasé, le 1er bot n'est jamais arrêté (refcount qui fuit) et `botForOrch` renvoie le 2ᵉ |
| Bot Discord `subsByOrch: Map<orchId, sub>` (`bot.ts:134, 215-225`) | une souscription par orchestrateur | même token, 2 canaux : la 2ᵉ **déplace** l'abonnement, le 1er canal devient muet |
| `unsubscribeOrch(orchId)` | détache tout | impossible de retirer une seule connexion (recâblage incrémental impossible) |
| Rattachement rétroactif (`spawner` l.463) | `find` | seule la 1ʳᵉ connexion est rattachée |
| Sortie MCP (`resolveDiscordContext`) | `find(isDiscordConnector)` | toujours le 1er canal, quelle que soit l'origine du message |
| Source entrante (`read_inbox`) | ni `connector_id` ni `kind` générique | le lead ne sait pas **où** répondre |
| Notifications (`notifierFor`) | 1er webhook Discord | les autres connexions ne reçoivent rien |
| Approbations (`discord-notify.ts`) | 1 seul post, 1 seule colonne `discord_message_id` | une seule connexion reçoit la carte ; une réponse ailleurs n'est pas corrélée |
| `sendToOrchChannel(orchId, text)` | sans connectorId | ambigu |
| Plugin marqueur `discord-agent` (`rt.binding` unique) | une liaison globale | une seule équipe ou connexion par instance de plugin |

## 4. Design proposé

### 4.1 Modèle de données (enveloppe commune)
```ts
interface Connector {
  id: string;              // stable, généré par le serveur ("cn_" + nanoid(10)), jamais réutilisé
  type: string;            // 'discord' | 'slack' | 'telegram' | <plugin>
  label?: string;          // « Slack #ops », affiché dans l'UI et renvoyé au lead
  enabled?: boolean;       // défaut true (désactiver sans supprimer ni perdre les secrets)
  config: Record<string, unknown>;          // champs propres au type, validés par le schéma
  inbound?: boolean;                        // défaut true
  notify?: NotificationKind[] | 'all' | 'none'; // défaut : 'all' si le type sait notifier
  approvals?: boolean;                      // défaut true si le type sait poster
  access?: { allowedUserIds?: string; allowAll?: boolean }; // liste blanche commune, appliquée par l'hôte
}
```
- **Discord passe au format générique** `{type:'discord', config:{webhookUrl, channelId, botToken}}`. Le format plat est encore lu (normalisation dans `rowToRole`) mais n'est plus écrit.
- `access` est **fail-closed pour toute nouvelle connexion** (liste vide = rien n'entre, sauf `allowAll` explicite, comme `DISCORD_ALLOWED_USERS`/`DISCORD_ALLOW_ALL_USERS` dans Hermes). Les connexions Discord migrées reçoivent `allowAll: true` pour conserver le comportement actuel, avec un bandeau d'avertissement dans l'UI.
- Côté route : préservation des secrets **par `id`** (`previous.find(p => p.id === c.id)`). Un sentinel sur une connexion sans `id` connu → 400. Un `id` fourni mais inconnu → 400 (pas d'injection d'id). Unicité des `id` dans le rôle.
- Le schéma reste plat (scalaires). On ajoute seulement `format: 'url' | 'textarea'` et des indications d'aide (`x-helpUrl`). Les modes exclusifs (Slack Socket Mode ou HTTP) deviennent des **types distincts** plutôt que du `oneOf`.

### 4.2 Migration
1. Migration SQL au démarrage, idempotente : pour chaque rôle, `connectors_json` reçoit un `id` par connecteur, Discord est converti au format générique, et `approval.discordNotify === false` se reporte en `approvals:false` sur chaque connexion. Une **sauvegarde SQLite préalable** est déjà assurée par `BackupScheduler`.
2. Nouvelle table `approval_messages(approval_id, connector_id, message_id, posted_at)`, indexée sur `(connector_id, message_id)`. On recopie `discord_message_id` dans la connexion Discord de l'orchestrateur. La colonne ancienne est conservée, lue en secours pendant une version.
3. Mailbox : colonne `source_connector_id` (et `source_author_id`). On supprime le cast `'discord'` dans `mailbox-persistence.ts:149`.

### 4.3 API provider v2 (le même contrat pour built-in et plugins)
```ts
interface ConnectorBinding { orchId: string; connectorId: string; label?: string; config: Record<string, unknown> }
interface ChannelConnectorProviderV2 {
  apiVersion: 2;
  capabilities: { threads?: boolean; reactions?: boolean; buttons?: boolean;
                  attachmentsIn?: boolean; attachmentsOut?: boolean; edit?: boolean; maxMessageLength: number };
  subscribe(b: ConnectorBinding, sub: PluginOrchSubscription): Promise<void>;
  unsubscribe(orchId: string, connectorId: string): Promise<void>;
  stopAll(): Promise<void>;
  send(orchId: string, connectorId: string, m: { text: string; threadId?: string; replyTo?: string }):
    Promise<{ messageId: string; threadId?: string } | null>;
  react?(orchId, connectorId, messageId, emoji, threadId?): Promise<void>;
  createThread?(orchId, connectorId, { name, fromMessageId? }): Promise<{ threadId: string }>;
  notify?(orchId, connectorId, n: NotificationInput): Promise<void>;          // embeds/blocks natifs
  postApproval?(orchId, connectorId, p: ApprovalPrompt): Promise<{ messageId: string } | null>;
  settleApproval?(orchId, connectorId, messageId, outcome): Promise<void>;    // retirer les boutons, éditer la carte
  status?(orchId, connectorId): 'connecting' | 'ready' | 'error' | 'unbound';
  validate?(config): Promise<{ ok: boolean; identity?: string; error?: string }>; // bouton « Tester »
}
```
- `PluginOrchSubscription` gagne `connectorId` et `label`. `pushToLeadInbox(content, meta)` accepte `authorId`, `authorName`, `messageId`, `threadId`, `threadName` et `attachments[]`. **L'hôte** estampille `connectorId` et `sourceKind=type` (le provider ne peut pas les falsifier) et applique `access` avant de pousser.
- Résolveur d'approbation unique : `sub.tryResolveApproval({ via: 'reply'|'reaction'|'button', messageId, text?, emoji?, actionId?, authorId, authorName })`. La corrélation passe par `approval_messages (connector_id, message_id)` et `access` est vérifié. Il remplace `tryConsumeApprovalReply/Reaction`, qui restent présents comme façades.
- **Clé de souscription `(orchId, connectorId)`** partout : spawner, registre, providers. `registry.unsubscribeAll(orchId)` est conservé (destroy/hide). Un `unsubscribe(orchId, connectorId)` ciblé permet le **recâblage différentiel** sur PATCH de rôle : abonner les nouvelles connexions, désabonner les retirées, réabonner celles dont la config a changé (comparaison d'empreinte).
- **Compatibilité v1** : le registre enveloppe un provider v1 (`subscribeOrch(config, sub)`). Il **refuse de rattacher une 2ᵉ connexion** du même type v1 sur un même orchestrateur (log et statut `error: provider v1 mono-connexion`). `send` est réalisé par `sendToOrchChannel` s'il existe. Les plugins existants (`slack-bridge`, `discord-agent`) continuent donc de fonctionner.
- **Pool Discord** : `orchToken: Map<orchId, token>` devient `Map<subKey, token>` avec `subKey = orchId:connectorId`. Dans `DiscordBotService`, `subsByOrch` devient `subsByKey`. Le refcount par token est inchangé. Même patron pour tout pool (Slack : un client Socket Mode par `appToken`, routage par `channel`).
- `plugins/api.ts:786-813` : la reconstruction gardée doit relayer chaque méthode optionnelle. On remplace la liste manuelle par une **boucle sur une liste de méthodes déclarée une seule fois**. C'est la cause répétée des avertissements « silently dropped » dans le code.

### 4.4 Entrées : source générique dans `team.read_inbox`
`source: { kind: <type>, connector_id, connector_label?, message_id, thread_id?, thread_name?, author_id?, author? }`.
On conserve l'alias `discord_message_id` quand `kind==='discord'` (compatibilité des prompts). Cela corrige au passage la perte du `thread_ts` Slack.

### 4.5 Sortie : outil MCP générique plutôt qu'un outil par plateforme
**Recommandation : un outil générique**, réservé au lead sauf dans un fil (même règle que `requireLeadOrThread`) :
- `connector.list()` → `[{id, type, label, capabilities, status}]` des connexions de l'équipe.
- `connector.send({ connector_id?, text, thread_id?, reply_to? })`. Sans `connector_id` : la cible est la connexion unique capable d'émettre. S'il y en a plusieurs, erreur `AMBIGUOUS_CONNECTOR` avec la liste des ids (pas de « premier trouvé » silencieux). Le découpage au-delà de `maxMessageLength` est fait **par l'hôte**.
- `connector.react`, `connector.create_thread` : réservés aux types qui déclarent la capacité (sinon `UNSUPPORTED_CAPABILITY`).
- Les **`discord.*` deviennent des alias dépréciés** qui ciblent la connexion Discord unique (sinon `AMBIGUOUS_CONNECTOR`).
- Les fonctions vraiment propres à une plateforme (vocal Discord, blocs Slack) restent des **outils propres au provider** (`<type>.<tool>`), enregistrés par le connecteur.
- Raisons : un seul geste pour le LLM quelle que soit la plateforme, des préambules stables, des listes `leadMcpTools` simples, et la réponse « au bon endroit » se réduit à recopier `source.connector_id`. Le préambule du lead liste les connexions (id, libellé, type) au démarrage.

### 4.6 Notifications : fan-out
Le `notifierFor(role)` actuel (un seul webhook Discord) est remplacé par un `ConnectorFanoutNotifier(orch)` qui, pour chaque connexion `enabled` dont `notify` couvre le type d'événement, appelle `provider.notify ?? provider.send(texte formaté)`. L'appel se fait en `Promise.allSettled`, borné dans le temps, et respecte `muteUntil`. Le **notifier global** (`SWARM_OS_DISCORD_WEBHOOK_URL`) reste le canal de l'instance et sert de repli si aucune connexion ne notifie (comportement actuel). Le `webhookUrl` Discord reste un champ du type `discord`, et `DiscordProvider.notify` l'utilise en priorité (embeds) avant le bot. `api.notify.custom` (plugins) continue d'aller au notifier global.

### 4.7 Approbations : abstraction par capacité (modèle Hermes)
- On poste sur **toutes** les connexions `approvals !== false` qui savent poster. La règle « la première décision l'emporte » existe déjà (idempotence de `resolveApproval`). Chaque `messageId` est enregistré dans `approval_messages`.
- Rendu selon la capacité, comme `supports_exec_approval_buttons()` / `_send_exec_approval_prompt` dans Hermes (`gateway/platforms/base.py`) : **boutons** natifs si `buttons` (actions communes `approve` / `approve_always` / `deny`), sinon **réactions** si `reactions` (✅ ♾️ ❌ comme aujourd'hui), sinon **réponse textuelle** (`parseApprovalDecision`). Le texte de la carte est construit une seule fois par l'hôte (`buildApprovalText`, sorti de `discord-notify.ts`).
- Après résolution, `settleApproval` est appelé sur les autres cartes (retrait des boutons, mention « traité via Slack par X »).
- Réglage par rôle : `approval.discordNotify` → `approvals` par connexion. L'ancien champ est lu puis migré.
- `discord-notify.ts` devient `approvals/channel-notify.ts`.

### 4.8 UI
- Un composant partagé **`ConnectorListEditor`**, utilisé par `RolesPage` (section) **et** `RoleDialog` (qui perd ses états Discord). Il affiche une liste de cartes : libellé, badge du type, statut (`status`), interrupteurs entrées / notifications / approbations, Supprimer. Le bouton **« Ajouter une connexion »** ouvre un sélecteur de type (`listConnectorTypes`) puis `GenericConnectorFields`, complété des champs communs (libellé, liste blanche).
- Registre d'**assistants par type** côté web : `discord` → `DiscordOnboarding` (validation du token, invitation, création du webhook) ; sinon le formulaire généré. Bouton « Tester » → `POST /connector-types/:type/validate`.
- Une connexion dont le type n'est **pas enregistré** (plugin désactivé) reste affichée en lecture seule (« provider absent ») et **renvoyée telle quelle** au serveur. La route l'accepte si l'`id` existe déjà (corrige le bug n°1).

## 5. Intégré ou plugin

| Critère | Intégré (`packages/server`) | Plugin (`/data/plugins`) |
|---|---|---|
| Disponible à l'installation | oui, dans l'image | non : copie, scan, `npm install`, capabilities à accorder |
| Accès au cœur (approbations, mailbox, notifier) | direct | uniquement via l'API projetée (à étendre de toute façon) |
| Tests / CI / typage | suite vitest du monorepo | hors CI, en JS |
| Poids de l'image | dépendances ajoutées (Slack ~2 Mo, Telegram ~1 Mo) | à la demande |
| Cycle de vie | via `builtin_features` (activer/désactiver à chaud, déjà en place) | natif |
| Isolation des crashs | non (try/catch à la main) | garde + quarantaine |

**Recommandation :**
- **Plateformes officielles intégrées** dans `modules/connectors/<type>/`, chacune chargée par `import()` à la demande (le SDK n'est chargé que si une connexion de ce type existe). Elles sont enregistrées avec `builtin:true` et pilotables comme une built-in feature (`connector.<type>`). Elles **implémentent exactement l'API v2 publique**, ce qui valide le contrat des plugins.
- Critères pour être intégré : SDK en JS pur, **connexion sortante** (WebSocket ou long-polling, compatible NAT et Docker), demande forte, pas de risque CGU. Bons candidats : Discord, Slack (Socket Mode), Telegram (long-polling), probablement Mattermost et Matrix. Le reste passe en **plugin** : démon annexe (signal-cli), dépendances natives, webhook public obligatoire (WhatsApp Cloud, Twilio SMS, Teams), bibliothèque non officielle (Baileys).
- `examples/plugins/slack-bridge` reste un exemple pédagogique. Le Slack officiel est intégré. On évite les « plugins préinstallés » : il faudrait un nouveau mécanisme d'amorçage et de mise à jour de `/data/plugins` pour un gain nul face aux built-in features.

## 6. Écart Discord swarm-os ↔ adaptateur Discord de Hermes

Fichiers Hermes lus : `plugins/platforms/discord/{plugin.yaml, gateway_env.py, adapter.py (survol, 373 ko), adapter_exec_approval_view.py, adapter_reactions.py}` et `gateway/platforms/base.py`.

| Fonction | Hermes | swarm-os (intégré) |
|---|---|---|
| Liste blanche | `DISCORD_ALLOWED_USERS/ROLES/CHANNELS`, `ALLOW_ALL`, `ALLOW_BOTS`, `IGNORED_CHANNELS` ; refus par défaut | **aucune** (filtre bot/système seulement) |
| Périmètre | serveurs + DM, salons à réponse libre, mention requise, forums | 1 canal par rôle + ses fils, pas de DM |
| Approbations | **boutons** (une fois / session / toujours / refuser), réservés aux admins autorisés | réponse textuelle (intégré) ; réactions via le plugin `discord-agent` |
| Accusé de traitement | 👀 → ✅/❌, indicateur de saisie | ⏳ seulement |
| Sortie | découpage automatique, édition, brouillons en streaming, `allowed_mentions` maîtrisés | le lead découpe à 2000 car. ; pas d'édition ; mentions non bridées (`@everyone` possible) |
| Médias | téléchargement et envoi d'images, documents, vocal ; plafond de taille | URL des pièces jointes en entrée seulement |
| Vocal | salons vocaux (écoute, STT, TTS, mixeur) | non (STT/TTS uniquement dans le plugin `discord-agent`) |
| Fils | auto-thread, titres de fils | `create_thread` via MCP |
| Fiabilité | rattrapage des messages manqués après reconnexion, historique, proxy | messages reçus pendant une coupure **perdus** (le plugin `discord-agent` a un curseur) |
| Commandes | slash commands avec autorisation | aucune |

Priorités pour l'intégré : liste blanche (appliquée par le socle), découpage et `allowed_mentions` côté hôte, boutons d'approbation, rattrapage après reconnexion. Le vocal reste dans le plugin.

## 7. Plan d'implémentation (socle)

| # | Étape | j |
|---|---|---|
| 1 | Modèle `Connector` v2, normalisation de lecture, migration au démarrage (ids, Discord générique, `discordNotify`), route : préservation et validation des secrets par `id`, conservation des types non enregistrés | 2 |
| 2 | API provider v2 + enveloppe v1 dans le registre, transmission générique des méthodes (`api.ts`), clé `(orchId, connectorId)` dans le spawner, rattachement rétroactif de toutes les connexions, recâblage différentiel sur PATCH | 3 |
| 3 | Port de Discord en v2 : pool/bot indexés par `subKey`, `send/react/createThread/notify/postApproval` | 1,5 |
| 4 | Source générique dans la mailbox (colonnes `source_connector_id`/`author_id`), `read_inbox`, liste blanche `access` appliquée par l'hôte | 1,5 |
| 5 | MCP `connector.list/send/react/create_thread`, alias `discord.*`, découpage par l'hôte, section de préambule « connexions » | 2 |
| 6 | Fan-out des notifications (`ConnectorFanoutNotifier`) | 1 |
| 7 | Approbations : `approval_messages`, résolveur unique, rendu boutons/réactions/réponse, `settleApproval`, réglage par connexion | 2,5 |
| 8 | UI `ConnectorListEditor` (RolesPage + RoleDialog), assistant Discord, statut, « Tester » | 2,5 |
| 9 | Documentation (`plugins.md` §6, types de `plugin-sdk`), mise à jour de `slack-bridge` en v2 | 1 |

**Total ≈ 17 j bruts, ≈ 15 j** en mutualisant les tests. Les étapes 1 et 2 bloquent toutes les autres. Les étapes 3 à 8 sont ensuite parallélisables.

**Tests à écrire :**
- Route : 2 connexions du même type, le sentinel préserve le secret **de la bonne** connexion ; `id` inconnu → 400 ; type non enregistré conservé.
- Migration idempotente (format plat → générique, ids stables d'un démarrage à l'autre).
- Registre : provider v1 et 2ᵉ connexion refusée ; v2 avec deux souscriptions pour un même orchestrateur ; `unsubscribe` ciblé.
- Spawner : PATCH de rôle → diff abonnement / désabonnement / réabonnement ; rattachement rétroactif de toutes les connexions.
- Pool Discord : 2 tokens pour un orchestrateur (pas de fuite de refcount) ; même token et 2 canaux.
- `read_inbox` : source générique Slack avec `thread_id`.
- `connector.send` : cible unique implicite, `AMBIGUOUS_CONNECTOR`, découpage.
- Liste blanche : refus par défaut, `allowAll`, résolveur d'approbation qui refuse un auteur non autorisé.
- Fan-out : une connexion qui échoue ne bloque pas les autres ; `muteUntil` respecté.
- Approbations : post sur 2 connexions, décision sur l'une, `settleApproval` sur l'autre, la 2ᵉ décision donne `already_resolved`.
- UI (vitest + RTL) : ajout et suppression de connexion, connexion orpheline conservée.

## 8. Risques et questions ouvertes
- **Durcissement de sécurité ou rétrocompatibilité** : imposer le refus par défaut aux connexions Discord existantes casserait les déploiements actuels. La proposition (`allowAll:true` migré + bandeau) est à valider.
- **Fan-out des approbations** : risque de bruit si un rôle a 3 connexions. Faut-il plutôt une connexion « principale » ? Le défaut proposé est « toutes, réglable ».
- **Recâblage à chaud** : le pool Discord impose aujourd'hui « une équipe reste sur son token jusqu'à la fin » (`pool.ts:9-14`). Le recâblage différentiel remet ce choix en cause ; il faut décider si un changement de token s'applique aux équipes vivantes.
- **Le schéma plat de scalaires** ne permet ni liste ni champ conditionnel. Les listes blanches restent des chaînes séparées par des virgules. À réévaluer si une plateforme exige une structure.
- **Poids de l'image** : à mesurer pour chaque SDK intégré (chargement à la demande, mais présent sur le disque).
- **Plugin `discord-agent`** (liaison unique, sans schéma) : le migrer en v2 ou le documenter comme « une instance = une équipe ».
- **Non confirmé** : le détail des réglages Hermes sur l'autorisation des boutons (`require_admin`, `admin_user_ids`) a seulement été survolé ; à relire si l'on reproduit les droits par bouton.

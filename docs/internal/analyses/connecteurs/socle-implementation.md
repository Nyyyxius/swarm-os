# Socle « connecteurs v2 » — compte rendu d'implémentation

> Branche `feat/connectors-v2`, 2026-12-10. Référence : [00-architecture.md](00-architecture.md) §7 et les
> « Décisions prises » du [README](README.md). Ce document décrit ce qui a été livré, le contrat final,
> les écarts au design et ce qu'il faut vérifier en priorité.

## 1. Étapes et commits

| # | Étape | Commit | État |
|---|---|---|---|
| 1 | Modèle `Connector` v2, normalisation, migration au boot, route (secrets par `id`, types orphelins conservés) | `0ad73ea` | fait |
| 2 | Contrat provider v2, enveloppe v1, transmission générique (`api.ts`), clé `(orchId, connectorId)`, rattachement rétroactif de toutes les connexions, recâblage différentiel à chaud | `9516066` | fait |
| 3 | Port de Discord en v2 (pool/bot par `subKey`, send/react/createThread/notify/postApproval/settleApproval/status/validate) | `facacd9` | fait |
| 4 | Origine générique (mailbox + `team.read_inbox`), liste blanche appliquée par l'hôte | `7092b37` | fait (la liste blanche est câblée dès l'étape 2) |
| 5 | MCP `connector.list/send/react/create_thread`, alias `discord.*`, découpage par l'hôte, section « connexions » du préambule | `eb1c1f7` | fait |
| 6 | Fan-out des notifications (`ConnectorFanoutNotifier`) | `b734200` | fait |
| 7 | Approbations : `approval_messages`, résolveur unique, rendu boutons/réactions/réponse, `settleApproval`, réglage par connexion | `a54d38c` | fait |
| 8 | UI `ConnectorListEditor` (RolesPage + RoleDialog), assistant Discord, statut, « Tester » | `931b361` | fait |
| 9 | Documentation `docs/plugins.md` §6 + types `plugin-sdk` | `6296e6c` | fait (`slack-bridge` hors périmètre, resté en v1) |

## 2. Ce qui est fait, par étape

### Étape 1 — modèle et migration
- `roles/index.ts` : `Connector = { id, type, label?, enabled?, config, inbound?, notify?, approvals?, access? }`
  pour TOUS les types, Discord compris (`config: { webhookUrl?, channelId?, botToken? }`).
- `normalizeConnectors(roleId, raw)` (lecture) : format plat Discord → `config` ; `id` manquant →
  `legacyConnectorId(roleId, index, type)` **déterministe** (sha256 tronqué, `cn_` + 10 car.) ; une connexion
  « legacy » reçoit `access: { allowAll: true }` ; un Discord legacy SANS webhook reçoit `notify: 'none'`
  (voir §5).
- `RoleStore.migrateConnectorsV2()` au boot (`index.ts`, juste après la création du `RoleStore`) : réécrit les
  rôles legacy avec les ids que la lecture exposait déjà, replie `approval.discordNotify === false` en
  `approvals: false` sur chaque connexion et retire le champ du rôle. Idempotente, ne lève jamais.
- Écritures du store (`create`/`update`, donc aussi la façade plugin `api.roles.*`) : une entrée sans `id`
  reçoit un id aléatoire (`mintConnectorId`) et `access: {}` (refus par défaut).
- `RoleStore.onConnectorsChanged(cb)` : écouteurs partagés par tous les `RoleStore` d'une même base
  (`WeakMap<SwarmDb>`), déclenchés seulement si les connexions changent (update/delete).
- Route `roles.ts` : `parseConnectors` par connexion ; `id` absent = nouvelle connexion (id minté par le
  serveur), `id` inconnu → 400 `UNKNOWN_CONNECTOR_ID`, doublon → 400 `DUPLICATE_CONNECTOR_ID`, changement de
  type → 400 `CONNECTOR_TYPE_CHANGED` ; sentinelle `•••` restaurée depuis **la connexion de même id**
  (bug corrigé, ~l.500 d'origine) ; sentinelle sur une nouvelle connexion → 400 ; type non enregistré +
  id existant → connexion conservée avec sa config stockée (seuls les champs communs changent), nouvelle
  connexion d'un type inconnu → 422 `UNKNOWN_CONNECTOR_TYPE`. L'ancien format plat Discord reste accepté en
  entrée. Masquage en lecture : schéma du type ; type non enregistré → **toutes** les chaînes masquées.

### Étape 2 — contrat v2 et câblage
- `api-types.ts` : `ChannelConnectorProviderV2` + types satellites (cf. §3), `isConnectorProviderV2`,
  `AnyChannelConnectorProvider` ; `PluginOrchSubscription` gagne `connectorId`, `connectorType`, `label`,
  `isAuthorAllowed`, `tryResolveApproval`, et `pushToLeadInbox` renvoie `{ delivered, reason? }`.
- `ConnectorRegistry` : un provider v1 est enveloppé dans `V1ProviderAdapter` (une connexion par type et par
  orch ; une 2ᵉ est refusée, loguée `plugins.connector_v1_second_connection_refused`, statut `error`) ;
  liaisons suivies par connexion (`subscribe`, `unsubscribe`, `unsubscribeAll`, `isBound`, `boundConnectors`,
  `status`, `info`) ; `types()` expose `apiVersion`, `capabilities`, `canValidate`.
- `api.ts` : `guardConnectorProvider` reconstruit le provider gardé à partir de **listes de méthodes déclarées
  une seule fois** (v1 et v2) — fin des méthodes « silently dropped ».
- `Spawner` : `wired: Map<orchId, Map<connectorId, {type, fingerprint, state}>>` ; `wireConnectors` abonne
  chaque connexion **activée** ; `retroWireConnectorType` rattache **toutes** les connexions du type
  (bug `find` corrigé, ~l.456 d'origine) ; `rewireRole(roleId)` (branché sur `onConnectorsChanged`) fait le
  diff : nouvelle → subscribe, retirée/désactivée → unsubscribe, empreinte `{type, config}` changée →
  unsubscribe PUIS subscribe (chaînés), sinon mise à jour en place de l'enregistrement vivant (liste
  blanche, `inbound`, libellé appliqués sans réabonnement).
- La souscription construite par l'hôte applique `inbound` et `access` avant toute livraison et estampille
  `connectorId`, `sourceKind` (= type pour v2 ; v1 conserve le sien), `authorId`, `authorName`.

### Étape 3 — Discord v2
- `DiscordBotPool` : `keyToken: Map<orchId:connectorId, token>`, refcount par token inchangé, `unsubscribe(orch,
  connector)`, `botFor(orch, connector)`, `botForOrch` = première connexion (compat) ; une connexion
  réabonnée sur un autre token libère l'ancien bot.
- `DiscordBotService` : `subsByKey` (un même bot peut servir la même équipe sur deux canaux) ; liste blanche
  de l'hôte vérifiée **avant** le routage d'approbation et la livraison ; livraison via `pushInbound` (= la
  souscription de l'hôte) avec `authorId`, `authorName`, pièces jointes ; ⏳ seulement si l'hôte a livré.
- `modules/discord/connector.ts` (`DiscordConnectorProvider`, v2) : capacités `threads`, `reactions`,
  `attachmentsIn`, `maxMessageLength: 2000` ; `notify` = webhook (embed identique au notifier par rôle
  pré-v2) puis texte via le bot ; `postApproval` = message du bot (protocole « réponds à ce message »
  inchangé) ; `settleApproval` = réponse native sous la carte ; `validate` = `validateBotToken`.

### Étape 4 — origine générique
- `mailbox_messages` : colonnes `source_connector_id`, `source_author_id`, `source_author_name` (migration
  additive, `NULL` par défaut, `SwarmDb.withSourceColumns` pour les appelants qui construisent des lignes sans
  ces clés) ; plus de cast `'discord'` au réhydratage.
- `team.read_inbox` : `source = { kind, connector_id?, connector_label?, message_id?, thread_id?,
  thread_name?, author_id?, author?, discord_message_id? }` pour **tout** type (bug corrigé : le `thread_ts`
  Slack n'est plus perdu) ; alias `discord_message_id` conservé pour `kind: 'discord'`.

### Étape 5 — MCP
- `modules/mcp/connector-tools.ts` : `connector.list` (ouvert), `connector.send` (lead, ou worker dans un
  fil), `connector.react` (tout le monde, emojis en liste fermée, ✅ ♾️ ❌ réservés), `connector.create_thread`
  (lead ; ajouté à `LEAD_ONLY_MCP_TOOLS`). Cible implicite = l'unique connexion **vivante capable** ;
  plusieurs → `AMBIGUOUS_CONNECTOR` (avec les ids) ; aucune → `NO_CONNECTOR` ; id inconnu →
  `UNKNOWN_CONNECTOR` ; capacité absente → `UNSUPPORTED_CAPABILITY`.
- Découpage par l'hôte (`chunkMessage`) à `maxMessageLength` : paragraphe > ligne > espace, jamais de bloc
  ``` laissé ouvert, seul le 1ᵉʳ morceau porte `reply_to`.
- `discord.*` = alias dépréciés : `connector_id` optionnel, `AMBIGUOUS_CONNECTOR` s'il y a plusieurs connexions
  Discord, bot résolu **par connexion** ; mêmes sorties et codes d'erreur qu'avant (pas de découpage : la
  limite de 2000 car. reste celle de l'outil).
- Préambule du lead : section « External channels (connectors) » (id, libellé, type, et comment répondre).
  Absente quand l'équipe n'a pas de connexion (sortie identique à l'existant).

### Étape 6 — notifications
- `notify/fanout.ts` : `ConnectorFanoutNotifier` (un par équipe avec rôle) — cibles lues **dans le rôle au
  moment de l'appel** : connexions activées dont `notify` couvre le type d'événement et dont le type a un
  provider v2 ; `provider.notify` sinon texte (`notify/text.ts`) via `send` ; `Promise.allSettled`, 5 s par
  connexion ; repli sur le notifier d'instance si aucune connexion n'a livré ; respecte le `muteUntil` de
  l'instance (fenêtre de silence au boot) et le sien. `notifyCustom` (plugins) reste sur l'instance.
- `session.waiting` passe désormais par le notifier de l'équipe (`hooks.ts`), comme les autres types.

### Étape 7 — approbations
- `ApprovalStore` : table `approval_messages(approval_id, orchestrator_id, connector_id, message_id,
  posted_at, settled_at)`, index `(connector_id, message_id)` ; `addApprovalMessage`,
  `findByConnectorMessage`, `listApprovalMessages`, `markApprovalMessagesSettled` ; purge incluse.
- `approvals/channel-notify.ts` (remplace `discord-notify.ts`, supprimé) : carte postée sur chaque connexion
  activée avec `approvals` actif et liée à l'équipe ; rendu choisi par capacité (`buttons` >
  `reactionDecisions` > réponse) ; `prompt.approvalId` + actions `approve | approve_always | deny` transmis au
  provider ; sans carte possible → `provider.notify(session.approval_requested)` (embed webhook) ; aucune
  connexion du tout → notifier de l'équipe (comportement pré-v2) ; connexions toutes `approvals:false` → rien.
  La 1ʳᵉ carte Discord est aussi écrite dans `discord_message_id` (compat).
- `approvals/channel-resolver.ts` : résolveur unique `tryResolveApproval` (réponse, réaction, bouton par
  `messageId` ou `approvalId`), corrélé à l'équipe ET à la connexion (repli `discord_message_id` pour les
  cartes Discord d'avant la migration), auteur vérifié contre la liste blanche (refus = `consumed: true,
  refused: true`, rien n'est résolu), première décision gagnante, carte d'origine marquée réglée avant la
  résolution, `by: '<type>:<auteur>'`. `tryConsumeApprovalReply/Reaction` sont des façades.
- `approvals/settle.ts` : sur `approval.resolved` (quelle que soit l'origine, web et TTL compris), chaque carte
  encore ouverte est « réclamée » (`settled_at`) puis `provider.settleApproval` est appelé.

### Étape 8 — UI
- `components/ConnectorListEditor.tsx` partagé par `RolesPage` (section CONNECTORS) et `RoleDialog` (qui perd
  ses trois états Discord) : carte par connexion (libellé, type, statut vivant, id), interrupteurs activée /
  entrées / notifications / approbations, liste blanche (`allowedUserIds` + « allow everyone ») avec bandeaux
  (« ouvert à tous » en rouge, « personne n'est autorisé » en orange), `DiscordOnboarding` pour Discord,
  formulaire du schéma sinon (`format: url|textarea`, `x-helpUrl`), bouton TEST, « + ADD CONNECTION » avec
  sélecteur de type, avertissement « contrat v1 : une seule connexion par équipe ».
- Connexion orpheline (provider absent) : lecture seule, renvoyée telle quelle (bug corrigé : RolesPage la
  supprimait à l'enregistrement).
- Serveur : `POST /connector-types/:type/validate` (`{ config, roleId?, connectorId? }` ; les secrets masqués
  sont complétés depuis la connexion stockée) et `GET /roles/:id/connectors/status` (agrégé sur les équipes
  vivantes du rôle).

### Étape 9 — documentation
- `docs/plugins.md` §6 réécrit (contrat v2, champs gérés par l'hôte, MCP, notifications, approbations,
  recâblage à chaud, v1) et §8 (formats `url`/`textarea`, `x-helpUrl`).
- `packages/plugin-sdk/src/index.ts` : `Connector` v2, `ChannelConnectorProviderV2` et types satellites,
  v1 conservé, `connectors.register` accepte les deux.

## 3. Contrat v2 final (signatures)

```ts
interface ConnectorCapabilities {
  threads?: boolean; reactions?: boolean; buttons?: boolean; reactionDecisions?: boolean;
  attachmentsIn?: boolean; attachmentsOut?: boolean; edit?: boolean; maxMessageLength: number;
}
interface ConnectorBinding { orchId: string; connectorId: string; type: string; label?: string; config: Record<string, unknown> }

interface ChannelConnectorProviderV2 {
  apiVersion: 2;
  capabilities: ConnectorCapabilities;
  subscribe(b: ConnectorBinding, sub: PluginOrchSubscription): Promise<void>;
  unsubscribe(orchId: string, connectorId: string): Promise<void>;
  stopAll(): Promise<void>;
  send(orchId, connectorId, m: { text: string; threadId?: string; replyTo?: string }):
    Promise<{ messageId: string; threadId?: string } | null>;
  react?(orchId, connectorId, messageId, emoji, threadId?): Promise<void>;
  createThread?(orchId, connectorId, { name, fromMessageId?, autoArchiveMinutes? }):
    Promise<{ threadId: string; threadName?: string }>;
  notify?(orchId, connectorId, n: NotificationInput, binding?: ConnectorBinding): Promise<boolean | void>;
  postApproval?(orchId, connectorId, p: ApprovalPrompt): Promise<{ messageId: string } | null>;
  settleApproval?(orchId, connectorId, messageId, outcome: ApprovalSettlement): Promise<void>;
  status?(orchId, connectorId): 'connecting' | 'ready' | 'error' | 'unbound';
  validate?(config): Promise<{ ok: boolean; identity?: string; error?: string }>;
}

interface ApprovalPrompt {
  approvalId: string; orchestratorName: string; sessionName: string; summary: string;
  text: string; render: 'buttons' | 'reactions' | 'reply';
  actions: Array<{ id: 'approve' | 'approve_always' | 'deny'; label: string; emoji: string }>;
}
interface ApprovalSettlement { approvalId: string; status: string; by: string | null; text: string }

interface PluginOrchSubscription {
  orchestratorId: string; connectorId?: string; connectorType?: string; label?: string;
  getLeadSessionId(): string | null;
  pushToLeadInbox(content: string, meta?: {
    from?, messageId?, threadId?, threadName?, authorId?, authorName?, attachments?,
    sourceKind? /* v1 */, sourceMessageId? /* v1 */ }): { delivered: boolean; reason?: 'not_allowed' | 'inbound_disabled' | 'no_lead' | 'error' };
  notifyLead(): void;
  isAuthorAllowed?(authorId): boolean;
  tryResolveApproval?(i: { via: 'reply' | 'reaction' | 'button'; messageId?; approvalId?; text?; emoji?;
    actionId?; authorId?; authorName? }): { consumed: boolean; confirmation?: string; refused?: boolean };
  tryConsumeApprovalReply?; tryConsumeApprovalReaction?;   // façades v1
}
```

Couverture des besoins d'un plugin Slack (`slack.md`) : pool par app token = état interne du provider, clé
`(orchId, connectorId)` ; `thread_ts` = `threadId` (entrée et sortie) ; cartes Block Kit = `render: 'buttons'`
+ `approvalId` dans la `value` du bouton → `tryResolveApproval({ via: 'button', approvalId, actionId })`, puis
`settleApproval` pour retirer les boutons (`chat.update`) ; réponse dans le fil de la carte =
`tryResolveApproval({ via: 'reply', messageId: thread_ts })` ; liste blanche = hôte (+ `isAuthorAllowed` pour le
rejet précoce avant téléchargement) ; découpage à `maxMessageLength` par l'hôte ; `validate` pour `auth.test`.

## 4. Migrations

| Donnée | Migration | Idempotence |
|---|---|---|
| `roles.connectors_json` | boot : ids déterministes, Discord en `config`, `allowAll: true` (legacy), `notify: 'none'` (Discord legacy sans webhook), `approvals: false` si `discordNotify === false` (champ retiré du rôle) | 2ᵉ passage = 0 rôle ; la lecture normalise aussi les lignes non migrées avec les **mêmes** ids |
| `mailbox_messages` | 3 colonnes additives (`applyMigrations` + `INLINE_SCHEMA`) | `ensureColumn` existant |
| `approval_messages` | `CREATE TABLE IF NOT EXISTS` dans le constructeur de `ApprovalStore` | oui |
| `approval_requests.discord_message_id` | conservée, écrite pour la 1ʳᵉ carte Discord, lue en secours | — |

La sauvegarde SQLite préalable repose sur `BackupScheduler` (inchangé).

## 5. Écarts au design et pourquoi

1. **Plateformes = plugins** (décision du README) : rien n'est ajouté dans `modules/connectors/` ; seul
   Discord reste intégré, porté en v2 (`modules/discord/connector.ts`).
2. **Connexions plugin existantes migrées en `allowAll: true`** (le design ne le disait que pour Discord) :
   choix le plus rétrocompatible — un `slack-bridge`/`discord-agent` v1 ne transmet pas d'`authorId`, une
   liste fermée le rendrait muet. Bandeau d'avertissement dans l'UI.
3. **Discord legacy sans webhook → `notify: 'none'`** : pré-v2, un rôle Discord « bot seul » n'envoyait jamais
   de notification système dans son canal (elles partaient au webhook d'instance). Préservé à l'identique ;
   une NOUVELLE connexion Discord bot seule reçoit, elle, les notifications par le bot (défaut `'all'`).
4. **`session.waiting` passe par le notifier de l'équipe** (décision 6) : changement visible — un rôle avec
   webhook Discord reçoit désormais `session.waiting` sur SON webhook et non plus sur le webhook d'instance
   (qui reste le repli). Les tests `hooks.test.ts` ont été adaptés.
5. **`notify(…, binding?)`** : 4ᵉ paramètre ajouté au contrat — `orchestrator.ended` part après le
   désabonnement de `destroy()` ; sans la config courante, le webhook Discord ne recevait plus rien.
6. **`reactionDecisions` distinct de `reactions`** : « savoir poser une réaction » (outil `connector.react`) ≠
   « remonter les réactions humaines sur une carte ». Le rendu d'approbation s'appuie sur le second.
7. **`pushToLeadInbox` renvoie `{ delivered }` et la souscription expose `isAuthorAllowed`** : nécessaires
   pour ne poser ⏳ que si l'hôte a livré, et pour le rejet précoce (exigence Slack/Hermes).
8. **v1 garde son `sourceKind`** (v2 : forcé au type) : `discord-agent` déclare `'discord'` et ses leads
   s'appuient sur l'alias `discord_message_id`.
9. **Discord intégré : réponse uniquement** (pas de boutons ni de réactions-décisions) : comportement inchangé ;
   le contrat les permet, Discord pourra les ajouter (intent `GuildMessageReactions` / interactions).
10. **Pas de recopie de `discord_message_id` vers `approval_messages`** : remplacée par une lecture de secours
    (même effet, sans jointure rôle → connexion au boot). Ne concerne que les approbations en attente au
    moment de la mise à jour.
11. **Invariant du pool « une équipe reste sur son token »** remplacé par le recâblage à chaud (décision 4).
12. **Le registre porte les liaisons** (`registry.subscribe/unsubscribe/unsubscribeAll`) plutôt que le spawner
    appelle les providers directement : une seule source de vérité pour « est lié », y compris après un
    `dispose` de plugin.
13. **`approval.discordNotify`** reste accepté par l'API et agit comme interrupteur général du rôle (il coupe
    toutes les cartes) ; la migration le replie dans les connexions puis le retire.
14. **Statut dans l'UI agrégé par rôle** (`GET /roles/:id/connectors/status`) : la page des rôles n'a pas de
    contexte d'équipe.
15. **`slack-bridge` reste en v1** (hors périmètre) ; il continue de fonctionner via l'enveloppe.

## 6. Tests ajoutés

| Fichier | Couvre |
|---|---|
| `server/src/modules/roles/connectors-v2.test.ts` | normalisation, ids déterministes, migration idempotente + ids stables d'un boot à l'autre, `discordNotify` replié, écritures fail-closed, écouteur partagé, `isAuthorAllowed` |
| `server/test/integration/connectors-v2-roles.test.ts` | 2 connexions même type → la sentinelle restaure le secret de **la bonne** ; id inconnu / doublon / changement de type → 400 ; sentinelle sur nouvelle connexion → 400 ; type non enregistré conservé (et masqué) ; liste blanche validée/préservée ; endpoint « Tester » (secrets masqués complétés) et statut |
| `server/src/modules/plugins/connector-registry.test.ts` (+) | v1 : 2ᵉ connexion refusée, statut `error` ; v2 : deux souscriptions pour un même orch, `unsubscribe` ciblé ; subscribe qui lève ; dispose |
| `server/src/modules/plugins/connector-send-seam.test.ts` (+) | transmission générique de TOUTES les méthodes v2 via le guard, méthodes absentes non inventées, méthode qui lève |
| `server/test/integration/connectors-v2-spawner.test.ts` | abonnement de toutes les connexions ; rattachement rétroactif de toutes ; PATCH → diff subscribe/unsubscribe/réabonnement, champs vivants sans réabonnement ; liste blanche (refus par défaut, liste, `inbound:false`) + origine estampillée ; fan-out après `destroy()` |
| `server/src/modules/discord/pool.test.ts` (+) | 2 tokens pour un orch sans fuite de refcount ; même token sur 2 canaux ; changement de token à chaud |
| `server/src/modules/discord/bot.test.ts` (+) | auteur autorisé livré via l'hôte + ⏳ ; auteur refusé : ni livraison, ni approbation, ni ⏳ |
| `server/src/modules/discord/connector.test.ts` | routage par connexion, notify webhook > bot > false, settle en réponse |
| `server/src/modules/mcp/inbox-source.test.ts` | `source` générique Slack avec `thread_id`, alias Discord |
| `server/test/integration/auto-resume.test.ts` (+) | aller-retour SQLite des colonnes d'origine v2 |
| `server/src/modules/mcp/connector-tools.test.ts` | `chunkMessage` (limite, blocs de code) ; `connector.send` cible implicite, `AMBIGUOUS_CONNECTOR`, `UNKNOWN_CONNECTOR`, worker hors fil, `NO_CONNECTOR` ; `react` (emoji réservé) ; `create_thread` `UNSUPPORTED_CAPABILITY` ; `list` |
| `server/src/modules/orchestrator/preamble.test.ts` (+) | section « connexions » lead uniquement, absente sans connexion |
| `server/src/modules/notify/fanout.test.ts` | une connexion en échec / bloquée ne bloque pas les autres ; filtres `notify` ; repli ; `muteUntil` de l'instance ; v1 ignorés |
| `server/src/modules/approvals/channel-approvals.test.ts` | carte sur 2 connexions (rendu par capacité), décision sur l'une → `settleApproval` sur l'autre, 2ᵉ décision `already_resolved` ; auteur non autorisé refusé ; corrélation par connexion ; `approvals:false` → rien |
| `server/src/modules/plugins/config-schema.test.ts` (+) | `format: url/textarea`, `x-helpUrl` https uniquement |
| `web/src/components/ConnectorListEditor.test.tsx` | ajout d'une connexion (fail-closed), suppression, connexion orpheline conservée, bandeaux, validation |

Tests existants adaptés au nouveau format : `test/integration/roles.test.ts`, `test/integration/connectors.test.ts`,
`spawner/approval-resolver-toggle.test.ts`, `http/routes/hooks.test.ts` (routage de `session.waiting`),
`discord/bot.test.ts` (entrée enrichie de `authorId`), `web/.../rightPanelAdapters.test.ts`, `RoleDialog.test.tsx`
(stub de `listConnectorTypes`). `approvals/discord-notify.test.ts` est supprimé avec son module (remplacé par
`channel-approvals.test.ts`).

## 7. État final vs référence

Référence (avant tout changement, Windows, `corepack pnpm`) : typecheck OK ; lint 0 erreur / 8 avertissements ;
tests **146 échecs / 4312 réussites (4458)**, 30 fichiers en échec — tous environnementaux (chemins Windows,
`npm`/`ssh`/bash absents : `providers/*`, `updates/*`, `ssh-exec`, `skills/installer`, `plugins-installer`,
`examples/gemini-api|novelai`…), aucun dans les zones connecteurs.

### 7.1 Exécution finale

- `pnpm typecheck` : **OK** (server, web, plugin-sdk).
- `pnpm lint` : **0 erreur / 8 avertissements** — les mêmes 8 avertissements `react-hooks/exhaustive-deps` que la référence.
- `pnpm test` complet : **interrompu** par Claude Code pour manque de mémoire sur la machine (relance non faite,
  conformément à la consigne). Dans la partie exécutée, 14 fichiers en échec, **tous présents dans la référence
  avec exactement le même nombre d'échecs** (providers/*, updates/*, examples gemini-api/novelai, crons,
  plugins-installer, providers) ; aucun nouveau fichier en échec.
- Suites ciblées lancées à chaque étape, toutes vertes (hors échec de référence `codegraph-tools` lié aux
  chemins Windows) : `roles`, `plugins`, `spawner`, `discord`, `approvals`, `notify`, `mcp`, `orchestrator/preamble`,
  `http/routes/hooks`, `test/integration/{roles,connectors,connectors-v2-*,auto-resume,plugins-mailbox}`, et toute
  la suite `web` (1155 + 5 tests verts).
- **À refaire** : un `pnpm test` complet sur une machine disposant de plus de mémoire, pour confirmer
  « 146 échecs de référence, aucun nouveau ».

## 8. Points à vérifier en priorité par les relecteurs

1. **Sécurité de la liste blanche Discord** : `bot.ts` (refus avant approbation et livraison), `channel-resolver.ts`
   (refus d'un auteur non listé, y compris façades v1 sans `authorId`), et la migration `allowAll: true` des
   connexions existantes (à durcir ensuite opérateur par opérateur).
2. **Recâblage à chaud** (`Spawner.rewireRole`) : enchaînement unsubscribe → subscribe sur changement de token,
   liaisons enregistrées avant l'appel provider, désactivation d'une connexion, suppression du rôle.
3. **Changement de routage de `session.waiting`** (§5.4) et notifications Discord « bot seul » (§5.3).
4. **Fan-out** : un `notify` de plugin qui renvoie `undefined` (ou qui a levé, avalé par le guard) compte comme
   livré et empêche le repli d'instance.
5. **Approbations multi-connexions** : bruit possible (une carte par connexion) ; message de règlement posté sous
   la carte Discord quand la décision vient d'ailleurs (nouveau comportement visible).
6. **Migration** sur une vraie base : ids déterministes, `approval.discordNotify` retiré du rôle ; une entrée de
   `connectors_json` mal formée (non-objet, sans `type`) est **supprimée** à la réécriture.
7. **Masquage des connexions orphelines** : toutes les chaînes sont masquées (affichage dégradé mais sûr).
8. **UI** : création d'un rôle depuis `NewOrchestratorDialog` → `RoleDialog` (éditeur partagé) ; libellés en
   anglais dans l'éditeur.

## 9. Tester Discord à la main

Prérequis : un bot Discord (intents *Message Content* activé), son token, l'id d'un canal où il est invité, et
votre id utilisateur Discord (mode développeur → clic droit → *Copier l'identifiant*).

1. **Rôle existant (migration)** : démarrer le serveur sur une base contenant un rôle Discord pré-v2 → log
   `boot.connectors_v2_migrated`. Dans *Roles › CONNECTORS*, la connexion apparaît avec son id `cn_…` et le
   bandeau rouge « open to everyone ». Redémarrer : l'id est identique.
2. **Comportement inchangé** : lancer une équipe du rôle ; écrire dans le canal → ⏳ sur le message, le lead le
   reçoit (`team.read_inbox` montre `source.kind: 'discord'`, `connector_id`, `discord_message_id`) ; le lead
   répond avec `discord.send_message` ou `connector.send` (sans `connector_id`).
3. **Liste blanche** : EDIT → décocher « allow everyone », saisir votre id → SAVE (sans redémarrer l'équipe).
   Un autre compte écrit : pas de ⏳, rien dans l'inbox (log `discord.bot.author_not_allowed`). Vous écrivez :
   livré.
4. **Deux connexions** : ajouter une 2ᵉ connexion Discord (autre canal, même bot ou autre bot) → SAVE : la
   2ᵉ est câblée à chaud (log `spawner.connector_wired_hot`) ; `connector.send` sans `connector_id` répond
   `AMBIGUOUS_CONNECTOR` ; avec l'id, le message part dans le bon canal ; `discord.send_message` répond aussi
   `AMBIGUOUS_CONNECTOR` (passer `connector_id`).
5. **Changement de token à chaud** : modifier le token d'une connexion → log `spawner.connector_rewired`,
   l'ancien bot s'arrête s'il n'a plus d'abonné (`discord.pool.bot_stopping_last_unsubscribed`).
6. **Approbations** : session en mode `default` qui demande une permission → une carte par connexion
   (approvals cochées). Répondre `oui` à la carte du canal A (auteur autorisé) → « Approuvé ✅. » ; la carte du
   canal B reçoit « ✔️ Approbation approuvée (discord · …) — cette carte est réglée. » ; répondre `non` ensuite
   → « ⚠️ Approbation déjà traitée ». Un auteur non autorisé qui répond : rien n'est résolu.
7. **Notifications** : arrêter l'équipe → `orchestrator.ended` sur le webhook de la connexion (embed), même
   après le détachement ; une connexion bot seule (nouvelle) reçoit un message texte.
8. **TEST** : bouton TEST d'une connexion avec token masqué → « OK — bot @nom ».
9. **Plugin désactivé** : avec un plugin connecteur activé puis désactivé, la connexion reste affichée en
   lecture seule (« provider … is not registered ») et survit à un SAVE de la section.

## 10. Correctifs post-revue (2026-12-10)

Rapports : relecture correction (B1, I1–I5, M1–M6), revue sécurité (M1–M3, F1–F8), vérification
installation/tests. Les tests de reproduction des relecteurs sont devenus des tests du dépôt.

| Point | Correctif | Commit | Tests |
|---|---|---|---|
| **B1** restart détruit la nouvelle liaison | `ConnectorRegistry` : chaîne d'opérations par clé (connexion, ou `(orch, type)` pour v1), appels provider émis tout de suite quand la clé est libre et dans l'ordre sinon ; `unsubscribeAll` ne reporte plus rien | `0ffa8d8` | `discord/connector-races.test.ts`, `connector-registry.test.ts` (restart v1) |
| **I3 + séc. M2** recâblage à chaud en course | plus de `.then` différé dans `rewireRole` ; génération par `(orchId, connectorId)` dans le registre (un subscribe dépassé est abandonné) ; `isCurrent` revérifié juste avant le bind (équipe encore vivante, config courante relue dans le rôle) | `0ffa8d8` | `connectors-v2-spawner` (2 éditions rapides, destroy pendant l'unsubscribe), registre (subscribe dépassé, `isCurrent`) |
| **I4** fuite de refcount au démarrage du bot | `DiscordBotPool` : génération par clé + compteur de démarrages en attente ; un subscribe dépassé n'enregistre rien et arrête le bot s'il n'a plus d'usager | `0ffa8d8` | `connector-races` (unsubscribe pendant start, A→B→C) |
| **I5** connexion v1 refusée fantôme | l'adaptateur v1 **lève** ; le registre retire la liaison et note l'échec (statut `error`, `failure()`), elle ne compte plus pour `AMBIGUOUS_CONNECTOR` et le recâblage la retente | `0ffa8d8` | registre + `connectors-v2-spawner` (relais après retrait de la 1ʳᵉ) |
| **séc. F2** abonnement non révoqué | drapeau `revoked` sur l'état de souscription (désabonnée, désactivée, re-liée, équipe détachée) : `pushToLeadInbox` → `reason:'revoked'`, `isAuthorAllowed` → false, résolveurs → `consumed:false` | `0ffa8d8` | `connectors-v2-spawner` |
| **M4** suppression de rôle | plus de recâblage sur suppression : les équipes vivantes gardent leurs connexions (texte de l'UI exact) | `0ffa8d8` | `connectors-v2-spawner` |
| **M6** commentaire faux | doc de `ConnectorRegistry.subscribe` réécrite (l'échec retire bien la liaison désormais) | `0ffa8d8` | — |
| **séc. F3** `allowAll` réintroduit à la lecture | migration **one-shot** (bit 2 de `PRAGMA user_version`) ; après elle, une entrée sans id est lue et réparée **fermée** (id + `access:{}`) avec un warn `roles.connectors_unidentified_repaired` | `36752fb` | `roles/connectors-v2.test.ts` |
| **M2** repli `discordNotify` | replié une seule fois (1ᵉʳ boot v2) et seulement pour un rôle **avec** connexions ; un rôle sans connexion garde `discordNotify:false` (pas d'embed vers le webhook d'instance) | `36752fb` | `roles/connectors-v2.test.ts` |
| **I1** `discord-agent` muet | `api.roles.create/update` (plugins = code de confiance) : connexion sans id ni `access`, type non-v2 → `allowAll` ; façades v1 : auteur refusé → `consumed:false` | `36752fb` | `plugins/connector-trust.test.ts`, `spawner/approval-resolver-toggle.test.ts` |
| **I2** duplication de rôle | `POST /roles { copyConnectorsFrom }` : secrets restaurés depuis le rôle source, nouveaux ids ; RolesPage DUPLICATE l'utilise | `36752fb` | `connectors-v2-roles` |
| **séc. F4** « Tester » | la sentinelle n'est complétée que si tous les champs non secrets sont identiques au stocké, sinon 400 `SECRET_REENTRY_REQUIRED` | `36752fb` | `connectors-v2-roles` |
| **séc. F7** webhook en clair | `webhookUrl` Discord = champ `password` (masqué, sentinelle restaurée par id) | `36752fb` | `connectors-v2-roles` |
| **séc. M1** `inbound:false` décide | carte **informative** (`render:'none'`, aucune action, « décide depuis le web ») et le résolveur refuse toute décision venant d'une connexion `inbound:false` | `f924af6` | `channel-approvals.test.ts` |
| **séc. F1** repli inter-connexions | repli `discord_message_id` seulement pour une approbation SANS ligne `approval_messages` (cartes d'avant la migration) ; la colonne n'est plus écrite pour les nouvelles cartes | `f924af6` | `channel-approvals.test.ts` |
| **M3** cartes `discord-agent` en attente | le repli couvre aussi les types v1 | `f924af6` | `channel-approvals.test.ts` |
| **M5** carte réglée tardive | carte posée alors que l'approbation est déjà décidée → réglée immédiatement | `f924af6` | `channel-approvals.test.ts` |
| **M1** échec plugin = livré | les appels gardés qui lèvent rejettent `ConnectorCallFailedError` (repli du fan-out, `CONNECTOR_REACTION_FAILED`, subscribe en erreur) ; `status` qui lève → `'error'` | `f924af6` | `connector-send-seam.test.ts` |
| **séc. F5** mentions | `allowedMentions: { parse: ['users'] }` sur tous les envois du bot ; `neutralizeMentions` sur le texte de règlement | `f924af6` | `bot.test.ts`, `channel-approvals.test.ts` |
| **séc. M3** `thread_id` non contrôlé | `DiscordBotService.sendMessage/addReaction` exigent un fil dont le parent est le canal lié (refus du canal lui-même, d'un autre canal, d'un fil d'un autre canal) → `THREAD_NOT_IN_CHANNEL` ; couvre `connector.*` et `discord.*` ; exigence écrite dans le contrat | `4784627` | `bot.test.ts` |
| **séc. F6** obligations plugin | `docs/plugins.md` §6.5 (ignorer ses messages et ceux des bots, `authorId` stable, valider `threadId/replyTo/messageId`, mentions, `unsubscribe`, plugins = code de confiance) | `4784627` | — |
| **Installation** (Slack installable) | `plugins/deps.ts` : `npm install --omit=dev --ignore-scripts` dans un dossier temporaire sur une copie du package.json **sans devDependencies**, `node_modules` déplacé ensuite ; utilisé par npm/git/upload ; pour dir/scan, installation à l'activation si `dependencies` non vide et `node_modules` absent | `62c7022` | `plugins/deps.test.ts` (copie de `examples/plugins/slack-bridge`, npm simulé) ; vérifié à la main avec le vrai npm : dépendances installées, `index.js` importé |

Non traité : séc. F8 (exposition des résumés d'approbation sur toutes les connexions), signalé comme non
vulnérable, sans demande de correction. Effet visible de F7 : le panneau de droite affiche `•••` à la place
de l'URL du webhook.

### 10.1 Tests après correctifs

- `pnpm typecheck` : OK. `pnpm lint` : 0 erreur, les 8 avertissements de référence.
- Suites ciblées après chaque groupe : vertes (connecteurs, Discord, approbations, plugins, spawner, rôles, MCP,
  notify, hooks, intégration `connectors*`/`roles`), hors échec de référence `codegraph-tools`.
- Projet `web` complet (après le dernier changement web, groupe B) : **61 fichiers, 1156 tests, 0 échec**.
- Projet `server` complet (`--maxWorkers=2`) : **interrompu** par Claude Code pour manque de mémoire, avant le
  résumé final. Le rapporteur vitest n'affiche que les fichiers en échec : les 26 fichiers en échec du serveur
  sont tous dans la référence avec exactement le même nombre d'échecs, et aucun autre fichier n'est en échec,
  y compris en `test/integration/*` (atteint).
- **À refaire** : un run `server` complet sur une machine avec plus de mémoire, pour confirmer formellement les
  119 échecs serveur de référence et aucun nouveau.

## 11. Correctifs de la revue n°2 (2026-12-10)

Rapport : revue n°2 des correctifs post-revue (N1–N4, F4 partiel, points mineurs). Son test de reproduction
N1 est devenu un test du dépôt.

| Point | Correctif | Commit | Tests |
|---|---|---|---|
| **N1 / I5** subscribe qui échoue | l'adaptateur v1 n'enregistre plus la connexion comme liée si `subscribeOrch` lève, et appelle `unsubscribeOrch` en best-effort ; pour un provider v2, le registre appelle `unsubscribe` en best-effort (borné) après un subscribe qui a levé ou expiré, pour libérer l'état partiel du plugin. La 2ᵉ connexion v1 prend le relais | `923175e` | `connector-registry.test.ts` (v1 : 1ʳᵉ en échec puis 2ᵉ `ready` ; v2 : unsubscribe de nettoyage) |
| **N3** opération sans fin | chaque opération de la file par clé (subscribe, unsubscribe, detach) est bornée : `SWARM_OS_CONNECTOR_OP_TIMEOUT_MS`, 60 s par défaut. À l'expiration, l'opération est en échec (statut `error`, `failure()` « timed out ») et la file passe à la suivante | `923175e` | `connector-registry.test.ts` (subscribe qui ne se résout jamais) |
| **Mineur** générations | compteur monotone unique (registre et pool Discord), entrée purgée après l'unsubscribe d'une connexion ou le détachement d'une équipe | `923175e` | registre, `pool.test.ts` |
| **séc. F4** PATCH et duplication | la sentinelle d'un secret stocké n'est complétée que si aucun champ de **destination** n'a changé : champ `format: 'url'` (ou `uri`, normalisé en `url`) ou nom finissant par `Url`, `Host` ou `Endpoint`. Sinon 400 `SECRET_REENTRY_REQUIRED`. Même règle pour PATCH, `POST /roles {copyConnectorsFrom}` et « Tester » ; les autres champs sont libres (Tester était plus strict, il est aligné) | `541d9ca` | `connectors-v2-roles` (Tester, PATCH, duplication) |
| **Mineur** bit de migration | posé seulement si **toutes** les lignes ont migré ; sinon `roles.connectors_migration_incomplete` (error) et nouvelle tentative au boot suivant (migration idempotente) | `82f5172` | `roles/connectors-v2.test.ts` |
| **Mineur** JSDoc | `hasMigrationBit` / `setMigrationBit` déplacées au-dessus du JSDoc de `migrateModelAliases` | `82f5172` | — |
| **N2** installation à l'activation | plus d'installation sur le chemin d'activation : `enable` et le boot rendent la main tout de suite avec le statut `installing`, l'installation tourne en arrière-plan et le plugin s'active à la fin. Un échec laisse le plugin en `error` (sortie npm dans `last_error`) et un marqueur `.swarm-deps-failed` : pas de nouvelle tentative au boot, seulement sur un `enable` explicite. Un `node_modules` existant n'est jamais supprimé ni réinstallé. Les dépendances `file:` / `link:` relatives sont réécrites en chemins absolus depuis le dossier du plugin. UI : statut `INSTALLING` | `a263aea` | `plugins/deps.test.ts` (boot non bloqué, échec non retenté au boot, re-enable, `node_modules` conservé, `file:`) |
| **N4** changements visibles | `CHANGELOG.md` « Unreleased » (mentions, `thread_id`, webhook masqué, allow-list, retour arrière vers master) ; guide de déploiement (fr/en) : `/data` doit appartenir à l'utilisateur `node` | commit docs (ce commit) | — |

Décision prise : l'installation est « en arrière-plan » aussi pour un `enable` manuel (l'API répond
`installing` au lieu d'attendre npm) ; le choix est le même partout pour ne pas avoir deux comportements.
Les installations npm/git/upload restent synchrones (elles l'étaient déjà, hors boot).

### 11.1 Tests après la revue n°2

- `pnpm typecheck` : OK. `pnpm lint` : 0 erreur, les 8 avertissements de référence.
- Suites serveur ciblées (plugins, discord, roles, approvals, notify, mcp, spawner, db) : 46 fichiers,
  500 tests verts, 1 échec de référence (`codegraph-tools`).
- Suites serveur ciblées, 2ᵉ lot (orchestrator, routes HTTP, intégration `connectors*`, `roles*`, `plugins*`) :
  57 fichiers, 1144 tests verts, 16 échecs, tous de référence avec le même nombre par fichier (`skills` 3,
  `host-shell` 1, `ssh-exec` 8, `plugins-installer` 4 : `spawnSync npm ENOENT` / environnement Windows).
- Web : `ConnectorListEditor` vert ; typecheck web OK avec le nouveau statut `installing`.
- Aucun processus vitest laissé actif.

## 12. Correctifs de la revue n°3 (2026-12-10)

Rapport : revue n°3 (N5–N8 + un point mineur). Les reproductions `r3/timeout.test.ts` sont devenues des tests du
dépôt.

| Point | Correctif | Commit | Tests |
|---|---|---|---|
| **N5 / N6** subscribe qui dépasse le délai puis finit tard | le nettoyage est **chaîné sur la promesse d'origine** : quand elle se termine (succès ou échec), le registre met un `unsubscribe` dans la file de la connexion, donc **après** la liaison tardive. Si un subscribe plus récent de la même connexion a eu lieu entre-temps, il garde la main et rien n'est défait (warn `connector_late_subscribe_superseded`). L'adaptateur v1 défait aussi une liaison terminée après un détachement d'équipe. Plus de liaison fantôme, ni dans l'adaptateur v1 ni dans le plugin | `ced987d` | `connector-registry.test.ts` (v1 : c2 prend le relais ; v2 : unsubscribe après la fin réelle, y compris après destroy ; subscribe plus récent conservé), `connector-races.test.ts` (Discord : démarrage lent neutralisé) |
| **N7** uninstall / réinstallation pendant `installing` | `uninstall` et `commitInstall` annulent le job : son résultat est ignoré (pas d'activation, pas de marqueur, pas de `last_error`). `installPluginDeps` ne déplace `node_modules` que si le `package.json` du plugin est encore celui de départ : un dossier supprimé n'est jamais recréé (plus de `cpSync` vers un parent absent), et des dépendances résolues pour un ancien `package.json` sont jetées | `2b739f6` | `deps.test.ts` (dossier supprimé, `package.json` remplacé, uninstall côté hôte) |
| **Mineur** `last_error` npm | le runner des dépendances garde les premières lignes utiles `npm ERR!` / `npm error` (au plus 8), pas la fin tronquée | `2b739f6` | `deps.test.ts` (`summarizeNpmErrors`) |
| **N8** ligne qui lève à chaque boot | une ligne **illisible** (JSON corrompu) est mise en quarantaine : laissée telle quelle, error `roles.connectors_migration_quarantined`, lue « sans connexion » avec `connectorsUnreadable: true` (bandeau d'avertissement dans l'UI), et comptée comme traitée : le bit est posé. Seul un **échec d'écriture** (transitoire) garde le bit non posé. Le repli `discordNotify` ne s'applique plus qu'aux lignes **legacy** (connexions sans id) : un `discordNotify:false` enregistré sous v2 n'est jamais replié, même pendant un réessai | `38e2036` | `roles/connectors-v2.test.ts` (quarantaine, échec d'écriture puis réessai, pas de nouveau repli) |

Décisions prises :
- un échec d'écriture permanent (base non inscriptible) garde le bit non posé ; c'est sans conséquence pour le repli
  `discordNotify` (lignes legacy seulement) et le serveur est de toute façon inutilisable dans ce cas ;
- un subscribe plus récent qui croise un subscribe tardif garde la main, sans resynchronisation : l'ordre interne
  des deux appels côté plugin n'est pas observable par l'hôte (cas signalé par un warn) ;
- info de la revue non traitée : un paquet avec `bundleDependencies` **et** des dépendances ordinaires n'est pas
  complété quand `node_modules` existe (rare ; choix « ne jamais toucher un `node_modules` fourni » conservé).

### 12.1 Tests après la revue n°3

- `pnpm typecheck` : OK. `pnpm lint` : 0 erreur, les 8 avertissements de référence.
- Web : `RolesPage` et `ConnectorListEditor` verts.
- Suites serveur ciblées (plugins, discord, roles, approvals, notify, spawner, install-core, intégration
  `connectors*`, `roles*`, `plugins*`) : 47 fichiers, 533 tests verts, 4 échecs de référence
  (`plugins-installer`, `spawnSync npm ENOENT`). Aucun processus vitest laissé actif.

## 13. Correctifs de la revue n°4 (2026-12-10)

| Point | Correctif | Commit | Tests |
|---|---|---|---|
| **R1** perte de données (ligne en quarantaine) | `RoleStore.update` réécrit **tel quel** le `connectors_json` d'une ligne illisible quand le patch ne contient pas `connectors` (label, prompt, `api.roles.update` d'un plugin…) ; le drapeau `connectorsUnreadable` reste. Un patch qui fournit `connectors` remplace volontairement le contenu, avec un warn `roles.connectors_unreadable_replaced`. UI : l'éditeur de connexions demande une confirmation avant de remplacer des connexions illisibles ; les autres sections n'envoient jamais `connectors` | `ded5c1f` | `roles/connectors-v2.test.ts` (édition sans `connectors`, remplacement explicite), `connectors-v2-roles` (PATCH `{label}`) |
| **R2** subscribe tardif « dépassé » | quand un subscribe expiré finit **après** un subscribe plus récent de la même connexion, le registre (une fois la file de la connexion libre) désabonne la connexion côté provider puis **réapplique le subscribe courant** si la connexion est toujours liée : la dernière génération gagne côté plugin. Si un subscribe plus récent a lui aussi expiré, c'est sa propre fin qui règle l'état | `b9e4236` | `connector-registry.test.ts` (repro r4 : le plugin finit avec la nouvelle config) |
| **Bug master** token Discord invalide | `DiscordBotService.start` : si `login` échoue, le minuteur `ready` est annulé et la promesse marquée gérée (plus d'`unhandledRejection` ~15 s après) ; message clair (« the bot token is invalid », intents privilégiés). Le pool garde la dernière erreur de démarrage par token, la connexion passe `error` et `registry.failure()` renvoie la raison (repli sur un `failure()` du provider) | `599ee93` | `bot.test.ts` (échoue sans le correctif), `connector-races.test.ts` |

### 13.1 Tests après la revue n°4

- `pnpm typecheck` : OK. `pnpm lint` : 0 erreur, les 8 avertissements de référence.
- Suites ciblées (discord, registre, roles) et web (`RolesPage`, `ConnectorListEditor`) : vertes.
- **Intégration serveur complète** (`test/integration`, 25 fichiers, en 4 lots `--maxWorkers=2` / `1`) :
  281 tests, 275 verts, 6 échecs, **identiques à la référence master** fichier par fichier : `crons` 1,
  `providers` 1, `plugins-installer` 4 (environnement Windows : `npm ENOENT`, chemins). `connectors-v2-roles`,
  `connectors-v2-spawner`, `connectors`, `roles`, `hooks`, `auto-resume`, `plugins*` (hors installer), `rest-*`,
  `ws-*` : tous verts. Aucun processus vitest laissé actif.

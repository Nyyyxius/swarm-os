# Connecteurs de rôle : support des plateformes de Hermes Agent (synthèse)

Analyse du 2026-12-10. Un agent a étudié chaque plateforme ; les rapports détaillés sont dans ce dossier. Aucun code n'a été modifié.

## Constat

- Seul Discord apparaît dans « Connectors », pour deux raisons :
  - c'est le seul type enregistré au démarrage ;
  - `RoleDialog.tsx` code ses champs en dur.

  Le formulaire générique de `RolesPage` n'apparaît que si un plugin de connecteur est activé. `examples/plugins/slack-bridge` n'est pas livré dans l'image.
- Le stockage (`connectors_json`) accepte déjà plusieurs connexions du même type. En revanche, **aucune connexion n'a d'identifiant** et tout le reste raisonne par (équipe, type). Tous les agents ont relevé les mêmes défauts :
  - `routes/roles.ts` (~l.500) : le secret masqué `•••` est restauré depuis la **première** connexion du même type. Une 2ᵉ connexion hérite donc du jeton de la 1ʳᵉ.
  - `spawner/index.ts` (~l.456) : l'activation tardive d'un plugin ne recâble que la première connexion du type (`find`).
  - `subscribeOrch` / `unsubscribeOrch(orchId)` / `sendToOrchChannel(orchId, text)` ne permettent pas de désigner une connexion.
  - `team.read_inbox` ne transmet l'origine d'un message (id, fil) que pour Discord.
  - Les notifications système (`notifierFor`) ne partent que par le webhook Discord.
  - Les approbations sont stockées et formatées pour Discord (`discord_message_id`, `by: discord:`).
- **Sécurité (existant)** : le Discord intégré ne filtre pas les auteurs. Tout membre du canal peut parler au lead et **valider une approbation**.
- `slack-bridge` n'est pas utilisable en production :
  - il ouvre une connexion Socket Mode par équipe, or Slack ne livre chaque événement qu'à **une seule** de ces connexions ;
  - il n'a pas de liste blanche ;
  - il perd les fils (`thread_ts`) et les pièces jointes ;
  - ses versions de SDK sont dépassées ;
  - son outil s'appelle en réalité `slack-bridge.send`, pas `slack.send` comme l'annonce la doc.

## Socle commun : préalable à toute plateforme

Voir [00-architecture.md](00-architecture.md). Effort : **≈ 15 j**.

| Étape | Contenu | j |
|---|---|---|
| 1 | `id` stable par connexion, migration, préservation des secrets par `id` | 2 |
| 2 | API provider v2, clé `(orchId, connectorId)` dans le spawner, recâblage de toutes les connexions | 3 |
| 3 | Port de Discord en v2 | 1,5 |
| 4 | Origine générique dans la mailbox et dans `read_inbox` ; liste blanche appliquée par l'hôte (refus par défaut) | 1,5 |
| 5 | Outils MCP génériques `connector.list/send/react/create_thread` (alias `discord.*`), découpage des messages par l'hôte | 2 |
| 6 | Notifications envoyées à toutes les connexions du rôle | 1 |
| 7 | Approbations génériques : boutons, réactions et réponses, sur plusieurs connexions | 2,5 |
| 8 | UI `ConnectorListEditor` : « Ajouter une connexion », type, libellé, statut, « Tester » | 2,5 |
| 9 | Documentation et passage de `slack-bridge` en v2 | 1 |

Les étapes 1 et 2 bloquent tout le reste. Les étapes 3 à 8 peuvent ensuite avancer en parallèle.
Le rapport Slack chiffre un **sous-ensemble minimal** de ce socle à ≈ 2 j (étapes 1, 2 et 4 réduites) : c'est la voie la plus courte vers un Slack utilisable.

## Plateformes

| Plateforme | URL publique ? | Effort | Forme recommandée | Points durs | Rapport |
|---|---|---|---|---|---|
| **Slack** | Non (Socket Mode) | L ≈ 10 j, dont socle min. ; utilisable vers J+5 | **Intégré** | Une seule connexion par app token, liste blanche, fils | [slack.md](slack.md) |
| Telegram | Non (long polling) | M 6–8 j | Intégré (grammY) | Un seul client par token (409), mode confidentialité en groupe | [telegram.md](telegram.md) |
| Mattermost | Non (WebSocket) | M 4–5 j | Plugin officiel | Rattrapage après coupure | [mattermost.md](mattermost.md) |
| Matrix | Non (/sync) | M 4–5 j, L ≈ 8 j avec E2EE | Plugin | E2EE impossible avec `npm --ignore-scripts` | [matrix.md](matrix.md) |
| Email | Non (IMAP IDLE + SMTP) | M 6–7 j, L 11–12 j avec OAuth | Plugin | Vérif. SPF/DKIM de l'expéditeur, OAuth M365 | [email.md](email.md) |
| IRC | Non | S/M 3–4 j | Plugin | Identité (pseudo non authentifié), anti-flood | [irc.md](irc.md) |
| WhatsApp (Baileys) | Non | M 4–6 j | Plugin | CGU, risque de bannissement, appairage QR | [whatsapp.md](whatsapp.md) |
| WhatsApp Cloud API | **Oui** | S/M 3–4 j | Plugin (même plugin) | Fenêtre de 24 h, Meta interdit depuis le 15/01/2026 les assistants IA généralistes | [whatsapp.md](whatsapp.md) |
| Signal | Non (daemon signal-cli) | M 6–8 j | Plugin + conteneur annexe | Numéro dédié, JVM, daemon sans authentification | [signal.md](signal.md) |
| Microsoft Teams | Non en préversion (socket mode), oui en prod | M/L 7–10 j | Plugin officiel | Onboarding le plus lourd (tenant, admin) | [teams.md](teams.md) |
| Google Chat | Non (Pub/Sub pull) | M 5–7 j | Plugin (`plugins/google-chat`, fait) | Workspace payant et projet GCP avec facturation | [google_chat.md](google_chat.md), [implémentation](google-chat-implementation.md) |
| SMS (Twilio) | Non en polling | M 4–6 j | Plugin | Coût, accents → 70 car./segment, 10DLC (US) | [sms.md](sms.md) |
| LINE | **Oui** | M 4–6 j | Plugin | Push payant, reply token ≈ 60 s | [line.md](line.md) |
| BlueBubbles (iMessage) | Non, Mac joignable | M 4–6 j | Plugin | Mac allumé, Apple ID dédié, Private API | [bluebubbles.md](bluebubbles.md) |
| Photon (iMessage) | Non | M 3–4 j | Plugin | Service tiers | [divers.md](divers.md) |
| SimpleX | Non (daemon local) | M 5–7 j | Plugin + conteneur annexe | Licence AGPL, 1 client par daemon | [simplex.md](simplex.md) |
| ntfy | Non | S 1–2 j | Notifier intégré | Pas d'identité ni de fils | [divers.md](divers.md) |
| Webhook sortant / entrant | Sortant non / entrant oui | S 1 j / M 2–3 j | Intégré / plugin | — | [divers.md](divers.md) |
| A2A | Oui en entrant | M/L 4–6 j | Plugin (API, pas un canal humain) | Version du protocole | [divers.md](divers.md) |
| Home Assistant | Non (LAN) | S 2–3 j | Plugin | — | [asie-et-home-assistant.md](asie-et-home-assistant.md) |
| Feishu/Lark, Weixin, DingTalk, WeCom, QQ, Yuanbao | Non | M à L, > 30 j au total | Plugins, **non prioritaires** | Comptes chinois, jetons de réponse qui expirent | [asie-et-home-assistant.md](asie-et-home-assistant.md) |
| À écarter | — | — | api_server, Buzz, Raft | — | [divers.md](divers.md) |

## Ordre recommandé

1. **Socle, étapes 1, 2 et 4**, plus une **liste blanche pour Discord** (correctif de sécurité).
2. **Slack intégré**, avec le manifest et l'onboarding de `slack.md`.
3. Fin du socle : MCP générique, notifications et approbations envoyées à toutes les connexions, UI multi-connexions.
4. Telegram (intégré), puis Mattermost et Matrix (plugins officiels).
5. À la demande : Email, Teams, Google Chat, SMS, Signal, WhatsApp, iMessage, IRC, etc.

## Décisions prises (2026-12-10)

- **Chaque connecteur est un plugin installable** (pas d'intégré pour les nouvelles plateformes, y compris Slack). Le socle doit donner aux plugins tout ce que le Discord intégré fait aujourd'hui de l'intérieur : envoi, réaction, fil, notifications système, approbations, origine des messages, liste blanche.
  - Les plugins connecteurs officiels vivent dans `plugins/<nom>/` à la racine du dépôt (pas dans `examples/`). On les installe comme n'importe quel plugin (git + subdir, upload, dossier) ; ils ne sont pas compilés dans l'image.
  - Discord reste intégré pendant le socle mais passe sur le contrat v2. Son extraction en plugin (`plugins/discord`) vient **après** Slack.
- **Liste blanche** appliquée par l'hôte. Une nouvelle connexion refuse tout tant que personne n'est autorisé. Les connexions Discord existantes sont migrées avec `allowAll: true`, et l'UI affiche un avertissement.
- **Approbations** postées sur toutes les connexions du rôle dont le réglage `approvals` est actif (actif par défaut). La première décision l'emporte ; les autres messages sont marqués réglés.
- **Changement de jeton ou de config** appliqué à chaud aux équipes vivantes (recâblage différentiel).
- **Outils MCP génériques** `connector.list/send/react/create_thread` avec `connector_id`. Les outils `discord.*` deviennent des alias dépréciés.
- Le schéma de config reste plat (scalaires). La liste blanche est une chaîne séparée par des virgules.

## Décisions à prendre (historique)

- Liste blanche à **refus par défaut** pour les nouvelles connexions. Pour les connexions Discord existantes, conserver `allowAll: true` à la migration (avec un bandeau d'avertissement) ou durcir tout de suite ?
- Approbations envoyées sur **toutes** les connexions du rôle, ou seulement sur une connexion « principale » ?
- Un changement de jeton s'applique-t-il aux équipes déjà lancées (recâblage à chaud) ?
- Plateformes intégrées (Discord, Slack, Telegram) ou plugins officiels pré-installés pour les autres ?

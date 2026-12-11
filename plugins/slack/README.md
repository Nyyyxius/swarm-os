# Plugin Slack pour swarm-os

Connecteur Slack officiel : il relie un canal Slack au lead d'une équipe swarm-os.
Il passe par **Socket Mode** : swarm-os ouvre une WebSocket **sortante** vers Slack, il ne faut
donc ni URL publique ni webhook entrant. Il fonctionne derrière un NAT ou dans Docker.

Ce qu'il apporte (contrat connecteur v2, `docs/plugins.md` §6) :

- un type de connexion `slack`, utilisable **plusieurs fois par rôle** (un canal par connexion) ;
- **une seule connexion Socket Mode par app token**, partagée par toutes les connexions et toutes
  les équipes qui l'utilisent. Slack ne livre chaque événement qu'à une seule socket d'une app :
  ouvrir une socket par équipe ferait perdre des messages. Si deux connexions écoutent le même
  canal, chacune reçoit le message ;
- en entrée : les messages du canal et de ses fils, plus les mentions `@swarm-os`. Les messages du
  bot lui-même et des autres bots sont ignorés, ainsi que les éditions, suppressions et arrivées.
  L'auteur est identifié par son id Slack (`U…`), contrôlé par la liste blanche de l'hôte. Les
  pièces jointes sont listées (nom, type, taille, lien `url_private`). Une réaction ⏳ confirme que
  le lead a bien reçu le message ;
- en sortie, via les outils de l'hôte `connector.send`, `connector.react` et
  `connector.create_thread` : conversion Markdown → mrkdwn, réponses dans les fils, réactions.
  Aucune mention de masse ne peut partir (`<!channel>`, `<!here>`, `<!everyone>`, groupes) ;
- les notifications système (session en attente, équipe terminée, sortie anormale, budget) ;
- les **cartes d'approbation** avec boutons *Approuver* / *Approuver (ne plus demander)* /
  *Refuser*, et en repli les réactions ✅ ♾️ ❌ ou une réponse dans le fil de la carte
  (`oui` / `non` / `ne plus demander`). Une fois la décision prise, les boutons sont remplacés
  par « Approuvé par X » ;
- un statut par connexion (`ready`, `connecting`, `error`) avec la raison de l'erreur, une
  reconnexion automatique et un rattrapage des messages manqués pendant une coupure.

Prérequis : swarm-os avec le socle connecteurs v2, Node ≥ 22 (l'image Docker utilise Node 24).
Dépendances npm : `@slack/socket-mode` 3.x, `@slack/web-api` 8.x et `undici` 7.x, en JavaScript pur,
sans module natif. `undici` est une dépendance « peer » obligatoire de `@slack/socket-mode` 3.x, qui
accepte les versions 7 et 8. La version 7 est retenue parce qu'elle fonctionne sur tout Node ≥ 22,
alors que la version 8 exige Node ≥ 22.19.

---

## 1. Installer le plugin

Trois méthodes sont possibles. Dans tous les cas, activez ensuite le plugin (**Plugins › slack ›
ENABLE**) en accordant la capacité `connectors`. Les dépendances npm s'installent alors en
arrière-plan (statut `INSTALLING`), puis le plugin passe à `ENABLED`.

**a. Depuis git (sous-dossier du dépôt)**

```bash
curl -X POST http://<hôte>:8787/plugins/install \
  -H "X-Auth-Token: $SWARM_OS_TOKEN" -H 'Content-Type: application/json' \
  -d '{"source":"git","url":"https://github.com/Nyyyxius/swarm-os","ref":"master","subdir":"plugins/slack"}'
```

`ref` doit être une branche ou un tag, pas un SHA. Une mise à jour (*Upgrade*) reclone la même
référence.

**b. Upload d'une archive `.tgz`**

```bash
cd plugins/slack && npm pack          # produit swarm-os-plugin-slack-1.0.0.tgz (sans les tests)
curl -X POST "http://<hôte>:8787/plugins/upload?name=slack" \
  -H "X-Auth-Token: $SWARM_OS_TOKEN" -H 'Content-Type: application/gzip' \
  --data-binary @swarm-os-plugin-slack-1.0.0.tgz
```

**c. Dossier + scan**

Copiez le dossier `plugins/slack` dans le répertoire des plugins (`/data/plugins/slack` dans
l'image Docker), puis cliquez sur **Scan** dans la page Plugins (ou `POST /plugins/scan`).

### Migration depuis l'exemple `slack-bridge`

Un seul plugin à la fois peut fournir le type `slack`. Si `slack-bridge` est actif, l'activation de
`slack` est refusée (HTTP 422, `last_error` : « connector type 'slack' is already provided by plugin
'slack-bridge' — disable that plugin first »), et l'inverse est vrai aussi. Pour migrer :

1. **Plugins › slack-bridge › DISABLE** ;
2. **Plugins › slack › ENABLE** (capacité `connectors`).

Les connexions Slack existantes des rôles sont reprises telles quelles : leur champ `channel` est lu
comme `channelId`. Une **nouvelle** connexion, ou une ancienne qu'on modifie dans l'éditeur, doit
renseigner `channelId`, car le formulaire l'exige. Les équipes en cours sont reliées à chaud. Ouvrez ensuite chaque connexion pour
renseigner sa liste blanche : les connexions d'avant la v2 ont été migrées en « ouvert à tous »,
avec un bandeau rouge.

---

## 2. Créer l'app Slack

1. Ouvrez <https://api.slack.com/apps?new_app=1>, choisissez **From a manifest**, sélectionnez le
   workspace, puis collez ce manifest (YAML) :

   ```yaml
   display_information:
     name: swarm-os
     description: Relie un canal Slack au lead d'une équipe swarm-os.
     background_color: "#111827"
   features:
     bot_user:
       display_name: swarm-os
       always_online: true
   oauth_config:
     scopes:
       bot:
         - chat:write          # poster, chat.update (cartes d'approbation), messages éphémères
         - channels:history    # messages des canaux publics, fils, rattrapage
         - groups:history      # idem pour les canaux privés
         - channels:read       # conversations.info (vérification du canal public)
         - groups:read         # conversations.info (canal privé)
         - app_mentions:read   # événement app_mention
         - reactions:write     # ⏳ et connector.react
         - reactions:read      # approbation par réaction ✅ ♾️ ❌
         - users:read          # nom des auteurs (users.info), bots.info (contrôle app ↔ bot)
         - files:read          # détails des pièces jointes reçues
   settings:
     event_subscriptions:
       bot_events:
         - message.channels
         - message.groups
         - app_mention
         - reaction_added
     interactivity:
       is_enabled: true        # boutons Block Kit, livrés par Socket Mode (pas d'URL)
     org_deploy_enabled: false
     socket_mode_enabled: true
     token_rotation_enabled: false
   ```

   Le plugin n'envoie pas de fichiers : `files:write` est inutile. Les messages privés (DM) ne
   sont pas gérés, donc les scopes `im:*` ne sont pas nécessaires non plus.

2. **App token (`xapp-…`)** : *Basic Information › App-Level Tokens › Generate Token and Scopes*,
   ajoutez le scope **`connections:write`**, puis copiez le jeton `xapp-…`.

3. **Installation** : *Install App › Install to Workspace*, autorisez, puis copiez le **Bot User
   OAuth Token** (`xoxb-…`).

4. **Inviter le bot dans le canal** : dans Slack, ouvrez le canal et tapez `/invite @swarm-os`.
   Le bot doit être membre de **chaque** canal relié, y compris les canaux privés.

> **Une app Slack par instance swarm-os.** Si deux instances (dev et prod, ou un autre outil)
> utilisent la même app, Slack répartit les événements entre elles et chacune n'en reçoit qu'une
> partie, sans aucun message d'erreur. Créez une app par instance. En revanche, plusieurs rôles et
> plusieurs équipes d'une même instance peuvent partager la même app sans problème : le plugin
> ouvre **une seule** socket par app (repérée par l'id d'app `A…` contenu dans le jeton `xapp-`),
> même si les connexions utilisent deux app tokens différents de cette app. La même app installée
> dans deux workspaces fonctionne aussi, avec un bot token par workspace. Les messages sont routés
> par **id de canal** : un canal Slack Connect partagé entre deux workspaces garde le même id, et
> chaque connexion liée à ce canal reçoit le message une fois. La réaction ⏳ est posée par le bot de
> l'installation qui a reçu l'événement.

---

## 3. Récupérer l'id du canal

Clic droit sur le canal › **Copier le lien** : l'id termine l'URL, par exemple `C0123ABCDE` dans
`https://acme.slack.com/archives/C0123ABCDE`. On le trouve aussi en bas de la fenêtre *Détails du
canal*. Un id de canal public commence par `C`, un id de canal privé ancien par `G`.

---

## 4. Configurer la connexion dans un rôle

**Roles › (rôle) › CONNECTORS › + ADD CONNECTION › Slack (Socket Mode)** :

| Champ | Valeur |
|---|---|
| Libellé | nom de la connexion, visible du lead (`connector.list`, préambule) |
| App-level token | `xapp-…` |
| Bot token | `xoxb-…` |
| Channel ID | `C…` ou `G…` |

Les autres réglages sont communs à tous les connecteurs et appliqués par l'hôte : connexion
activée, réception des messages (*inbound*), notifications, cartes d'approbation.

**Liste blanche (obligatoire).** Une nouvelle connexion est **fermée** : aucun message n'est
transmis au lead et aucune décision d'approbation n'est acceptée tant que la liste est vide.
Saisissez les **ids de membre Slack** autorisés, séparés par des virgules (profil de la personne ›
⋮ › *Copier l'ID de membre*, par exemple `U0123ABCD`). N'utilisez pas les noms affichés : ils sont
modifiables par l'utilisateur. *Allow everyone* ouvre la connexion à tous les membres du canal, y
compris les invités Slack Connect. C'est déconseillé.

Cliquez sur **TEST** : le plugin vérifie le bot token (`auth.test`), l'app token
(`apps.connections.open`, la seule méthode qu'accepte un app token ; l'URL obtenue n'est pas
utilisée), que les deux jetons appartiennent à la même app (`bots.info`), le canal
(`conversations.info`) et la présence du bot dans le canal. Il répond par
exemple `OK — bot @swarm-os · workspace acme · #ops`.

Enregistrez. Les équipes du rôle qui tournent déjà sont reliées à chaud, sans redémarrage. Le
statut s'affiche sur la carte de la connexion.

### Réglages du plugin (Plugins › slack › config)

| Réglage | Défaut | Effet |
|---|---|---|
| Réaction ⏳ à la réception | oui | pose ⏳ dès que le message est livré au lead |
| Rattrapage après reconnexion | 50 | nombre maximal de messages relus par connexion après une coupure (1 à 200) |

---

## 5. Utilisation

- **Écrire au lead** : postez dans le canal ou dans un fil. Le lead voit le message dans
  `team.read_inbox`, avec `source.kind = 'slack'`, `connector_id`, `message_id` (le `ts` Slack),
  `thread_id` (le `thread_ts`) et `author_id` (l'id `U…`).
- **Réponse du lead** : `connector.send({ text, thread_id?, reply_to? })`. `reply_to` répond dans
  le fil du message visé. Le texte est converti en mrkdwn et découpé par l'hôte à 3 900
  caractères. `connector.create_thread({ name, from_message_id? })` crée un fil sous ce message,
  ou sous un nouveau message racine. `connector.react` pose ⏳ 👀 🔄 🙏 🎉.
- **Approbations** : cliquez sur un bouton de la carte, réagissez avec ✅ ♾️ ❌, ou répondez dans son
  fil. Seuls les membres de la liste blanche peuvent décider ; les autres reçoivent un message
  éphémère de refus. Une connexion dont la réception est coupée (*inbound* désactivé) reçoit une
  carte informative, sans bouton.

---

## 6. Dépannage

Le statut de la connexion (carte du rôle, ou `GET /roles/:id/connectors/status`) donne la raison
de l'erreur.

| Message | Cause | Correction |
|---|---|---|
| `the app token must start with xapp-` | un bot token ou un user token a été collé dans le champ app token | générez un app-level token avec `connections:write` |
| `the bot token must start with xoxb-` | user token (`xoxp-`) ou app token dans le champ bot token | copiez le *Bot User OAuth Token* |
| `the app token is invalid (invalid_auth)` | app token révoqué ou erroné | régénérez-le, puis enregistrez la connexion |
| `the bot token is invalid (invalid_auth)` | app désinstallée ou jeton erroné | réinstallez l'app et recopiez le `xoxb-` |
| `missing scope X on the bot token` (statut) | scope **requis** absent (`channels:read` / `groups:read` pour vérifier le canal) | ajoutez le scope, puis *Reinstall to Workspace* (le jeton ne change pas) ; le statut se rétablit dans les 5 minutes |
| `SLACK_MISSING_SCOPE: … reactions:write` (réponse à un outil) | scope d'une fonction **facultative** absent (réactions, `users:read`…) | la connexion reste `ready` : seule cette fonction échoue, et l'erreur n'est journalisée qu'une fois. Ajoutez le scope et réinstallez l'app |
| `the bot token and the app token do not belong to the same Slack app` | les deux jetons viennent de deux apps différentes | prenez le `xapp-` et le `xoxb-` de la **même** app (contrôle via `bots.info`, scope `users:read` ; sans ce scope, le contrôle est sauté) |
| `the bot is not a member of channel C…` | bot pas invité | `/invite @swarm-os` dans le canal : le statut repasse à `ready` tout de suite |
| `channel C… not found` | id erroné, ou canal privé sans le bot | vérifiez l'id ; pour un canal privé, invitez d'abord le bot |
| `network error … — retrying` | pas d'accès à `slack.com` (proxy, DNS) | vérifiez la sortie réseau ; la reconnexion est automatique |
| statut `connecting` qui dure | Socket Mode en reconnexion | normal pendant quelques secondes. Au-delà de 90 s, le plugin relance la connexion lui-même |
| les messages arrivent « un sur deux » | une autre instance utilise le même app token | une app Slack par instance (section 2) |
| rien n'arrive, pas de ⏳ | auteur hors liste blanche | ajoutez son id `U…` à la liste (log `slack.author_not_allowed`) |
| le plugin reste en `error` à l'activation | dépendances npm non installées | voir `last_error` ; réactivez le plugin pour relancer l'installation |

Les jetons ne sont jamais écrits dans les journaux. Les événements du plugin sont préfixés
`slack.` (`slack.connection_error`, `slack.socket_start_failed`, `slack.catch_up`…).

### Limites connues

- Les messages privés (DM) et les MPIM ne sont pas gérés.
- Le rattrapage relit l'historique du canal (`conversations.history`) après une vraie coupure, ou
  après une première connexion retardée (Slack injoignable au démarrage), depuis le dernier message
  vu par chaque connexion. Il couvre les messages racine et les réponses diffusées dans le canal,
  pas une réponse dans un fil plus ancien. Au-delà de « Rattrapage après reconnexion » messages,
  les plus anciens ne sont pas relus (avertissement `slack.catch_up_truncated`). Le simple
  rafraîchissement périodique de la socket par Slack ne déclenche aucun rattrapage. Après un
  redémarrage de swarm-os, aucun rattrapage n'a lieu.
- Un message long est découpé en plusieurs messages Slack de 4 000 caractères au plus, après
  conversion en mrkdwn. Il n'est jamais renvoyé automatiquement après un délai dépassé ou un 429,
  pour éviter les doublons. Si l'envoi échoue au milieu, l'erreur
  (`SLACK_PARTIAL_SEND`, ou `n/m chunk(s) already posted` côté hôte) indique combien de morceaux
  sont déjà postés, avec leur `ts`, et par quoi commence le texte non posté. L'agent renvoie
  seulement la suite. Les cartes d'approbation et les notifications ne sont pas relancées non plus :
  après une erreur passagère, l'hôte se rabat sur le notifier d'instance.
- **Enterprise Grid : non testé.** Le routage par id de canal ne dépend pas du `team_id` renvoyé
  par `auth.test`. Une installation au niveau de l'organisation devrait donc recevoir les messages,
  mais rien n'a été vérifié sur une vraie organisation Grid (ids `W…`, `enterprise_id`, canaux
  partagés entre workspaces).
- **Un second app token de la même app n'est vérifié qu'à l'usage.** Deux jetons `xapp-` de la même
  app partagent une socket, ouverte avec le premier. Un second jeton erroné mais portant le bon id
  d'app (`A…`) s'affiche donc `ready`, et n'échoue que le jour où la socket bascule sur lui, quand
  les connexions du premier jeton disparaissent : statut `error` « the app token is invalid ».
  Utilisez « Tester » après avoir saisi un nouveau jeton.
- **Sans le scope `users:read`, deux contrôles sont sautés**, avec un seul avertissement dans les
  logs (`slack.app_check_skipped`, `slack.optional_call_failed`) :
  - la cohérence entre l'app token et le bot token (`bots.info`) : une paire incohérente reste
    sourde, sans risque de sécurité ;
  - la détection des réactions posées par un autre bot (`users.info`) : sur une connexion *Allow
    everyone*, un autre bot pourrait décider une carte avec ✅. Gardez `users:read` (il est dans le
    manifest) et une liste blanche explicite.
- Les pièces jointes ne sont pas téléchargées. Le lien `url_private` exige le bot token, que
  l'agent n'a pas.
- Après un rechargement du plugin, une carte d'approbation encore ouverte reste décidable, mais
  son texte de règlement est générique (« 🔐 Approbation »).

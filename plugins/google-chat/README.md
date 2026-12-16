# Plugin Google Chat pour swarm-os

Connecteur Google Chat officiel : il relie un **espace** Google Chat, ou un **message direct**
avec l'app, au lead d'une équipe swarm-os. L'app Chat publie ses événements sur un topic
**Pub/Sub**, que swarm-os lit par un flux gRPC **sortant** (*streaming pull*). Il ne faut donc ni
URL publique ni webhook entrant. Il fonctionne derrière un NAT ou dans Docker.

Ce qu'il apporte (contrat connecteur v2, `docs/plugins.md` §6) :

- un type de connexion `google_chat`, utilisable **plusieurs fois par rôle** (un espace par
  connexion) ;
- **un seul abonné Pub/Sub par abonnement**, partagé par toutes les connexions et toutes les
  équipes qui l'utilisent. Pub/Sub ne livre chaque message qu'à un seul abonné d'un abonnement :
  ouvrir un abonné par équipe ferait perdre des messages. Si deux connexions écoutent le même
  espace, chacune reçoit le message ;
- en entrée : dans un espace, les messages qui **@mentionnent** l'app (c'est une règle de Google
  Chat) ; en message direct, tous les messages. Les messages des apps et des bots sont ignorés.
  L'auteur est identifié par son **id Google** (le nombre de `users/<id>`), contrôlé par la liste
  blanche de l'hôte. Les pièces jointes sont listées (nom, type, lien Drive ou Chat), jamais
  téléchargées. Livraison « au moins une fois » de Pub/Sub : les doublons sont éliminés ;
- en sortie, via les outils de l'hôte `connector.send` et `connector.create_thread` : conversion
  Markdown → syntaxe Chat, réponses dans les fils. Aucune mention de masse ne peut partir
  (`<users/all>` est neutralisé, comme tout balisage écrit par un agent) ;
- les notifications système (session en attente, équipe terminée, sortie anormale, budget), en
  cartes ;
- les **cartes d'approbation** (Cards v2) avec boutons *Approuver* / *Approuver (ne plus
  demander)* / *Refuser*, et en repli une réponse dans le fil de la carte (`oui` / `non` / `ne plus
  demander`). Une fois la décision prise, les boutons sont remplacés par « Approuvé par X » ;
- un statut par connexion (`ready`, `connecting`, `error`) avec la raison de l'erreur, et une
  reprise automatique du flux Pub/Sub. Les messages envoyés pendant une coupure restent dans
  l'abonnement et arrivent à la reconnexion.

Prérequis :

- un compte **Google Workspace** (Business, Enterprise, Education…) : un compte Gmail grand
  public ne peut pas créer d'app Chat ;
- un projet Google Cloud **avec la facturation activée** (Pub/Sub l'exige ; le coût est
  négligeable à ce volume) ;
- swarm-os avec le socle connecteurs v2, Node ≥ 22 (l'image Docker utilise Node 24).

Dépendances npm : `@google-cloud/pubsub` 6.x et `google-auth-library` 11.x, en JavaScript pur
(gRPC via `@grpc/grpc-js`), sans module natif. Environ 50 Mo dans `node_modules`.

Sortie réseau nécessaire : `oauth2.googleapis.com`, `chat.googleapis.com` et
`pubsub.googleapis.com` en HTTPS (443). Derrière un proxy, gRPC suit `grpc_proxy` / `https_proxy`.

---

## 1. Installer le plugin

Trois méthodes sont possibles. Dans tous les cas, activez ensuite le plugin (**Plugins ›
google-chat › ENABLE**) en accordant la capacité `connectors`. Les dépendances npm s'installent
alors en arrière-plan (statut `INSTALLING`), puis le plugin passe à `ENABLED`.

**a. Depuis git (sous-dossier du dépôt)**

```bash
curl -X POST http://<hôte>:8787/plugins/install \
  -H "X-Auth-Token: $SWARM_OS_TOKEN" -H 'Content-Type: application/json' \
  -d '{"source":"git","url":"https://github.com/Nyyyxius/swarm-os","ref":"master","subdir":"plugins/google-chat"}'
```

`ref` doit être une branche ou un tag, pas un SHA.

**b. Upload d'une archive `.tgz`**

```bash
cd plugins/google-chat && npm pack     # produit swarm-os-plugin-google-chat-1.0.0.tgz (sans les tests)
curl -X POST "http://<hôte>:8787/plugins/upload?name=google-chat" \
  -H "X-Auth-Token: $SWARM_OS_TOKEN" -H 'Content-Type: application/gzip' \
  --data-binary @swarm-os-plugin-google-chat-1.0.0.tgz
```

**c. Dossier + scan**

Copiez le dossier `plugins/google-chat` dans le répertoire des plugins
(`/data/plugins/google-chat` dans l'image Docker), puis cliquez sur **Scan** dans la page Plugins
(ou `POST /plugins/scan`).

---

## 2. Préparer Google Cloud

Tout se fait dans la console Google Cloud (<https://console.cloud.google.com>), dans **un** projet.
Remplacez `<projet>` par l'id du projet.

1. **APIs.** *APIs & Services › Library* : activez **Google Chat API** et **Cloud Pub/Sub API**.
2. **Topic.** *Pub/Sub › Topics › Create topic* : `chat-events` (sans abonnement par défaut). Dans
   l'onglet *Permissions* du topic, ajoutez le principal
   `chat-api-push@system.gserviceaccount.com` avec le rôle **Pub/Sub Publisher** : c'est le compte
   avec lequel Google Chat publie les événements.
3. **Abonnement.** *Pub/Sub › Subscriptions › Create subscription* : `chat-events-swarm`, topic
   `chat-events`, type de livraison **Pull**. Les valeurs par défaut conviennent (rétention 7 jours,
   délai d'acquittement 10 s). Son nom complet, à copier, est
   `projects/<projet>/subscriptions/chat-events-swarm`.
   **Un abonnement par instance swarm-os** : deux instances sur le même abonnement se partageraient
   les messages. Une seconde instance prend un second abonnement sur le même topic.
4. **Compte de service.** *IAM & Admin › Service accounts › Create* : `swarm-chat`, sans rôle sur
   le projet. Puis *Keys › Add key › JSON* : le fichier téléchargé est la clé à coller dans
   swarm-os. Gardez-le secret.
5. **Droit de lecture.** Sur l'abonnement `chat-events-swarm` (*Permissions*), donnez au compte
   `swarm-chat@<projet>.iam.gserviceaccount.com` le rôle **Pub/Sub Subscriber**.
6. **App Chat.** *APIs & Services › Google Chat API › Configuration* :
   - nom (`swarm-os`), URL d'avatar, description ;
   - si la case *Build this Chat app as a Google Workspace add-on* est proposée, **décochez-la**
     (app Chat classique, voir « Limites connues ») ;
   - *Interactive features* : activé ; *Join spaces and group conversations* : coché ;
   - *Connection settings* : **Cloud Pub/Sub**, topic `projects/<projet>/topics/chat-events` ;
   - *Visibility* : les personnes ou groupes du domaine qui pourront utiliser l'app ;
   - enregistrez.

   L'app Chat agit avec l'identité du projet : un compte de service **de ce projet** suffit pour
   poster, aucun rôle IAM n'est nécessaire pour l'API Chat.

Selon la politique du domaine, un administrateur Workspace doit parfois autoriser l'app
(*Admin console › Apps › Google Workspace › Google Chat › Chat apps*).

---

## 3. Ajouter l'app à un espace et trouver son id

- **Espace** : dans Google Chat, ouvrez l'espace › nom de l'espace › *Apps & integrations* ›
  *Add apps* › `swarm-os`, ou écrivez `@swarm-os` dans l'espace.
- **Message direct** : *Nouveau chat* › cherchez `swarm-os`.

L'**id de l'espace** se lit dans l'URL : `https://chat.google.com/room/AAAAxxxxxxx` ou
`https://chat.google.com/app/chat/AAAAxxxxxxx` → l'espace est `spaces/AAAAxxxxxxx` (pour un
message direct : `…/dm/XXXX` → `spaces/XXXX`). Le champ accepte aussi l'URL complète. Si le plugin tourne déjà avec une connexion sur le même abonnement, l'app
répond à son ajout par un message qui donne l'id de l'espace et votre id Google Chat.

---

## 4. Configurer la connexion dans un rôle

**Roles › (rôle) › CONNECTORS › + ADD CONNECTION › Google Chat (Pub/Sub)** :

| Champ | Valeur |
|---|---|
| Libellé | nom de la connexion, visible du lead (`connector.list`, préambule) |
| Clé du compte de service (JSON) | le contenu complet du fichier `.json` (ou ce contenu encodé en base64) |
| Abonnement Pub/Sub | `projects/<projet>/subscriptions/chat-events-swarm` |
| Espace | `spaces/AAAA…` ou l'URL de l'espace |

Plusieurs connexions (plusieurs espaces, plusieurs rôles) peuvent utiliser la même clé et le même
abonnement : un seul flux Pub/Sub est ouvert pour toutes.

Les autres réglages sont communs à tous les connecteurs et appliqués par l'hôte : connexion
activée, réception des messages (*inbound*), notifications, cartes d'approbation.

**Liste blanche (obligatoire).** Une nouvelle connexion est **fermée** : aucun message n'est
transmis au lead et aucune décision d'approbation n'est acceptée tant que la liste est vide.
Saisissez les **ids Google** autorisés, séparés par des virgules : ce sont des nombres d'une
vingtaine de chiffres (`112233445566778899000`), immuables, pas des adresses e-mail. Pour les
obtenir, le plus simple : la personne écrit à l'app (en message direct, ou en la mentionnant). Tant
qu'elle n'est pas autorisée, l'app lui répond **en privé** avec son id (au plus toutes les 6 h ;
réglage « Répondre en privé aux auteurs non autorisés »). L'id figure aussi dans le journal
`google_chat.author_not_allowed`. *Allow everyone* ouvre la connexion à tous les membres de
l'espace : c'est déconseillé.

Cliquez sur **TEST** : le plugin obtient un jeton d'accès avec la clé, vérifie que l'app est
membre de l'espace (`spaces.get`) et que le compte peut lire l'abonnement
(`testIamPermissions`). Il répond par exemple
`OK — account swarm-chat@<projet>.iam.gserviceaccount.com · space "Ops" (spaces/AAAA…) · subscription projects/<projet>/subscriptions/chat-events-swarm`.
Le test ne lit aucun message de l'abonnement.

Enregistrez. Les équipes du rôle qui tournent déjà sont reliées à chaud, sans redémarrage. Le
statut s'affiche sur la carte de la connexion.

### Réglages du plugin (Plugins › google-chat › config)

| Réglage | Défaut | Effet |
|---|---|---|
| Âge maximal d'un événement | 60 min | un événement resté plus longtemps dans l'abonnement (serveur arrêté, équipe à l'arrêt) est ignoré au lieu d'arriver en retard au lead. `0` : aucune limite |
| Répondre en privé aux auteurs non autorisés | oui | message privé donnant son id à un auteur hors liste blanche (au plus toutes les 6 h par espace et par personne) |

---

## 5. Utilisation

- **Écrire au lead** : en message direct, écrivez simplement ; dans un espace, **mentionnez
  l'app** (`@swarm-os fais ceci`). La mention elle-même est retirée du texte. Le lead voit le
  message dans `team.read_inbox`, avec `source.kind = 'google_chat'`, `connector_id`,
  `message_id` (`spaces/…/messages/…`), `thread_id` pour une réponse dans un fil
  (`spaces/…/threads/…`) et `author_id` (l'id Google).
- **Réponse du lead** : `connector.send({ text, thread_id?, reply_to? })`. `reply_to` répond dans
  le fil du message visé. Le texte est converti (gras, italique, code, liens) et découpé par l'hôte
  à 3 900 caractères. `connector.create_thread({ name, from_message_id? })` poste un message 🧵
  dans le fil de ce message, ou ouvre un nouveau fil. `connector.react` n'est pas disponible
  (`UNSUPPORTED_CAPABILITY`) : l'API Chat réserve les réactions aux utilisateurs.
- **Approbations** : cliquez sur un bouton de la carte. Chaque carte a son propre fil : une
  réponse `oui` / `non` / `ne plus demander` dans ce fil décide aussi (dans un espace, en
  mentionnant l'app). Seuls les membres de la liste blanche peuvent décider ; les autres reçoivent
  un message privé de refus. Une connexion dont la réception est coupée (*inbound* désactivé)
  reçoit une carte informative, sans bouton.

---

## 6. Dépannage

Le statut de la connexion (carte du rôle, ou `GET /roles/:id/connectors/status`) donne la raison
de l'erreur.

| Message | Cause | Correction |
|---|---|---|
| `the service account key is not valid JSON` | contenu tronqué, ou autre chose qu'une clé | recollez tout le fichier `.json` |
| `the service account key (…) was rejected (invalid_grant …)` | clé supprimée, compte désactivé, ou horloge du serveur fausse | créez une nouvelle clé JSON ; vérifiez l'heure du serveur |
| `no Chat app is configured in this service account's project` | l'app Chat n'est pas configurée, ou la clé vient d'un autre projet | section 2, étape 6, dans le projet du compte de service |
| `the Google Chat API is not enabled` | API désactivée | section 2, étape 1 |
| `space spaces/… not found, or the Chat app is not a member of it` | app pas ajoutée à l'espace, ou id erroné | ajoutez l'app (section 3) : le statut repasse à `ready` dès l'ajout |
| `the Chat app was removed from space …` | quelqu'un a retiré l'app | ajoutez-la de nouveau |
| `Pub/Sub: subscription … not found` | nom erroné, ou abonnement supprimé | copiez le nom complet `projects/…/subscriptions/…` |
| `… may not pull from … — grant … Pub/Sub Subscriber` | rôle manquant sur l'abonnement | section 2, étape 5 ; nouvel essai automatique toutes les 5 min |
| `Pub/Sub: network error … — retrying` | pas d'accès à `pubsub.googleapis.com` | vérifiez la sortie réseau (443, HTTP/2) ; la reprise est automatique |
| rien n'arrive dans un espace | message sans @mention | mentionnez l'app, ou passez en message direct |
| rien n'arrive, réponse privée « tu n'es pas autorisé » | auteur hors liste blanche | ajoutez l'id donné dans la réponse |
| rien n'arrive du tout, statut `ready` | l'app Chat publie sur un autre topic, ou `chat-api-push@…` n'a pas le rôle Publisher | section 2, étapes 2 et 6 |
| des messages manquent au hasard | une autre instance (ou un autre programme) lit le même abonnement | un abonnement par instance |
| le plugin reste en `error` à l'activation | dépendances npm non installées | voir `last_error` ; réactivez le plugin pour relancer l'installation |

La clé n'est jamais écrite dans les journaux. Les événements du plugin sont préfixés
`google_chat.` (`google_chat.connection_error`, `google_chat.pull_failed`,
`google_chat.author_not_allowed`…).

### Limites connues

- **Testé sur un vrai domaine Workspace le 2026-12-16** (envoi, mise en forme, cartes, clic sur
  un bouton, réponse dans le fil d'une carte, réception, liste blanche), avec un hôte simulé et
  une seule connexion. Le partage d'un abonnement entre plusieurs équipes, la reprise après
  coupure et l'âge maximal des événements ne sont couverts que par les tests automatiques.
- Le texte des messages est toujours envoyé dans la **syntaxe Chat** (`markupSyntax:
  MARKUP_SYNTAX_CHAT`), quel que soit le réglage *Markup syntax* de l'app dans la console (une
  app récente est en Markdown par défaut). Il n'y a rien à régler.
- Dans un espace, Google Chat ne livre à l'app que les messages qui la mentionnent (et les
  commandes slash). Recevoir tous les messages d'un espace passerait par l'API Workspace Events,
  non prise en charge.
- Pas de réactions (l'API les réserve à l'authentification utilisateur), donc pas d'accusé ⏳ ni
  de décision d'approbation par réaction.
- Pas d'envoi de fichier : `media.upload` exige une authentification utilisateur (OAuth).
- Pub/Sub ne garantit pas l'ordre : deux messages envoyés à quelques millisecondes d'intervalle
  peuvent arriver inversés.
- Un message d'un espace qu'aucune équipe n'écoute est gardé 2 minutes (le temps que l'hôte
  relie toutes les équipes, au démarrage ou après la modification d'un rôle), puis abandonné.
  Un message envoyé pendant une coupure, ou pendant un arrêt de swarm-os, reste dans
  l'abonnement et arrive à la reprise, s'il a moins de « Âge maximal d'un événement ».
- Un texte long est découpé en messages de 4 000 caractères au plus. Chaque message porte un
  `requestId` : une relance après un délai dépassé ne crée pas de doublon. Si l'envoi échoue au
  milieu, l'erreur `GCHAT_PARTIAL_SEND` indique les messages déjà postés et par quoi commence la
  suite.
- Après un rechargement du plugin ou un redémarrage de swarm-os, les boutons d'une carte encore
  ouverte fonctionnent toujours, mais une **réponse** dans son fil n'est plus reconnue comme
  décision (elle va au lead), et le texte de règlement est générique. Une modification du rôle
  (re-liaison à chaud) ne perd rien.
- Un projet Google Cloud = une app Chat = une identité de bot. Pour deux bots distincts, il faut
  deux projets.
- Le mode « point de terminaison HTTP » de Google Chat (URL publique) n'est pas pris en charge.
- Une app Chat construite comme *Google Workspace add-on* envoie des événements dans une autre
  enveloppe. Le plugin la lit, mais ce chemin n'a pas été testé : préférez une app Chat classique.

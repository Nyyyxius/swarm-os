# swarm-os — Installation & déploiement (FR)

swarm-os orchestre des équipes de sessions autonomes de CLI d'agents (Claude
Code, Codex, Gemini CLI, OpenCode, Kilo CLI). **Un conteneur =
un projet.** Ce guide mène d'un hôte vierge à une instance fonctionnelle et
accessible.

---

## Installation en une commande

Sur un hôte vierge, tout ce document tient en une ligne :

```sh
curl -fsSL https://raw.githubusercontent.com/Nyyyxius/swarm-os/master/bootstrap.sh | bash
```

`bootstrap.sh` télécharge le kit (installeur, fichiers compose, docs) dans
`~/swarm-os`, puis lance l'assistant guidé ([§4](#4-installer--lassistant-guidé))
qui pose les questions une par une : Docker, login Claude, chemins, image,
transport, providers, accès distant, notifications.

Le dépôt et l'image sont **publics** : récupérer le kit et puller l'image ne
demandent ni token ni compte GitHub ([§2](#2-récupérer-limage-ghcr)). Un token
passé en `SWARM_OS_PAT` (ou `--token`) ne sert qu'à récupérer le kit depuis un
fork ou miroir privé (`SWARM_OS_REPO`) ; s'il est fourni, le script le propose
aussi à l'installeur comme token (optionnel) de détection des mises à jour.

Avant d'installer, lis [SECURITY.md](../../SECURITY.md) (en anglais) : les
agents exécutent des commandes sans rien demander, et le transport choisi à
l'étape 4 décide s'ils le font dans le conteneur ou sur l'hôte, sous ton
compte.

Options, après `bash -s --` : `--dir <chemin>` (défaut `~/swarm-os`),
`--ref <branche|tag>`, `--token <pat>`, `--fetch-only` (télécharge sans rien
lancer). Relancer la commande **met à jour le kit** sans jamais toucher au
`.env`.

Piper un script distant dans `bash` est un acte de confiance ; pour le lire
d'abord :

```sh
curl -fsSL https://raw.githubusercontent.com/Nyyyxius/swarm-os/master/bootstrap.sh -o bootstrap.sh
less bootstrap.sh && bash bootstrap.sh
```

### Windows (PowerShell)

Sous Windows, la même chose en PowerShell — ni bash ni WSL nécessaires :

```powershell
irm https://raw.githubusercontent.com/Nyyyxius/swarm-os/master/install.ps1 | iex
```

`install.ps1` télécharge le kit dans `~\swarm-os` (`$env:SWARM_OS_DIR` pour
changer) et lance la version Windows de l'assistant : **Docker Desktop** (proposé
via `winget`, démarré pour toi s'il est installé mais arrêté, mode conteneurs
Linux vérifié), le CLI Claude natif (`irm https://claude.ai/install.ps1 | iex`)
et son login, chemins, image (il teste le pull, et ne propose un `docker login`
que s'il échoue), accès distant (Tailscale via `winget`), notifications,
détection des mises à jour, réglages avancés et revue (huit étapes ; l'étape
transport se contente d'expliquer qu'il est `local`) — puis déploie et affiche
le token. Il n'y a pas d'étape providers : sous Windows seul `claude` tourne.
Depuis un répertoire de kit :

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1               # assistant, puis déploiement
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Reconfigure  # rejouer l'assistant
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Yes          # déployer le .env sans question
```

Ce qui change par rapport à `install.sh` : le transport des agents est toujours
**`local`** (agents dans le conteneur, claude seul, mises à jour via
`.\install.ps1`). Le transport `ssh` lance chaque agent en `bash -lc …` sur
l'hôte, ce qui exige un hôte POSIX — pour lui (et pour codex / gemini / opencode / kilo
et la mise à jour en un clic), lance `./install.sh` depuis une distribution
WSL 2 avec l'intégration WSL de Docker Desktop activée. Les chemins sont écrits
dans `.env` sous la forme `C:/Users/…` ; aucun uid à corriger (les bind mounts de
Docker Desktop sont inscriptibles par le conteneur tels quels).

Les sections 1 à 3 restent la référence de ce que fait l'assistant, et la voie
manuelle. La suite du guide vaut dans les deux cas.

---

## 1. Prérequis

- **Docker** + **Docker Compose v2** (`docker compose version` répond).
- **Un compte Claude Code et le CLI, connecté sur cet hôte** — le prérequis
  critique, voir ci-dessous.
- Dimensionnement : environ **2–4 vCPU et 4–8 Go de RAM par équipe active**, plus
  l'espace disque du workspace et du répertoire d'état `/data`.
- Le répertoire d'état `/data` (volume ou bind mount) doit appartenir à
  l'utilisateur `node` du conteneur (uid 1000, ou `SWARM_OS_RUN_UID`) : `sudo chown -R 1000:1000 $DATA_PATH`.
- Accès Internet sortant depuis le conteneur (API Claude, téléchargement initial
  de VS Code, webhook Discord, git/npm lancés par les agents).
- (Optionnel) Tailscale ou un reverse proxy pour l'accès distant.

### Le prérequis critique — identifiants Claude Code

swarm-os ne contient **aucune clé API**. Chaque agent lance le CLI Claude Code,
qui s'authentifie depuis `~/.claude`. Le conteneur monte ce répertoire en lecture
seule et le recopie en zone inscriptible au démarrage.

Le `~` en question est celui du **compte qui porte l'instance** — par défaut
celui depuis lequel tu installes, mais pas forcément : voir « le compte hôte qui
porte l'instance » au §3. C'est ce compte-là qui doit avoir fait le login.

Avant tout, sur l'hôte :

```sh
curl -fsSL https://claude.ai/install.sh | bash   # CLI natif (Linux, macOS, WSL)
claude                                             # effectue le login OAuth une fois
ls ~/.claude/.credentials.json                     # ce fichier DOIT exister ensuite
```

L'installeur natif choisit le build adapté à la machine (x64/arm64, glibc/musl),
le place dans `~/.local/bin/claude` et le tient à jour — pas besoin de Node.js.
Vérifie que `~/.local/bin` est dans le PATH du **shell de login** du compte. Sur
Alpine (musl), d'abord `apk add libgcc libstdc++ ripgrep` et
`USE_BUILTIN_RIPGREP=0`. Sous Windows natif : `irm https://claude.ai/install.ps1 | iex`
dans PowerShell. `./install.sh`, `install.ps1` et `setup.sh` proposent de
lancer la bonne commande pour toi.

> `setup.sh` est un troisième installeur, autonome (assistant plein écran en
> 12 étapes). Il ne fait pas partie du kit que télécharge `bootstrap.sh` ; lance-le
> directement depuis le dépôt avec
> `curl -fsSL https://raw.githubusercontent.com/Nyyyxius/swarm-os/master/setup.sh | bash`
> (options après `bash -s --`, voir `--help`). Il récupère lui-même les deux
> fichiers compose dont il a besoin.

Sans `~/.claude/.credentials.json`, aucun agent ne démarre — une session lancée se
fige sur le sélecteur de thème du premier lancement.

### Optionnel — les autres providers d'agents

Les agents peuvent aussi tourner sur `codex` (OpenAI), `gemini` (Google),
`opencode` (n'importe quel modèle joignable via OpenRouter) ou `kilo` (n'importe
quel modèle de la Kilo Gateway), au choix par équipe
et par agent. Rien de tout cela n'est requis pour une install standard et rien
ne change dans les étapes ci-dessous — mais deux faits côté hôte décident si ces
providers sont utilisables :

- **L'image ne contient que le CLI Claude Code.** Sous le transport `local` par
  défaut (ce que met en place `examples/docker-compose.dist.yml`), les quatre
  autres se déclarent *indisponibles*. C'est le comportement correct, pas une
  erreur de configuration. Ils deviennent utilisables quand le déploiement passe
  au transport **`ssh`**, où le process de l'agent tourne sur l'hôte.
- **Chaque CLI doit être installé *et connecté* sur cet hôte.** swarm-os ne
  contient aucune clé API pour aucun provider ; l'agent hérite des identifiants
  de l'hôte, exactement comme pour Claude Code.

```sh
npm i -g @openai/codex      && codex login    # → ~/.codex/auth.json
npm i -g @google/gemini-cli && gemini         # login OAuth une fois → ~/.gemini/oauth_creds.json
npm i -g opencode-ai                          # pas de login : la clé se saisit dans l'UI
npm i -g @kilocode/cli                        # idem : une clé API, saisie dans l'UI
```

`opencode` s'authentifie avec une **clé API OpenRouter**, saisie dans l'UI web
sous **SETTINGS ▸ OPENROUTER** (stockée côté serveur, masquée, appliquée au
prochain spawn d'agent sans redémarrage). Sans elle, opencode apparaît *installé
mais indisponible*.

`kilo` (Kilo CLI) fonctionne de la même façon avec une **clé API Kilo**, saisie
sous **SETTINGS ▸ KILO**. Se connecter avec `kilo` sur l'hôte ne la remplace
pas : le CLI garde ce compte dans le trousseau de l'OS, hors de portée d'un agent.

Un CLI installé sur l'hôte devient sélectionnable au prochain sondage de
disponibilité (60 s) — sans redémarrer le conteneur. Guide complet, avec ce que
chaque CLI sait et ne sait pas exprimer : [../providers.md](../providers.md).

---

## 2. Récupérer l'image (GHCR)

L'image est un package **public** du GitHub Container Registry : ni login ni
token.

```sh
docker pull ghcr.io/nyyyxius/swarm-os:latest      # ou un tag figé :X.Y.Z
```

Les images jusqu'à la 0.10.4 ne sont construites que pour `linux/amd64` ; les
releases suivantes fournissent aussi `linux/arm64`. Si tu pulles depuis un miroir
ou un fork privé à toi, fais d'abord un `docker login` sur ce registry ; rien
dans swarm-os n'en a besoin sinon.

---

## 3. Configurer

Depuis la racine du kit (dépôt) :

```sh
cp .env.example .env
```

Édite `.env` — au minimum :

- `SWARM_OS_IMAGE` — le tag que tu viens de puller. **Renseigne-le
  explicitement** : le compose a un repli `${SWARM_OS_IMAGE:-…:latest}` qui
  démarre quand même un conteneur, et laisser la variable vide est exactement ce
  qui désactive la mise à jour en un clic (§7.2) — c'est cette ligne qu'une mise
  à jour réécrit.
- `WORKSPACE_PATH` — le projet sur lequel les agents travaillent.
- `DATA_PATH` — où l'état persistant est stocké.
- `CLAUDE_DIR` — ton `~/.claude` (défaut correct sur une install standard).
- `SWARM_OS_PROJECT_NAME` — un libellé pour l'UI / les logs / Discord.
- `SWARM_OS_GITHUB_TOKEN` — optionnel. La détection des mises à jour marche
  sans lui ; un token ne fait que relever la limite de débit de l'API GitHub
  (§7.4). Les releases jusqu'à la 0.10.4 en ont encore besoin pour la
  détection.

Une copie quasi identique, à côté de `examples/docker-compose.dist.yml`, est
[`examples/.env.example`](../../examples/.env.example).

Optionnel, et utile uniquement si tu utilises un provider autre que Claude (§1) :

- `SWARM_OS_DEFAULT_PROVIDER` — `claude` (défaut), `codex`, `gemini`,
  `opencode` ou `kilo` ; ce que reçoit une équipe quand ni la requête ni le rôle n'en
  nomme un. Une valeur inconnue arrête le boot au lieu de retomber
  silencieusement sur un défaut. C'est aussi lui qui détermine
  `SWARM_OS_DEFAULT_MODEL` quand celui-ci n'est pas renseigné : le défaut de
  l'instance devient le modèle par défaut *de ce provider*, jamais un
  identifiant claude sur un CLI étranger.
- `SWARM_OS_HOST_CODEX_DIR` / `SWARM_OS_HOST_GEMINI_DIR` /
  `SWARM_OS_HOST_OPENCODE_DIR` — le répertoire d'état de chaque CLI sur l'hôte,
  frères de `SWARM_OS_HOST_CLAUDE_DIR` et nécessaires pour la même raison.
  **À renseigner explicitement sous le transport `ssh`** : leur défaut dérive du
  home du *conteneur* (`/home/node/.codex`…), un chemin qui n'existe pas sur
  l'hôte — les liens symboliques d'identifiants par session pendouillent alors,
  et l'agent échoue sur une erreur d'authentification au premier tour sans que
  rien ne se voie au spawn.
- `SWARM_OS_OPENROUTER_API_KEY` — repli dev/CI uniquement. Le chemin normal est
  **SETTINGS ▸ OPENROUTER** dans l'UI ; une clé enregistrée là gagne toujours.
- `SWARM_OS_KILO_API_KEY` — idem, pour **SETTINGS ▸ KILO**.

Comme pour `SWARM_OS_GITHUB_TOKEN`, une variable n'atteint le processus que si
le service compose la nomme dans `environment:` — ce bloc est une liste blanche
explicite (§7.4).

### L'autre choix qui compte — le compte hôte qui porte l'instance

Par défaut le conteneur tourne sous l'utilisateur `node` de l'image, **uid
1000** : c'est le bon choix quand tu installes depuis le compte qui possède
`~/.claude`, et il n'y a rien à faire. Sur un hôte où l'admin installe *pour* un
autre compte — un compte dédié, celui d'un collègue, un compte de service —
trois variables déplacent l'instance entière :

| Variable | Rôle |
|---|---|
| `SWARM_OS_RUN_UID` / `SWARM_OS_RUN_GID` | l'uid:gid du process (clé `user:` du compose). Tout ce qu'il écrit dans `/data` et `/workspace` appartient à ce compte, et c'est cet uid qui lit le `~/.claude` monté — y compris en 0700 |
| `SWARM_OS_CONTAINER_HOME` | le `HOME` **dans** le conteneur. uid 1000 possède `/home/node` ; tout autre uid n'a aucune entrée passwd dans l'image, reçoit `HOME=/` et échoue sur le moindre `npm install` de plugin. Vise `/data/home`, dans le seul arbre que ce compte possède |
| `SWARM_OS_RUN_USER` | informatif, lu par l'installeur seul : c'est ce qui fait qu'une reconfiguration garde ce compte au lieu de revenir à celui qui relance le script |

Et les chemins doivent suivre le même compte, sinon rien ne marche :
`CLAUDE_DIR` / `CLAUDE_JSON` (le login dont **tous** les agents héritent),
`DATA_PATH` (que le conteneur doit pouvoir écrire, sinon il boote puis
n'écrit pas sa base), `WORKSPACE_PATH` (que les agents doivent pouvoir
modifier). Sous le transport `ssh`, la partie utilisateur de
`SWARM_OS_SSH_TARGET` et les `SWARM_OS_HOST_*` désignent **ce même compte** :
c'est lui que les agents ouvrent en session, et sa clé privée doit être lisible
par l'uid ci-dessus — donc générée sous son identité, pas sous la tienne.

À la main, pour le compte `alice` :

```sh
sudo -u alice -i claude                    # le login OAuth, dans SON home
id -u alice; id -g alice                   # → SWARM_OS_RUN_UID / _GID
sudo -u alice mkdir -p ~alice/.swarm-os/mon-projet/home
```

puis dans `.env` :

```sh
SWARM_OS_RUN_USER=alice
SWARM_OS_RUN_UID=1001
SWARM_OS_RUN_GID=1001
SWARM_OS_CONTAINER_HOME=/data/home
CLAUDE_DIR=/home/alice/.claude
CLAUDE_JSON=/home/alice/.claude.json
DATA_PATH=/home/alice/.swarm-os/mon-projet
WORKSPACE_PATH=/home/alice/dev/mon-projet
```

`setup.sh` (l'installeur autonome, récupéré par `curl` — voir §1) en fait une
étape à part entière (« Run-as account », 4/12) : il liste
les comptes de l'hôte, vérifie *depuis le compte visé* que le login Claude est
là, propose de le faire s'il manque, génère la clé SSH sous son identité et
l'autorise dans son `authorized_keys`, crée `/data` et son `home` avec le bon
propriétaire, et écrit les variables ci-dessus. `setup.sh --user alice` fait la
même chose sans poser la question. (`install.sh` n'a pas d'étape « run-as » : il
configure toujours l'uid 1000.)

Un compte dédié est aussi la principale mesure de sécurité disponible
aujourd'hui — voir
[SECURITY.md](../../SECURITY.md#recommendations-for-operators).

**Jamais uid 0.** Le conteneur ne doit pas tourner en root : `setup.sh` refuse
la valeur, et un `.env` écrit à la main qui la porte donne des fichiers root
partout dans ton workspace.

### Le choix qui compte — le transport des agents

`SWARM_OS_AGENT_TRANSPORT` décide **où tourne le process de l'agent**. C'est la
seule variable qui change trois choses à la fois, et l'assistant la pose comme
une vraie question (étape 4) :

| | `local` (défaut) | `ssh` |
|---|---|---|
| Où tourne l'agent | dans le conteneur | sur l'hôte, via `ssh -tt` |
| Providers utilisables | `claude` seul — l'image ne contient que lui | les quatre, avec les logins de l'hôte |
| Mise à jour en un clic | non (`TRANSPORT IS NOT SSH`) | oui |
| `host-exec` des plugins | non | oui |
| Course sur le refresh OAuth | possible (hôte + conteneur écrivent le même fichier) | impossible |
| Ce que les agents atteignent | le conteneur et ses montages (`/workspace`, `/data`, `~/.claude` en lecture seule) | tout ce que le compte SSH peut lire ou modifier sur l'hôte |
| Isolation | le conteneur fait frontière | aucune venant du conteneur : c'est le compte hôte qui fait frontière |
| Ce que ça coûte | rien | une clé SSH sans passphrase ni restriction, lisible par le conteneur, et des agents qui tournent avec les droits de l'utilisateur hôte |

Les agents tournent avec leurs demandes de permission coupées
(`bypassPermissions`, `--yolo`, `--dangerously-bypass-approvals-and-sandbox`) :
en `ssh`, ils peuvent faire tout ce que ce compte hôte peut faire. Choisis
`local` sauf besoin de ce qu'apporte `ssh`, et donne un compte dédié à un
déploiement `ssh`. Comparaison complète, et ce que donnent le token et les
plugins : [SECURITY.md](../../SECURITY.md).

Le transport `ssh` a besoin d'un **overlay compose** en plus du fichier de base :

```sh
docker compose -f examples/docker-compose.dist.yml \
               -f examples/docker-compose.ssh.yml up -d
```

`./install.sh` ajoute ce `-f` tout seul dès que le fichier d'env dit `ssh` — tu
n'as pas à t'en souvenir. L'overlay monte le répertoire de la clé
(`HOST_SSH_DIR`) en lecture seule sur `/host-ssh`, ajoute l'alias
`host.docker.internal` et transmet les variables `SWARM_OS_SSH_*` /
`SWARM_OS_HOST_*` (son en-tête documente chacune). Garde `HOST_SSH_DIR` pointé
sur un répertoire qui ne contient que la clé swarm-os : s'il n'est pas défini,
l'overlay retombe sur ton `~/.ssh` entier.

Le transport vaut pour toute l'instance. Pour ne faire tourner que
**certaines** équipes, certains rôles ou certains workers sur une autre machine
— plus de CPU ou de RAM — et garder le reste ici, déclare-la comme hôte
d'exécution : [exec-hosts.fr.md](exec-hosts.fr.md).

---

## 4. Installer — l'assistant guidé

```sh
./install.sh
```

Sur un hôte sans `.env`, `install.sh` ouvre un **assistant en neuf étapes** : il
pose chaque question, vérifie chaque réponse contre l'hôte, écrit `.env`, puis
déploie. Les valeurs entre `[crochets]` sont des réponses qui marchent — entrée
les accepte. **Rien n'est installé ni écrit sans une confirmation qui nomme la
commande exacte**, et chaque proposition peut être refusée : il reste alors la
voie manuelle décrite dans les sections précédentes.

| # | Étape | Ce qu'elle fait |
|---|---|---|
| 1 | Prérequis | Docker + Compose (propose l'install officielle `get.docker.com`, qui t'ajoute aussi au groupe `docker`, ou le démarrage du daemon ; si tu n'as pas accès au daemon il affiche le correctif `usermod -aG docker`) ; CLI claude via l'**installeur natif** (`curl -fsSL https://claude.ai/install.sh \| bash`, `npm i -g @anthropic-ai/claude-code` seulement s'il n'y a ni curl ni wget) ; **le login OAuth** — l'assistant lance `claude` pour toi et attend ; crée `~/.claude.json` s'il manque, parce qu'un bind mount vers un fichier absent fait créer un *répertoire* à sa place, et la première session gèle sur le sélecteur de thème |
| 2 | Projet | nom, workspace (le crée, et propose un `git clone` s'il est vide), répertoire d'état, nom du conteneur, port — un port déjà pris est détecté et un port libre proposé ; si `/data` n'appartient pas à l'uid 1000, il propose le `chown` (le conteneur tourne en `node`, uid 1000, et sinon n'écrit pas sa base) |
| 3 | Image | GHCR ou build local. Il **teste le `docker pull` tout de suite** ; l'image publique ne demande aucun login, et ce n'est que si le pull échoue qu'il propose un `docker login` (utile pour un miroir privé). Un build local exige un `git clone` complet du dépôt : le kit que télécharge `bootstrap.sh` n'a pas de `Dockerfile` |
| 4 | Transport | `local` ou `ssh` (§3, et [SECURITY.md](../../SECURITY.md)). `ssh` est proposé en premier et marqué recommandé quand un serveur SSH répond sur le port 22 ; `local` est le choix le plus isolé. En `ssh` : génère une clé ed25519 dédiée dans son propre répertoire, l'ajoute à `authorized_keys`, teste la connexion **et** vérifie que `claude` est résolu par le *login shell* — l'agent tourne sous `bash -lc`, donc un CLI qui n'existe que dans la branche interactive de `~/.bashrc` lui est invisible |
| 5 | Providers | détecte codex / gemini / opencode / kilo, propose l'install et le login de chacun, choisit le provider par défaut parmi ceux réellement présents, et épingle `oauth-personal` si le login Google de gemini est détecté |
| 6 | Accès distant | loopback/tunnel SSH, **Tailscale** (install, `tailscale up`, `tailscale serve`, URL publique déduite du tailnet) ou reverse proxy |
| 7 | Notifs & MAJ | webhook Discord ; un token GitHub **optionnel** pour la détection des releases (vide, c'est très bien — la détection marche sans, §7.4). Un token fourni est **testé en direct** contre l'API, donc tu sais immédiatement si c'est 200, 401 ou 404 |
| 8 | Avancé | modèle et effort par défaut, plafonds d'équipes et de workers, niveau de log, éditeur VS Code. Sautable d'une touche |
| 9 | Revue | récapitulatif complet, secrets masqués, confirmation. L'ancien `.env` est sauvegardé en `.env.backup-<horodatage>`, le nouveau est écrit en 0600 (il contient tes tokens) |

Le déploiement qui suit pulle (ou construit) l'image, lance le conteneur, attend
`/health` **jusqu'à `boot_complete`** — pas seulement le premier 200 —, affiche le
token, puis **ce que l'instance pense de chaque provider**, avec la raison quand
il est indisponible. C'est la question qui suit toujours l'installation ; elle
est répondue avant d'être posée.

### Options

| Commande | Effet |
|---|---|
| `./install.sh` | assistant s'il n'y a pas de `.env` ; sinon un menu : déployer / reconfigurer / quitter |
| `./install.sh --reconfigure` | rejoue l'assistant, tes valeurs actuelles servant de défauts |
| `./install.sh --yes` | aucune question : déploie le `.env` existant (CI, cron, script) |
| `./install.sh --env-file <chemin>` | utilise un autre fichier d'env |

Relance-le après toute modif de `.env`, ou pour passer à un nouveau tag d'image.

> **Équivalent manuel** (si tu préfères ne pas utiliser le script) :
> ```sh
> set -a && source .env && set +a
> docker compose -f examples/docker-compose.dist.yml up -d
> # transport ssh : ajouter -f examples/docker-compose.ssh.yml
> docker exec "$SWARM_OS_CONTAINER_NAME" cat /data/token
> ```
> L'étape `set -a && source .env` étend `${HOME}` dans tes chemins avant que
> Compose ne les lise.

---

## 5. Première connexion

1. Ouvre `http://127.0.0.1:8787`.
2. Le panneau Token/Réglages s'ouvre seul (aucun token enregistré).
3. Colle le token affiché par `install.sh` (ou `docker exec <conteneur> cat
   /data/token`).
4. Enregistre — il est conservé dans le `localStorage` du navigateur. C'est fait.

Traite ce token comme un mot de passe root de l'instance : il donne tout, y
compris l'exécution de code sur la machine. Voir
[SECURITY.md](../../SECURITY.md#the-auth-token).

---

## 6. Accès distant

L'UI n'écoute que sur `127.0.0.1` et il n'y a **aucun TLS dans le conteneur**.
Choisis une méthode.

### A. Tailscale (recommandé)

Mets l'hôte sur ton tailnet, puis expose le loopback en HTTPS :

```sh
tailscale serve --bg --https=8787 http://127.0.0.1:8787
```

Une seule ligne : l'éditeur VS Code est reverse-proxifié par swarm-os lui-même
sous `/ide`, sur ce port. Accès via `https://<hôte>.<tailnet>.ts.net:8787`. Mets
`SWARM_OS_PUBLIC_URL` dans `.env` à cette URL pour que les liens Discord
résolvent. Aucun port public ouvert. (L'assistant, étape 6, propose de faire tout
ça — jusqu'au nom de tailnet, qu'il lit lui-même.)

### B. Reverse proxy + TLS (domaine public)

Termine le TLS sur Caddy/nginx devant `127.0.0.1:8787`. Exigences :

- le proxy **doit relayer les WebSockets** (le terminal live et le flux d'events
  en dépendent) ;
- **un seul vhost suffit.** L'éditeur VS Code n'a plus de port à exposer :
  `serve-web` écoute en loopback *dans* le conteneur et swarm-os le
  reverse-proxifie sous `/ide` sur le même port, même origine. Ce qui sert l'UI
  sert l'éditeur, sans second certificat ni iframe en HTTP simple. Tu
  l'actives/désactives depuis l'écran Plugins (fonctionnalité intégrée, section
  BUILT-IN — voir [../builtin-features.md](../builtin-features.md)) ;
  `SWARM_OS_IDE_ENABLED=false` ne fait qu'en fixer l'état au premier boot, la
  base de données faisant foi ensuite.

Exemple Caddy :

```
swarm.example.com {
    reverse_proxy 127.0.0.1:8787
}
```

Ce que tu exposes reste protégé par le X-Auth-Token, mais ce token équivaut à
l'exécution de code sur la machine ([SECURITY.md](../../SECURITY.md#the-auth-token)),
et c'est toi qui assumes le patching et les abus. Mets ton propre contrôle
d'accès devant (VPN, SSO, liste d'IP autorisées), et préfère Tailscale sauf
besoin réel d'une URL publique.

### C. Localhost / tunnel SSH (le plus simple et le plus sûr)

Laisse sur le loopback et forward un port à la demande :

```sh
ssh -L 8787:127.0.0.1:8787 user@host
# puis ouvre http://127.0.0.1:8787 sur ton portable
```

---

## 7. Mise à jour

Deux chemins. Le shell de l'hôte marche toujours ; la mise à jour en un clic
depuis l'UI marche si le déploiement est éligible (§7.2).

### 7.1 Depuis le shell de l'hôte

```sh
# change le tag dans .env (ou garde :latest), puis :
./install.sh        # pull + recrée le conteneur ; /data (DB, tokens, équipes) persiste
```

### 7.2 En un clic, depuis SETTINGS ▸ SYSTEM UPDATE

Le panneau affiche la version en cours, la dernière release publiée, et une
ligne qui dit si ce déploiement peut se mettre à jour lui-même. Il n'offre
jamais un bouton que l'hôte refuserait — il nomme la raison, une seule :

| Intitulé | Signification | Ce qu'il faut changer |
|---|---|---|
| `ELIGIBLE` / `HOST CHECKS PENDING` | transport et image conviennent ; le reste est tranché sur l'hôte, au préflight | rien |
| `TRANSPORT IS NOT SSH` | `SWARM_OS_AGENT_TRANSPORT=local` — les agents tournent dans le conteneur, donc swarm-os n'a aucun moyen de lancer `docker` sur l'hôte | passer le transport en `ssh` et monter une clé |
| `IMAGE TAG IS HARDCODED` | `SWARM_OS_IMAGE` n'est pas défini : le compose fige son propre tag, il n'y a aucune variable à réécrire | mettre `image: ${SWARM_OS_IMAGE}` dans le compose et définir la variable dans `.env` |
| `IMAGE IS LOCALLY BUILT` | `SWARM_OS_IMAGE` n'a pas de chemin de registry (`swarm-os:latest`) — rien à puller | pointer `ghcr.io/nyyyxius/swarm-os:<tag>` |
| `NO .env FOUND` / `.env IS NOT WRITABLE` | l'updater n'a pas trouvé de fichier d'env à côté du compose, ou le compte SSH ne peut pas l'écrire | le créer / donner l'écriture au compte SSH (l'utilisateur de `SWARM_OS_SSH_TARGET`, qui exécute l'updater sur l'hôte) |
| `REGISTRY LOGIN MISSING` | l'hôte n'a pas pu puller l'image cible (le run finit refusé, `pull_failed`) | vérifier que le tag existe et que l'hôte joint `ghcr.io` ; l'image publique ne demande aucun login, un miroir privé demande un `docker login` sur l'hôte |

Les trois derniers sont des **faits d'hôte** : ils sont tranchés par le préflight
de l'updater, sur l'hôte, avant la moindre écriture. Un run qui tombe dessus se
termine en `REFUSED — NOTHING WAS TOUCHED` : aucun `.env` modifié, aucun
conteneur recréé, aucune équipe interrompue.

**Ce qu'une mise à jour écrit — exactement une ligne.** swarm-os réécrit la
ligne `SWARM_OS_IMAGE=` de *ton* `.env` de déploiement (celui trouvé à côté du
compose) et rien d'autre dans ce fichier :

- le fichier est copié en `<fichier>.bak` **avant** l'écriture : l'ancienne ligne
  reste récupérable à la main ;
- l'écriture elle-même est un fichier temporaire + `rename(2)` — le `.env` n'est
  jamais laissé à moitié écrit ;
- ensuite `docker compose up -d` recrée le conteneur, et le nouveau est
  interrogé sur `/health` jusqu'à ce qu'il annonce `boot_complete` ;
- si cette vérification échoue, la ligne d'origine est remise, le conteneur est
  redéployé sur la version précédente et le run finit en `ROLLED BACK`. Le
  `.bak` n'est **pas** rafraîchi par le rollback : il contient toujours l'état
  d'avant la mise à jour.

`/data` (base SQLite, tokens, équipes, logs) survit à tout ça — c'est le
conteneur qui est remplacé, pas le répertoire d'état.

### 7.3 Ce que reçoivent les équipes — la garantie des 120 s

Une mise à jour recrée le conteneur, donc tue toutes les sessions en cours.
Avant la moindre écriture, chaque lead vivant reçoit un avis dans sa propre
session et le run attend une **fenêtre d'avertissement** (300 s par défaut).

- **Cette fenêtre ne descend jamais sous 120 s.** Tu peux demander moins ; le
  serveur plafonne par le bas. Sous deux minutes, un lead en plein tour n'a
  aucune chance d'atteindre une frontière d'inactivité, de lire l'avis et de
  conclure : ce n'est plus un avertissement, c'est une annonce.
- Le panneau affiche le compte à rebours, une ligne par équipe (`read` ·
  `displayed, unread` · `never available` · `no lead` · `no answer yet`) et une
  phrase volontairement brutale : *"3 teams warned — 1 lead (my-project) has
  not read it yet (busy for 4m31). **Applying anyway** in 01:12."* L'échéance ne
  se négocie pas.
- `APPLY NOW` écourte la fenêtre — mais seulement une fois les 120 s écoulées ;
  en dessous le serveur refuse (409) en indiquant les secondes restantes.
- Pendant `applying`/`verifying`, un écran plein remplace l'UI, piloté par
  `/health` (public) : tous les appels authentifiés échouent tant que le
  conteneur est remplacé. Il peut être fermé au bout de cinq minutes ; le run
  continue sans lui.
- Ensuite, le panneau dit qui est revenu. Pour une équipe qui ne l'est pas, il
  dit ce que l'interruption a fait à son travail — *"notice delivered but never
  read, the lead was busy for the whole window. Its work was interrupted at an
  arbitrary point."* `RESTART TEAMS` est un **redémarrage à froid sur place** :
  la session repart du début, pas de là où le lead en était. Il est vérifié
  contre la liste des équipes vivantes, donc une équipe déjà repartie est
  ignorée plutôt que tuée.

### 7.4 Détection des mises à jour — `SWARM_OS_GITHUB_TOKEN` (optionnel)

swarm-os lit les **GitHub Releases** de `Nyyyxius/swarm-os` pour savoir qu'une
version plus récente existe. Le dépôt est public, donc le check marche **sans
token** : rien à configurer. (Vrai à partir de la release qui suit la 0.10.4 ;
la 0.10.4 et les précédentes ont besoin de `SWARM_OS_GITHUB_TOKEN` pour
détecter les mises à jour.)

Le check tourne en arrière-plan au plus une fois toutes les 6 heures par
instance, quand un onglet est ouvert. Sans authentification, GitHub accepte 60
requêtes API par heure et par adresse IP, largement assez pour une instance. Un
token ne fait que relever cette limite — utile quand plusieurs instances, ou
d'autres outils, partagent une même IP publique :

1. Crée n'importe quel token GitHub **en lecture seule**. Lire les releases
   d'un dépôt public ne demande aucun scope.
2. Mets-le dans le `.env` du déploiement :
   ```sh
   SWARM_OS_GITHUB_TOKEN=github_pat_xxxxxxxx
   ```
3. Vérifie que le service compose le transmet. `environment:` est une **liste
   blanche explicite** : une variable qui n'y figure pas n'atteint jamais le
   processus, quoi que dise le `.env`. Tous les compose livrés ont déjà la ligne :
   ```yaml
   environment:
     SWARM_OS_GITHUB_TOKEN: ${SWARM_OS_GITHUB_TOKEN:-}
   ```
4. `./install.sh` (ou `docker compose up -d`) pour recréer le conteneur.

Le token n'est envoyé qu'à `api.github.com`, en lecture. Aucune route ne
l'écrit, ne le renvoie ni ne le stocke en base. Sous le transport `local`, les
agents héritent de l'environnement du serveur et peuvent le lire
([SECURITY.md](../../SECURITY.md#known-limitations)) : prends un token sans
aucun scope.

### 7.5 Publier une release (mainteneur)

Le checker lit les *releases GitHub publiées* ; une release n'existe qu'une
fois qu'un tag `v*` est arrivé sur GitHub et que le workflow `release-image` a
tourné. La procédure est dans
[CONTRIBUTING.md](https://github.com/Nyyyxius/swarm-os/blob/master/CONTRIBUTING.md#release-procedure-maintainers)
(en anglais).

---

## 8. Dépannage

- **L'UI charge mais tout renvoie 401** — token erroné/vide. Recopie-le :
  `docker exec <conteneur> cat /data/token`.
- **Une équipe ne démarre jamais / une session se fige** — identifiants Claude
  absents ou non connectés. Vérifie `~/.claude/.credentials.json` et que
  `CLAUDE_DIR` dans `.env` pointe dessus.
- **Le conteneur boote puis meurt / `EACCES` sur `/data`** — le répertoire
  d'état n'appartient pas à l'uid du process. Compare
  `stat -c %u $DATA_PATH` et `SWARM_OS_RUN_UID` (1000 par défaut) puis
  `sudo chown -R <uid>:<gid> $DATA_PATH` (§3).
- **Un agent ne lit pas le `~/.claude` monté alors qu'il est bien là** — il est
  en 0700 et appartient à un autre compte que `SWARM_OS_RUN_UID`. Aligne l'uid
  sur le propriétaire de `CLAUDE_DIR` plutôt que d'ouvrir les droits (§3).
- **Un plugin échoue à s'installer avec une erreur d'écriture** — `HOME` dans le
  conteneur pointe sur un répertoire non inscriptible : uid ≠ 1000 sans
  `SWARM_OS_CONTAINER_HOME` (§3).
- **`pull access denied` / `unauthorized`** sur `ghcr.io/nyyyxius/swarm-os` —
  l'image est publique, donc c'est en général une référence ou un tag mal
  tapé, ou un ancien `docker login` sur `ghcr.io` avec un token expiré :
  `docker logout ghcr.io` puis pull à nouveau. Un miroir privé demande son
  propre `docker login`.
- **`no matching manifest for linux/arm64`** — les images jusqu'à la 0.10.4 ne
  sont publiées que pour `linux/amd64` ; les releases suivantes fournissent
  aussi `linux/arm64`.
- **Un provider est grisé à la création d'une équipe** — survole-le : la raison
  vient d'une sonde en direct. `not on PATH` signifie que le CLI manque *sur
  l'hôte qui exécute les agents* (§1) ; installe-le et il s'allume en moins de
  60 s, sans redémarrage. Sous le transport `local`, tout sauf `claude` est
  indisponible par construction.
- **Un agent codex/gemini démarre, n'affiche aucune erreur, puis échoue à
  l'authentification** — soit le CLI n'est pas connecté sur l'hôte, soit
  `SWARM_OS_HOST_CODEX_DIR` / `_GEMINI_DIR` n'est pas renseigné et les liens
  d'identifiants par session pointent vers un chemin du conteneur (§3).
- **Une équipe codex/gemini/opencode/kilo semble muette et n'affiche jamais
  `waiting`** — c'est attendu : ces CLI n'ont aucun signal « bloqué sur un
  humain », donc `SWARM_OS_COMPACT_ON_WAITING` est sans effet pour elles. Voir
  [../providers.md](../providers.md).
- **Iframe IDE vide** — l'éditeur est servi sous `/ide` sur le port de l'UI
  (aucun port à publier). Vérifie que l'IDE est activé (écran Plugins, section
  BUILT-IN — `SWARM_OS_IDE_ENABLED` ne sert que de valeur de seed au premier
  boot), et que ton reverse proxy relaie bien les WebSockets sous ce chemin.
- **SYSTEM UPDATE n'arrive pas à lire les releases** — un 401 veut dire que le
  `SWARM_OS_GITHUB_TOKEN` que tu as mis est expiré ou révoqué : remplace-le, ou
  vide-le (la détection marche sans). Un 403/429 veut dire que la limite de
  débit non authentifiée de GitHub est épuisée pour ton IP : attends, ou mets un
  token. Un token mis dans `.env` ne compte que si la liste blanche
  `environment:` du service le nomme (§7.4).
- **Tout répond 503 juste après une mise à jour** — c'est le boot gate :
  l'auto-resume rejoue les équipes et les routes métier l'attendent. `/health` et
  `/info` restent verts ; le panneau propose CHECK AGAIN.
- **Un hôte de `exec-hosts.json` apparaît `down` / un spawn dessus reçoit
  `HOST_UNAVAILABLE`** — voir le tableau de dépannage de
  [exec-hosts.fr.md](exec-hosts.fr.md#8-dépannage).
- **Logs** — `docker compose -f examples/docker-compose.dist.yml logs -f`.

Voir aussi : [usage.fr.md](usage.fr.md) · [exec-hosts.fr.md](exec-hosts.fr.md).

# swarm-os — Hôtes d'exécution (FR)

Faire tourner une partie des agents d'une instance **sur d'autres machines**,
jointes en SSH, pendant que le serveur swarm-os, son UI, sa base et toutes les
autres équipes restent où ils sont. Une instance, un tableau de tâches, un bus
team-comms, un registre de coûts — seuls les process des agents (et les builds,
tests et conteneurs qu'ils lancent) tournent ailleurs, là où il y a plus de CPU
et de RAM.

Version anglaise : [exec-hosts.en.md](exec-hosts.en.md). Bases de
l'installation et du transport : [install.fr.md](install.fr.md).

---

## 1. Quand s'en servir — et quand ne pas s'en servir

Les hôtes d'exécution servent quand :

- le serveur qui porte swarm-os manque de CPU ou de RAM à cause de ce que font
  les **agents** (le process serveur lui-même coûte peu) ;
- tu veux certaines équipes, certains rôles ou certains workers sur une plus
  grosse machine, et le reste là où il est ;
- tu peux relier cette machine au serveur par un réseau privé (un VPN comme
  Tailscale ou WireGuard) et y avoir root une fois, pour l'installation.

Ne t'en sers **pas** si une seule machine plus grosse suffit : déplace plutôt
toute l'instance (sauvegarde `/data`, réinstalle, restaure —
[usage.fr.md](usage.fr.md)). C'est plus simple, sans réseau au milieu, et sans
rien de plus à sécuriser.

Le principe en un paragraphe : chaque hôte est déclaré dans
`<dataDir>/exec-hosts.json`. L'hôte **exporte un répertoire** en NFS, vers le
serveur seulement ; il contient les arbres de travail des équipes
(`workspace/`) et les fichiers par session que le serveur écrit pour les agents
de cet hôte (`runtime/`). Le serveur garde **une connexion SSH par hôte** (un
master de multiplexage) qui porte deux tunnels inverses — l'endpoint MCP et un
endpoint réservé aux hooks — et lance chaque agent par elle avec
`ssh -tt … bash -lc '…'`. La base de données ne quitte jamais le serveur.

Limites de cette version :

- **opencode et kilo ne peuvent pas tourner sur un hôte distant** (ils y sont signalés
  indisponibles) ; `claude`, `codex` et `gemini`, si.
- Pas de placement automatique, pas de migration à chaud : tu choisis l'hôte, et
  une session reste sur l'hôte où elle a démarré.
- Codegraph est désactivé pour les arbres sous un montage d'hôte (§7).
- Les jobs `host-exec` des plugins et la mise à jour en un clic restent sur
  l'hôte intégré.
- Un compte hôte par instance : deux instances qui partagent le même login de
  CLI sur un hôte se disputeraient son refresh OAuth — non supporté.

---

## 2. Modèle de sécurité — à lire d'abord

**Un agent sur un hôte tourne avec tous les droits de ce compte.** Les agents
tournent avec leurs demandes de permission coupées : tout ce que le compte hôte
peut faire, un agent le peut. D'où :

- un **compte dédié et non privilégié** sur l'hôte (`swarm-agent` plus bas),
  **sans sudo**, sans clés SSH personnelles, sans identifiants cloud — seulement
  les logins de CLI dont les agents ont besoin ;
- une **clé SSH dédiée par hôte**, qui ne sert à rien d'autre, sans passphrase
  (le serveur ne peut pas en taper une) ;
- les étapes root de ce guide (NFS, sshd) sont faites une fois par toi, pas par
  ce compte.

Ce qu'un hôte compromis (ou un agent qui dérape dessus) **peut** faire :

- tout ce que le compte `swarm-agent` peut faire sur cette machine, y compris
  lire les logins de CLI qui y sont stockés ;
- lire et modifier tous les arbres de son export, et tous les fichiers que le
  serveur y écrit pour ses sessions — y compris leurs fichiers d'env secrets
  (`runtime/`, mode 0600, supprimés quand la session est supprimée) ;
- appeler les outils MCP et envoyer des hooks **au nom des sessions qui tournent
  sur cet hôte**.

Ce qu'il **ne peut pas** faire :

- **atteindre l'API swarm-os** : seuls les endpoints MCP et hooks sont tunnelés,
  jamais le port principal ;
- **agir sur les sessions d'ailleurs par les hooks** : chaque hôte a son propre
  token de hook (dérivé de celui de l'instance), et un hook n'est accepté que
  pour une session qui tourne sur l'hôte de ce token ; un `transcript_path` hors
  du répertoire de la session est refusé ;
- **faire suivre au serveur un lien symbolique ou ouvrir un fichier spécial**
  qu'il a déposé dans l'export : le serveur le monte en
  `nosymfollow,nodev,nosuid` (obligatoire — un hôte monté sans est refusé, §5),
  y ouvre les fichiers sans suivre les liens et seulement s'ils sont des
  fichiers ordinaires (une FIFO échoue aussitôt au lieu de bloquer le serveur ;
  un fichier de session que l'hôte a remplacé par autre chose, comme le
  `config.toml` de codex, est supprimé puis réécrit), et vérifie que les
  répertoires de premier niveau de l'export sont de vrais répertoires ;
- **lancer des agents sur d'autres machines** : un lead ne peut créer des
  workers que sur son propre hôte ou sur les hôtes autorisés par son équipe (ou
  son rôle) (§7.2). Par défaut, un lead sur un hôte distant ne peut pas créer de
  worker sur l'hôte intégré, à côté du serveur.

Une exposition côté **serveur** : l'export est monté avec `all_squash`, donc
toute écriture à travers le montage arrive sous le compte agent de l'hôte, quel
que soit l'auteur. **Tout utilisateur local du serveur qui atteint le point de
montage agit comme ce compte** sur les fichiers de l'hôte. Place le point de
montage sous un répertoire où seul le compte de l'instance peut entrer (`0700`,
§5.1).

Les ports tunnelés écoutent sur le **loopback** de l'hôte, que tout utilisateur
local de cet hôte peut joindre — une raison de plus pour une machine dédiée, ou
au moins un compte dédié, et la raison du token de hook par hôte.

---

## 3. Avant de commencer

Sur l'**hôte** (Linux ; le guide utilise les noms de paquets Debian/Ubuntu) :

- un serveur SSH, `bash`, `curl` (sans lui les hooks n'atteignent pas le
  serveur, et l'hôte apparaît `degraded`), `procps` (`pgrep`), `coreutils`
  (`timeout`) ;
- `nfs-kernel-server` ;
- un lien réseau privé vers le serveur.

Sur le **serveur** : `nfs-common`, et un noyau et un `mount` assez récents pour
l'option `nosymfollow` (Linux 5.10+, util-linux 2.37+).

Paramètres fictifs utilisés plus bas — remplace-les par les tiens :

| Paramètre | Sens |
|---|---|
| `agent-host` | l'id de l'hôte dans swarm-os |
| `swarm-agent` | le compte dédié sur l'hôte |
| `/srv/swarm-exec` | le répertoire exporté sur l'hôte (`hostRoot`) |
| `100.x.y.z` | l'adresse réseau privé de l'hôte |
| `100.a.b.c` | l'adresse réseau privé du serveur |
| `/mnt/swarm-exec/agent-host` | où le serveur monte l'export |

---

## 4. Préparer l'hôte

Toutes les commandes tournent sur l'hôte, en root sauf mention contraire.

### 4.1 Le compte

```sh
adduser --disabled-password --gecos "" swarm-agent   # pas de groupe sudo
id -u swarm-agent; id -g swarm-agent                 # nécessaires pour l'export
```

Son shell de login doit être `bash` : chaque agent et chaque vérification tourne
sous `bash -lc`, donc ce qui est dans le `PATH` du compte en shell **de login**
est ce que voit swarm-os.

### 4.2 Les CLI des providers et leurs logins

Installe et connecte chaque CLI **sous ce compte** (`sudo -iu swarm-agent`).

**claude** — l'installeur natif le met dans `~/.local/bin` :

```sh
curl -fsSL https://claude.ai/install.sh | bash
```

Vérifie que `~/.local/bin` est dans le `PATH` du shell de login
(`bash -lc 'command -v claude'` doit l'afficher). Sur Debian/Ubuntu,
`~/.profile` l'ajoute quand le répertoire existe — mais `~/.profile` est ignoré
s'il existe un `~/.bash_profile` ou un `~/.bash_login`.

Puis connecte-le, soit en interactif (`claude`, puis suis le login), soit avec
un token longue durée. Une façon de fournir ce token :

```sh
claude setup-token                       # affiche un token OAuth longue durée
install -m 0600 /dev/null ~/.claude-token.env
echo 'export CLAUDE_CODE_OAUTH_TOKEN=<token>' > ~/.claude-token.env
echo '[ -f ~/.claude-token.env ] && . ~/.claude-token.env' >> ~/.profile
```

Une `ANTHROPIC_API_KEY` dans cet environnement fait facturer claude sur le
compte API au lieu de l'abonnement : n'en mets une que si c'est voulu.

**codex / gemini** — installe-les de façon que `bash -lc 'command -v codex'` les
trouve, et connecte-les sous `swarm-agent` comme sur l'hôte intégré (voir
[../providers.md](../providers.md)). Un login gemini avec un compte Google est
détecté par la vérification de l'hôte et utilisé automatiquement
(`oauth-personal`).

Les CLI doivent fonctionner sans interaction une fois connectées : lance chacune
une fois à la main sous `swarm-agent` et passe les éventuelles questions du
premier lancement.

### 4.3 La clé du serveur

Sur le serveur, génère une clé pour cet hôte, lisible par le compte sous lequel
tourne l'instance (uid 1000 par défaut) :

```sh
mkdir -p ~/.swarm-os/exec-keys && chmod 700 ~/.swarm-os/exec-keys
ssh-keygen -t ed25519 -N "" -C "swarm-os exec host agent-host" \
  -f ~/.swarm-os/exec-keys/agent-host
```

Sur l'hôte, autorise sa clé publique pour `swarm-agent` :

```sh
install -d -m 0700 -o swarm-agent -g swarm-agent ~swarm-agent/.ssh
cat agent-host.pub >> ~swarm-agent/.ssh/authorized_keys   # le .pub recopié
chown swarm-agent: ~swarm-agent/.ssh/authorized_keys; chmod 600 ~swarm-agent/.ssh/authorized_keys
```

En option, préfixe la ligne de la clé par `from="100.a.b.c"` pour qu'elle ne
marche que depuis le serveur.

### 4.4 Keepalive de sshd — obligatoire

Ajoute à `/etc/ssh/sshd_config` (à la fin, ou dans un fichier sous
`/etc/ssh/sshd_config.d/`) :

```
Match User swarm-agent
    ClientAliveInterval 15
    ClientAliveCountMax 3
```

puis `sshd -t && systemctl reload ssh` (`sshd` sur certaines distributions).

Pourquoi ce n'est pas optionnel : quand le réseau entre serveur et hôte tombe
sans prévenir, le serveur s'en aperçoit en ~45 s et veut reprendre les agents —
mais côté hôte, personne ne sait que la connexion est morte. Sans ces lignes,
sshd ne l'apprend que par le keepalive TCP, **jusqu'à environ deux heures** plus
tard. D'ici là les anciens process des agents continuent de tourner
(orphelins), et les anciens tunnels inverses gardent leurs ports, si bien que le
serveur ne peut pas recréer sa connexion (« port in use ») et que la reprise en
place finit par abandonner. Avec elles, tout est nettoyé environ 80 s après la
coupure.

Le port forwarding distant doit rester permis pour ce compte
(`AllowTcpForwarding` à `yes`, le défaut, ou `remote`).

### 4.5 L'export NFS

NFSv4 seulement, sur l'adresse privée seulement, vers le serveur seulement.

`/etc/nfs.conf`, section `[nfsd]` :

```ini
[nfsd]
vers3=n
host=100.x.y.z
```

Si rien d'autre sur l'hôte n'a besoin de NFSv3, masque les services RPC dont
NFSv4 ne se sert pas (sur une machine sans pare-feu, ils écouteraient sinon sur
toutes les interfaces) :

```sh
systemctl mask --now rpcbind.service rpcbind.socket rpc-statd.service
```

Comme le serveur NFS écoute sur l'adresse du VPN, il doit démarrer après le VPN.
`systemctl edit nfs-server`, puis ajoute (avec le nom d'unité de ton VPN, par
ex. `tailscaled.service` ou `wg-quick@wg0.service`) :

```ini
[Unit]
After=tailscaled.service
Wants=tailscaled.service
```

Le répertoire exporté et son organisation, au compte agent :

```sh
install -d -m 0700 -o swarm-agent -g swarm-agent \
  /srv/swarm-exec /srv/swarm-exec/workspace /srv/swarm-exec/runtime
```

- `workspace/` — les arbres de travail des équipes sur cet hôte. Clone les
  dépôts ici, sur l'hôte (§7.4).
- `runtime/` — écrit par le serveur (répertoires de config par session,
  `mcp.json`, fichiers d'env secrets, fichiers pid, marqueurs de santé, le seed
  de confiance claude). N'y mets rien toi-même.

`/etc/exports` (uid/gid du §4.1) :

```
/srv/swarm-exec  100.a.b.c(rw,sync,no_subtree_check,all_squash,anonuid=1001,anongid=1001)
```

```sh
exportfs -ra
systemctl restart nfs-server
ss -ltn | grep 2049          # doit montrer 100.x.y.z:2049 seulement
```

`all_squash` ramène toute écriture du serveur au compte agent : aucune
correspondance d'uid à gérer (et voir §2 pour ce que ça implique côté serveur).
`sync` est le choix sûr ; c'est aussi pourquoi écrire beaucoup de petits
fichiers à travers le montage est lent (§7.4).

---

## 5. Préparer le serveur

### 5.1 Monter l'export

```sh
sudo install -d -m 0700 -o <compte-de-l-instance> /mnt/swarm-exec
sudo install -d /mnt/swarm-exec/agent-host
```

`/etc/fstab` :

```
100.x.y.z:/srv/swarm-exec  /mnt/swarm-exec/agent-host  nfs4  soft,timeo=50,retrans=2,vers=4.2,proto=tcp,noatime,actimeo=60,nconnect=4,nosymfollow,nodev,nosuid,_netdev,nofail  0  0
```

```sh
sudo mount /mnt/swarm-exec/agent-host
findmnt -no OPTIONS /mnt/swarm-exec/agent-host | tr , '\n' | grep -xE 'nosymfollow|nodev|nosuid'   # trois lignes
```

Pourquoi chaque option compte :

- **`nosymfollow`, `nodev`, `nosuid` — les trois obligatoires.** L'hôte écrit
  lui aussi dans son export : un hôte hostile peut y déposer des liens
  symboliques (pour faire lire ou écrire au serveur ses propres fichiers), des
  fichiers de périphérique, des FIFO ou des fichiers set-uid. Ces options font
  refuser au noyau de suivre un lien, d'ouvrir un périphérique ou d'honorer un
  bit set-uid sur ce montage. swarm-os lit la table des montages avant
  d'utiliser un hôte et le marque `down` (`mount-unsafe`) s'il en manque une.
  En défense en profondeur, il ouvre aussi les fichiers sous le montage sans
  suivre les liens, en non bloquant, et seulement s'il s'agit de fichiers
  ordinaires.
- **`soft,timeo=50,retrans=2`** — si l'hôte disparaît, les appels fichiers
  échouent en `EIO` au bout de ~15 s au lieu de bloquer indéfiniment. Un montage
  `hard` sur un hôte mort gèlerait tout le serveur, équipes locales comprises.
- `vers=4.2,proto=tcp` — NFSv4 seulement ; `noatime,actimeo=60,nconnect=4` —
  divisent à peu près par deux la latence des lectures à travers le montage.
- `_netdev,nofail` — le serveur démarre même si l'hôte est injoignable. Si le
  VPN monte tard, ajoute `x-systemd.after=<unité du vpn>`.

C'est le répertoire parent en `0700` qui tient les autres utilisateurs locaux du
serveur à l'écart du montage (§2).

### 5.2 Déploiements Docker

Le conteneur doit voir l'export et la clé. Monte l'export **sur l'OS hôte**
(ci-dessus) et lie-le dans le conteneur avec la propagation `rslave`, pour qu'un
remontage côté hôte (après un reboot ou une coupure réseau) atteigne le
conteneur en marche. Lie le répertoire parent, pour que les hôtes ajoutés plus
tard apparaissent aussi. Écris un fichier compose en plus à côté de ton kit, par
ex. `docker-compose.exec-hosts.yml` :

```yaml
services:
  swarm-os:
    volumes:
      - type: bind
        source: /mnt/swarm-exec
        target: /exec-hosts
        bind:
          propagation: rslave
      - ${HOME}/.swarm-os/exec-keys:/exec-keys:ro
```

et déploie en l'ajoutant à tes fichiers habituels :

```sh
docker compose --env-file .env -f examples/docker-compose.dist.yml \
  [-f examples/docker-compose.ssh.yml] -f docker-compose.exec-hosts.yml up -d
```

`./install.sh` ne passe que ses propres fichiers compose : après l'avoir relancé,
relance la commande ci-dessus. La mise à jour en un clic réutilise les fichiers
avec lesquels le conteneur en marche a été créé, elle garde donc celui-ci.

Les chemins de `exec-hosts.json` sont des chemins **du conteneur** : ici `mount`
vaut `/exec-hosts/agent-host` et `keyPath` `/exec-keys/agent-host`.

Cette disposition garde chaque équipe sur une seule machine. Pour des **équipes
mixtes** — un lead sur l'hôte intégré dont les workers tournent sur
`agent-host`, tous dans le même arbre (§7.1) — le répertoire du lead doit être à
la fois sous le workspace du serveur et sur l'hôte : monte alors l'export **sous
le workspace du conteneur** : `target: /workspace/.exec-hosts`, et `mount`
devient `/workspace/.exec-hosts/agent-host`. (Avec le transport intégré `ssh`,
voir le §5.3, qui demande la même chose.)

### 5.3 Avec le transport intégré `ssh`

Quand l'instance elle-même tourne en `SWARM_OS_AGENT_TRANSPORT=ssh`, les agents
de l'hôte intégré tournent sur l'OS hôte du serveur et voient des chemins de
l'hôte, pas du conteneur. Pour qu'ils voient l'arbre d'un hôte distant (un lead
sur l'hôte intégré avec des workers sur `agent-host`, par exemple), monte
l'export **sur l'OS hôte sous `SWARM_OS_HOST_WORKSPACE_ROOT`** (ton
`WORKSPACE_PATH`), par ex. `$WORKSPACE_PATH/.exec-hosts/agent-host`, et donne au
bind du workspace la propagation `rslave` :

```yaml
services:
  swarm-os:
    volumes:
      - type: bind
        source: ${WORKSPACE_PATH}
        target: /workspace
        bind:
          propagation: rslave
      - ${HOME}/.swarm-os/exec-keys:/exec-keys:ro
```

`mount` dans `exec-hosts.json` vaut alors `/workspace/.exec-hosts/agent-host`. Si
l'export n'est monté que dans le conteneur, ou si le bind ne propage pas, un
agent intégré envoyé là trouve un répertoire vide et y travaille sans se
plaindre. Garde le répertoire qui contient le point de montage en `0700` (§2).

---

## 6. `exec-hosts.json`

Le fichier vit dans le répertoire de données de l'instance :
`/data/exec-hosts.json` dans le conteneur, soit `$DATA_PATH/exec-hosts.json` sur
le serveur. Pas de fichier = pas d'hôte supplémentaire ; l'hôte intégré (id
`builtin`, quel que soit le transport de l'env) existe toujours.

```json
{
  "hosts": [
    {
      "id": "agent-host",
      "ssh": {
        "target": "swarm-agent@100.x.y.z",
        "keyPath": "/exec-keys/agent-host",
        "port": 22
      },
      "mount": "/exec-hosts/agent-host",
      "hostRoot": "/srv/swarm-exec",
      "home": "/home/swarm-agent",
      "maxAgents": 6
    }
  ]
}
```

| Champ | Requis | Défaut | Sens et règles |
|---|---|---|---|
| `id` | oui | — | Slug : minuscules, chiffres et tirets, commence par une lettre ou un chiffre, 31 caractères max. Unique. `builtin` est réservé. Enregistré sur les sessions, équipes et rôles — renommer un hôte les rend orphelins. |
| `enabled` | non | `true` | `false` refuse les nouvelles sessions sur l'hôte avec une erreur explicite (§9). |
| `ssh.target` | oui | — | `user@adresse`. Ni espace ni guillemet, ne doit pas commencer par `-`. |
| `ssh.keyPath` | oui | — | Chemin absolu de la clé privée **dans le système de fichiers du process serveur** (celui du conteneur, sous Docker). |
| `ssh.port` | non | `22` | 1–65535. |
| `mount` | oui | — | Chemin absolu, côté serveur, où l'export est monté. Ne doit pas chevaucher le `mount` d'un autre hôte, ni être dans le répertoire de données ou le contenir, ni contenir la racine du workspace (il peut être *dessous*, §5.3). |
| `hostRoot` | oui | — | Le répertoire exporté tel que l'hôte le voit. Les chemins des agents sont `mount/…` réécrits en `hostRoot/…`. |
| `home` | oui | — | Home du compte agent sur l'hôte. Les répertoires d'état des CLI sont dessous par défaut. |
| `dirs.claude` / `dirs.codex` / `dirs.gemini` | non | `<home>/.claude`, `<home>/.codex`, `<home>/.gemini` | Surcharges des répertoires d'état des CLI côté hôte. |
| `geminiAuthType` | non | détecté | `security.auth.selectedType` de gemini sur cet hôte. Non défini : `oauth-personal` quand la vérification de l'hôte trouve des identifiants OAuth gemini, sinon le défaut habituel de gemini. |
| `remotePorts.mcp` / `remotePorts.hook` | non | dérivés | Ports loopback, côté hôte, des deux tunnels. Les deux ou aucun ; ils doivent différer. Le défaut est une paire stable dans 20000–39999, dérivée du nom de l'instance (`SWARM_OS_PROJECT_NAME`) et de l'id de l'hôte, pour que deux instances utilisant un même hôte ne se percutent pas. |
| `maxAgents` | non | aucun | Plafond de sessions vivantes sur cet hôte, toutes équipes confondues. Entier ≥ 1, ou `null`. |

Tous les chemins doivent être absolus ; les `/` finaux sont retirés. Les clés
inconnues sont refusées (une faute de frappe est une erreur, pas ignorée).

**Rechargement.** Le fichier est relu paresseusement — au spawn, à la
vérification ou au listing suivant un changement de sa date de modification ou
de sa taille. Ni redémarrage, ni watcher. Un fichier **invalide** ne retire pas
les hôtes : la dernière version valide reste en service et l'erreur est
affichée par `GET /exec-hosts` (`fileError`) et dans l'UI. Supprimer le fichier
retire tous les hôtes définis par l'utilisateur.

**Clés d'hôte.** La première connexion accepte et épingle la clé SSH de l'hôte
(`accept-new`) dans `<dataDir>/ssh/known_hosts.<id>`, qui survit à la recréation
du conteneur. `GET /exec-hosts` affiche les empreintes épinglées
(`hostKeyFingerprints`) : compare-les avec `ssh-keygen -lf
/etc/ssh/ssh_host_ed25519_key.pub` sur l'hôte. Si l'hôte est réinstallé,
supprime ce fichier pour accepter la nouvelle clé.

**Autres fichiers par hôte** sous le répertoire de données : la socket du master
`<dataDir>/s/<id>.sock` (ou sous le répertoire temporaire du système quand ce
chemin serait trop long) et son journal `<id>.sock.log`.

Vérifie l'hôte une fois le fichier enregistré — dans l'UI, **Settings ▸ HOSTS ▸
CHECK NOW** sur la carte de l'hôte, ou :

```sh
curl -s -X POST -H "X-Auth-Token: $TOKEN" http://127.0.0.1:8787/exec-hosts/agent-host/check
```

La réponse est la vue de l'hôte : `health.state` (`ok`, `degraded`, `down`, ou
`unknown` avant la première vérification), `health.reason`, et
`health.details` (chemins et versions des CLI, les deux sens du montage, les
deux tunnels, seed de confiance, OAuth gemini). `GET /exec-hosts` liste chaque
hôte avec la même vue plus `liveAgents` / `maxAgents`.

**Settings ▸ HOSTS** dans l'UI montre la même chose, une carte par hôte (en
lecture seule — les hôtes se déclarent dans le fichier, pas dans l'UI) : la
pastille de santé (`OK`, `DEGRADED`, `DOWN`, `NOT CHECKED` pour `unknown`,
`DISABLED`, plus `STALE` quand la dernière vérification complète a plus de
60 s) et sa raison, `TARGET`, `AGENTS` (vivants / plafond), `LAST CHECK` (âge et
latence), `MOUNT` (→ `hostRoot`), `HOST KEY` (empreintes épinglées),
`BINARIES` (version de chaque CLI, ou « not on PATH »), `LINKS` (montage dans
les deux sens, statut HTTP des tunnels `mcp` et `hook`, seed de confiance), la
liste des problèmes, et **CHECK NOW**. Un fichier invalide affiche son
`fileError` en tête. La section est masquée sur une instance sans hôte
déclaré.

---

## 7. Utilisation

### 7.1 Choisir un hôte

L'hôte d'une session se résout comme son provider :
**session > équipe > rôle > intégré**, puis il est enregistré sur la session —
une reprise revient toujours sur le même hôte. Une équipe enregistre l'hôte sur
lequel elle a été **créée** : changer plus tard l'hôte par défaut de son rôle ne
touche que les nouvelles équipes.

| Où | Champ |
|---|---|
| Création d'équipe, `POST /orchestrators` | `defaults.execHost` — le défaut de l'équipe pour son lead et ses workers |
| Ajout d'un worker, `POST /orchestrators/:id/workers` | `execHost` — ce worker seulement (absent : équipe > rôle > intégré) |
| Création / édition de rôle, `/roles` | `defaultExecHost` |
| Outil MCP du lead `team.spawn_worker` | `exec_host` (absent : l'hôte du lead lui-même) |

Dans l'UI (tous les contrôles d'hôte sont masqués sur une instance sans hôte
déclaré) :

- un sélecteur **HOST** est à côté de PROVIDER dans la boîte New Team, l'ajout
  de worker, la boîte de rôle et la page Roles. Sa première entrée hérite (le
  défaut du rôle, sinon l'hôte intégré) ; un hôte qui ne peut pas prendre
  d'agent reste listé avec la raison (`unchecked`, `degraded`, `down`, `full`),
  seul un hôte désactivé n'est pas sélectionnable. La liste des providers est
  alors sondée sur cet hôte ;
- la boîte New Team et les rôles ont aussi **SPAWN HOSTS**, la liste
  d'autorisation du §7.2, en pastilles à bascule (la première pastille d'une
  équipe, **role's**, hérite de la liste du rôle) ;
- un agent qui n'est pas sur l'hôte intégré porte un badge **⇄ hôte** sur son
  nœud de la carte et dans son en-tête (desktop et mobile) ;
- l'onglet **CONFIG** d'une équipe a un bloc **EXEC HOSTS** : l'hôte de
  l'agent, celui de l'équipe et ses SPAWN HOSTS, modifiables (EDIT / SAVE)
  tant que l'équipe tourne.
- dans la boîte New Team, l'aide du champ CWD passe au workspace de l'hôte
  quand un HOST distant est choisi.

Une équipe sur un hôte distant a le `cwd` de son lead sous le workspace de cet
hôte : donne-le relatif à `workspace/` (`mon-depot`), ou tel que l'hôte le voit
(`/srv/swarm-exec/workspace/mon-depot`). Le répertoire doit déjà exister.

Toutes les sessions d'une équipe doivent voir le même arbre ; une session dont
le répertoire n'est pas sur son hôte est refusée au spawn avec
`CWD_NOT_ON_HOST` :

- un worker sur un hôte distant ne peut pas utiliser un arbre de l'hôte
  intégré ;
- un worker sur l'hôte intégré ne peut pas utiliser l'arbre d'un hôte distant,
  sauf si le montage de cet hôte est à l'intérieur du workspace du serveur —
  jamais un worker qui modifie par NFS un arbre que le serveur se contente de
  monter ;
- une **équipe mixte** — un lead sur l'hôte intégré, des workers sur
  `agent-host` — demande donc l'export monté sous le workspace du serveur
  (§5.2, §5.3) et le `cwd` du lead sous ce montage
  (`.exec-hosts/agent-host/workspace/mon-depot`). Ses workers héritent alors
  de l'arbre du lead sur l'une ou l'autre machine. Avec la disposition simple du
  §5.2, un lead intégré peut quand même donner à un worker distant son propre
  arbre en passant un `cwd` explicite dans le workspace de l'hôte, mais les
  deux ne partagent pas de fichiers.

Les workers ajoutés depuis l'UI ou `POST /orchestrators/:id/workers` prennent
toujours le `cwd` du lead : la même règle décide des hôtes qu'ils peuvent
utiliser.

Un hôte inconnu, désactivé ou inutilisable est toujours une **erreur**, jamais
un repli silencieux sur l'hôte intégré.

### 7.2 Ce qu'un lead peut créer

Un lead peut donner à ses workers son **propre** hôte, ou un hôte de la liste
d'autorisation de son équipe, à défaut de celle de son rôle :

- équipe : `defaults.execHostAllow` à la création, ou
  `PATCH /orchestrators/:id` avec `{"execHostAllow": ["agent-host"]}`
  (`null` l'efface et renvoie à celle du rôle ; `[]` veut dire « son propre
  hôte seulement », en ignorant le rôle) ;
- rôle : `execHostAllow`.

Dans l'UI : les pastilles SPAWN HOSTS de la boîte New Team et des rôles, et
EDIT dans le bloc EXEC HOSTS de l'onglet CONFIG d'une équipe vivante
(**role's** = `null` ; aucune pastille = `[]`).

Les ids sont vérifiés à l'enregistrement (id inconnu → 400
`UNKNOWN_EXEC_HOST`) ; la liste du rôle est lue en direct. Tout le reste est
refusé au lead avec `PERMISSION_DENIED`, qui nomme les hôtes permis. Toi, par
l'API ou l'UI, tu n'es pas soumis à cette liste.

Le lead découvre ses options avec `team.whoami()` : `exec_host` (où il tourne)
et `spawnable_exec_hosts` (son propre hôte d'abord, puis les hôtes autorisés,
chacun avec sa santé et `max_agents`). Ses instructions lui disent d'y regarder
avant de passer `exec_host`. Les échecs de `team.spawn_worker` portent les mêmes
codes que l'API REST (`HOST_UNAVAILABLE` et `HOST_AT_CAPACITY` peuvent se
résoudre ; `INVALID_EXEC_HOST` et `CWD_NOT_ON_HOST` non).

### 7.3 Les providers par hôte

La disponibilité se calcule **par hôte** : une CLI installée sur le serveur ne
dit rien de `agent-host`. `GET /providers?execHost=agent-host` (et le sélecteur
de provider de l'UI une fois l'hôte choisi) répond pour cet hôte : une CLI
introuvable sous `bash -lc` là-bas est indisponible ; les modèles codex
viennent du cache CLI de cet hôte, tout comme le modèle par défaut d'un agent
codex là-bas (ce qu'accepte le compte connecté sur cet hôte) ; opencode et kilo sont toujours indisponibles sur un
hôte distant. Installe une CLI sur l'hôte et elle est prise en compte à la
vérification suivante (sous 60 s, ou tout de suite avec
`POST /exec-hosts/:id/check`).

### 7.4 Travailler sur l'hôte, pas à travers le montage

Le montage sert au serveur et à l'hôte à partager les fichiers par session ; ce
n'est pas un moyen rapide de travailler sur les arbres. Mesures prises pendant
le développement (un hôte à travers un VPN) :

| Charge | Local | À travers le montage (froid / chaud) |
|---|---|---|
| `git status`, petit dépôt (736 fichiers) | ≤ 0,06 s | 0,96 s / 0,12 s |
| `find`, arbre de 15,6k fichiers | 0,06 s | 11,0 s / 3,1 s |
| `git status`, même arbre | 0,24 s | 13,6 s / 1,2 s |
| `git clone`, petit dépôt | 0,29 s | 56 s |

Donc : **clone, installe les dépendances et builde sur l'hôte**, sous
`swarm-agent`, dans `/srv/swarm-exec/workspace/` — les agents font exactement
ça, à vitesse locale. Les vues de ces arbres côté serveur (IDE, vues git)
marchent mais sont lentes sur les gros dépôts. **Codegraph est désactivé** pour
tout arbre sous un montage d'hôte.

### 7.5 Capacité

`maxAgents` plafonne les **nouvelles** sessions sur un hôte pour toute
l'instance ; un spawn au-delà reçoit `HOST_AT_CAPACITY` (409). Les sessions
reprises (boot, restart, perte de lien) gardent la place qu'elles avaient — et
une session **en attente** de reprise (lien perdu, ou worker dont l'hôte était
tombé au démarrage) compte toujours, pour qu'un nouveau spawn ne prenne pas sa
place entre-temps. Les plafonds habituels d'équipes et de workers de l'instance
s'appliquent en plus.

### 7.6 Quand le lien tombe

- Le serveur remarque un lien mort en ~45 s. L'hôte passe `down`
  (`transport-lost`) et ses sessions deviennent `interrupted`
  (`transport-lost`) — pas « plantées ». Un agent qui plante vraiment alors que
  la connexion est saine est distingué et traité comme un échec ordinaire.
- Chaque session perdue est reprise **en place** (même id, même transcript) dès
  que l'hôte répond de nouveau, avec un délai de 2 s à 60 s entre les essais.
  Avant chaque reprise, le serveur tue sur l'hôte ce qui survit de l'ancienne
  session — la CLI et tous les sous-process qu'elle a lancés — pour que deux
  agents ne partagent jamais un arbre.
- Après **30 minutes** sans succès, il abandonne : la session reste
  `interrupted` (`transport-lost-abandoned`), et un lead qui abandonne arrête
  son équipe. Relance l'équipe une fois l'hôte revenu.

### 7.7 Au démarrage

Les sessions dont l'hôte n'est pas prêt au démarrage du serveur ne sont
**jamais déplacées** ailleurs. Leurs lignes sont marquées `interrupted` /
`host-unavailable` avec la raison. Les workers sont repris en place dès que leur
hôte répond (même délai et même limite de 30 minutes, puis
`host-unavailable-abandoned`). Un **lead** dont l'hôte était tombé au démarrage
n'est pas réessayé : l'équipe reste `interrupted`, et tu la relances une fois
l'hôte revenu.

### 7.8 Arrêt

Arrêter une session sur un hôte (KILL, retrait d'un worker, arrêt ou
suppression de l'équipe) termine son client SSH, ce qui raccroche le terminal
de l'agent sur l'hôte. Une CLI qui l'ignore (ainsi que SIGTERM) continuerait d'y
tourner : environ 5 s après la fin de la session, le serveur lance donc aussi
pour elle le nettoyage des orphelins sur l'hôte (SIGTERM, puis SIGKILL 3 s plus
tard, sur chaque process qui porte le marqueur de cette session). Il tourne en
arrière-plan — l'arrêt lui-même ne l'attend jamais — et il est sauté (journal
`stop.orphan_kill_skipped`) si l'hôte n'est pas utilisable à ce moment.

---

## 8. Dépannage

Commence par `POST /exec-hosts/<id>/check` et lis `health.reason` et
`health.details.issues`. Les erreurs SSH du master lui-même sont dans
`<dataDir>/s/<id>.sock.log`. Les raisons et codes sont affichés en anglais,
tels quels.

| Raison / erreur | Cause | Correction |
|---|---|---|
| `mount-unsafe: nothing is mounted at <mount>` | L'export n'est pas monté là où le dit `mount` — ou pas visible dans le conteneur. | Monte-le (§5.1) ; sous Docker, vérifie le bind et sa propagation `rslave` (§5.2). |
| `mount-unsafe: <chemin> is mounted without <options>` (par ex. `without nodev,nosuid`) | Il manque des options de montage obligatoires — chacune est listée. | Ajoute `nosymfollow,nodev,nosuid` à la ligne fstab, `umount` + `mount`, puis revérifie. Sous Docker, vérifie aussi l'option dans le conteneur. |
| `mount-unsafe: <chemin> is not a real directory` | Une entrée de premier niveau de l'export (`workspace`, `runtime`, `runtime/…`) est un lien ou un fichier. | Remplace-la par un vrai répertoire sur l'hôte. |
| `mount-unavailable: …` | Le serveur n'a pas pu écrire ou lire à travers le montage à temps (export bloqué, permissions), ou pas pu écrire le seed de confiance. | Vérifie le VPN et `nfs-server` sur l'hôte, la ligne d'export, et que `/srv/swarm-exec` appartient au compte de `anonuid`. |
| `mount-mismatch: …` | Le serveur et l'hôte ne voient pas le même répertoire. | `mount` et `hostRoot` doivent désigner le même arbre : compare le chemin exporté avec `hostRoot`. |
| `runtime-unwritable: …` | Le compte agent ne peut pas écrire `<hostRoot>/runtime`. | `chown -R swarm-agent: /srv/swarm-exec/runtime`. |
| `auth: Permission denied …` | Clé non autorisée, mauvais utilisateur dans `target`, ou `keyPath` illisible par le process serveur. | Vérifie `authorized_keys`, la cible, et le propriétaire et le mode de la clé dans le conteneur. |
| `auth: Host key verification failed` | La clé SSH de l'hôte a changé depuis son épinglage. | Si c'est attendu (réinstallation), supprime `<dataDir>/ssh/known_hosts.<id>` ; sinon, enquête. |
| `unreachable: …` | Pas de connexion SSH (VPN tombé, mauvaise adresse ou mauvais port), ou le script de vérification n'est pas allé au bout. | `ssh -i <clé> swarm-agent@100.x.y.z true` depuis le serveur (depuis le conteneur sous Docker). |
| `tunnel-down: port in use` | L'hôte tient encore les ports des tunnels : une ancienne connexion après une coupure réseau, ou une autre instance sur les mêmes ports. | Se résout normalement en ~80 s avec le keepalive sshd (§4.4) — vérifie qu'il est en place. Sinon, mets des `remotePorts` distincts, ou trouve le détenteur avec `ss -ltnp` sur l'hôte. |
| `tunnel-down: no answer on the mcp and/or hook forward` | La connexion est établie mais un tunnel ne répond pas. | Vérifie qu'`AllowTcpForwarding` permet le forwarding distant pour ce compte, puis revérifie. |
| `tunnel-down: master exited` | Le master SSH est mort (réseau, redémarrage de sshd). | Automatique : le prochain spawn ou la prochaine vérification le recrée. |
| `transport-lost` | Le lien est tombé pendant que des agents tournaient. | Reprise automatique (§7.6). Si rien ne revient, répare le lien et revérifie. |
| `curl not found on the host` (degraded) | Pas de `curl` sur l'hôte. | Installe-le : sans lui, les hooks des agents n'atteignent jamais le serveur. |
| `no provider CLI found on the host (bash -lc)` (degraded) | Aucune CLI dans le `PATH` du shell de login. | §4.2 ; teste avec `sudo -iu swarm-agent bash -lc 'command -v claude'`. |
| `` `<cli>` is not on PATH on exec host '<id>' `` | Cette CLI manque là-bas, ou n'est que dans le `PATH` d'un shell interactif. | Installe-la, ou déplace sa ligne `PATH` dans `~/.profile` ; puis revérifie. |
| `no ~/.claude.json on the host` (degraded) | claude n'a jamais été lancé sous ce compte. | Lance `claude` une fois sous `swarm-agent`. |
| 503 `HOST_UNAVAILABLE` | La santé de l'hôte est `down` ; la raison est dans le corps. Un hôte trouvé `down` il y a moins de 10 s échoue tout de suite. | Corrige la raison ci-dessus, puis revérifie. |
| 409 `HOST_AT_CAPACITY` | `maxAgents` sessions vivantes y tournent déjà. | Attends, arrêtes-en, ou augmente `maxAgents`. |
| 409 `PROVIDER_UNAVAILABLE` (MCP : `PROVIDER_UNAVAILABLE: …`) | Cette CLI n'est pas disponible sur cet hôte (`unavailableReason` dit pourquoi). | §7.3. opencode, kilo : fais tourner cette équipe sur l'hôte intégré. |
| 400 `INVALID_EXEC_HOST` | Hôte inconnu ou désactivé, ou opencode / kilo sur un hôte distant. | Vérifie l'id dans `GET /exec-hosts`, `enabled`, et `fileError`. |
| `cwd … is not under workspace of exec host '<id>'` | Le répertoire de l'équipe ou du worker n'est pas dans le `workspace/` de cet hôte, ou n'existe pas. | Crée-le sur l'hôte sous `/srv/swarm-exec/workspace/` et passe-le relatif à ce dernier. |
| 400 `CWD_NOT_ON_HOST` | Le répertoire de la session (souvent hérité du lead) n'est pas sur l'hôte où elle tournerait. | §7.1 : monte l'export sous le workspace du serveur pour une équipe mixte, ou donne au worker un `cwd` sur son hôte. |
| `PERMISSION_DENIED` de `team.spawn_worker` | Le lead a demandé un hôte hors du sien et de sa liste d'autorisation. | §7.2. |
| `fileError` dans `GET /exec-hosts` | `exec-hosts.json` est invalide ; la dernière version valide reste en service. | Le message nomme chaque champ en faute (§6). |
| claude s'arrête sur un écran de thème / d'onboarding | Le seed de confiance n'a pas été écrit (cherche `mount-unavailable`). swarm-os marque normalement l'onboarding comme fait. | Répare le montage, revérifie, relance la session. |
| claude tourne mais aucun transcript n'apparaît | Le `~/.claude` du compte n'est pas là où swarm-os le croit (`home` ou `dirs.claude` faux), donc les liens par session pendent. La vérification crée les répertoires partagés manquants sous le chemin configuré. | Corrige `home` / `dirs.claude`, revérifie. |
| « Control socket … already exists, disabling multiplexing » dans le journal du master | Une socket périmée d'un master tué. | swarm-os la supprime lui-même après un test de vie raté ; si ça persiste, arrête l'instance et supprime `<dataDir>/s/<id>.sock`. |

---

## 9. Retirer un hôte

1. Mets `"enabled": false` sur l'hôte : les nouvelles sessions y sont refusées.
2. Arrête ou déplace les équipes qui l'utilisent, jusqu'à ce que
   `GET /exec-hosts` affiche `liveAgents: 0`. Retire-le des rôles
   (`defaultExecHost`) et des listes d'autorisation (`execHostAllow`). Les
   sessions laissées dessus ne pourront plus être reprises une fois l'hôte
   retiré.
3. Copie ce que tu veux garder hors de `/srv/swarm-exec/workspace/`.
4. Retire l'entrée de `exec-hosts.json`. Pas besoin de redémarrer : à la
   relecture suivante du fichier, le serveur ferme la connexion SSH de l'hôte
   (et ses deux tunnels) dès qu'aucune session ne l'utilise plus. Mettre
   `"enabled": false` fait de même.
5. Sur le serveur : supprime `<dataDir>/ssh/known_hosts.<id>` et
   `<dataDir>/s/<id>.sock*`, retire le bind compose si c'était le dernier hôte,
   `umount` l'export, retire sa ligne fstab, supprime la clé.
6. Sur l'hôte : retire la clé d'`authorized_keys`, la ligne de `/etc/exports`
   (`exportfs -ra` ; arrête `nfs-server` si rien d'autre ne s'en sert), le bloc
   `Match User`, et le compte (`userdel -r swarm-agent`) s'il ne servait à rien
   d'autre.

Voir aussi : [install.fr.md](install.fr.md) · [usage.fr.md](usage.fr.md) ·
[SECURITY.md](../../SECURITY.md) (en anglais).

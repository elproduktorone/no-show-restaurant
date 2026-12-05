# No-Show Restaurant

Application web simple pour restaurateurs : réservations prises au téléphone, acompte par virement avec QR code, message WhatsApp ou e-mail au client, suivi jusqu'au no-show.

Une marque **elproduktor**.

- L'application **n'encaisse rien** : le client paie par virement directement sur le compte du restaurant.
- Aucun message n'est envoyé aux clients sans qu'un membre du personnel appuie sur « Envoyer ».
- Plusieurs restaurants peuvent utiliser la même installation, chacun avec ses données séparées.

## Ce qu'il faut avant d'installer

- Un serveur avec **Docker** (par exemple un VPS avec Coolify).
- Idéalement un **nom de domaine** avec **https** (Coolify s'en occupe).
- Un **compte Gmail** pour les e-mails du service, avec la validation en deux étapes activée et un **mot de passe d'application** (myaccount.google.com/apppasswords). Sans lui, l'application marche, mais sans validation d'e-mail ni « mot de passe oublié ».

## Installation avec Coolify

1. Nouveau projet › nouvelle ressource › « Public Repository » (ou privé), et collez l'adresse de ce dépôt.
2. Type de construction : **Dockerfile**. Port : **8087**.
3. Stockage : ajoutez un **volume persistant** monté sur **/data**. Sans lui, toutes les données sont perdues à chaque mise à jour.
4. Variables d'environnement : recopiez celles du fichier `.env.example` et mettez vos valeurs. Cochez « secret » pour `SYS_SMTP_PASS`.
5. Domaine : indiquez votre adresse (https). Déployez.
6. Ouvrez tout de suite `votre-adresse/admin` et créez votre accès exploitant (e-mail + mot de passe). Le premier qui le fait devient l'exploitant.
7. Ouvrez l'adresse et créez votre restaurant si vous en avez un.

## Installation avec Docker seul

```
cp .env.example .env        # puis remplissez .env
docker build -t noshow .
docker run -d --name noshow --restart unless-stopped --env-file .env -p 8087:8087 -v noshow-data:/data noshow
```

Mettez ensuite un serveur web (Caddy, nginx…) devant le port 8087 pour avoir le https.

Si vous montez un dossier du serveur au lieu d'un volume Docker, il doit appartenir à l'utilisateur 1000 (`chown 1000:1000 dossier`).

## Les réglages (variables d'environnement)

| Variable | À quoi elle sert |
|---|---|
| `SYS_SMTP_USER` / `SYS_SMTP_PASS` | Gmail qui envoie les e-mails du service (validation, mot de passe oublié). |
| `SIGNUP` | `single` : un seul restaurant, puis inscriptions fermées. `open` : tout le monde peut créer un restaurant. `closed` : personne. |
| `TZ_RESTO` | Fuseau horaire (par défaut Europe/Brussels). |

Tout le reste (nom du restaurant, IBAN, acompte, équipe, Gmail du restaurant pour écrire aux clients) se règle **dans l'application**.

## Mise à jour

Avec Coolify : envoyez la nouvelle version sur le dépôt, puis « Deploy » (ou automatiquement avec un webhook). Les données du volume `/data` ne sont pas touchées.

## Sauvegardes

L'application garde une copie quotidienne de ses données pendant 14 jours dans `/data/backups`. Ces copies restent **sur le même serveur** : prévoyez aussi une sauvegarde ailleurs (par exemple les sauvegardes de volumes de Coolify vers un stockage externe).

## Données personnelles

Le restaurateur saisit les noms, téléphones et e-mails de ses clients. Celui qui héberge l'application est responsable de leur protection (RGPD). Des modèles de textes se trouvent dans le dossier `legal/` : ce sont des **brouillons à faire relire** par un professionnel avant toute ouverture au public.

## Licence

À définir.

# Albums photo pCloud

Appli web statique (HTML/CSS/JS, sans serveur) pour parcourir des photos rangées dans pCloud sous forme d'albums.

Hébergée sur Cloudflare Workers : https://albums.phuc-lehong.workers.dev/

- `public/` : l'appli (HTML/CSS/JS), servie telle quelle.
- `worker/index.js` : petit intermédiaire pCloud sous `/api/*`. pCloud refuse aux pages web (Referer) toute lecture du contenu d'un fichier ; le Worker fait ces appels côté serveur avec le jeton que lui transmet le navigateur, sans rien stocker.
  - `GET /api/albums`, `PUT /api/albums` : lit / remplace `/Albums-app/albums.json` (seule écriture, refusée si le dossier n'appartient pas au compte connecté) ;
  - `GET /api/photo?id=…` : original d'une photo (lecture seule).
- Connexion OAuth 2.0 pCloud (flux implicite, `state` anti-CSRF, serveur `api`/`eapi` détecté). Le jeton reste dans le navigateur.
- Le navigateur appelle directement pCloud pour les lectures permises (`listfolder`, `getthumbslinks`, `userinfo`) et n'appelle aucune méthode d'écriture.
- Un album = dossiers (dynamiques) + sélection libre − photos masquées ; titre, description, couverture, tri. Visionneuse plein écran (clavier, glisser, pincer, molette, diaporama, ⤓ original).

## Déploiement

Le Worker `albums` est relié à ce dépôt (Workers & Pages → albums → Settings → Builds) : chaque push sur `main` est redéployé (`npx wrangler deploy`, config `wrangler.jsonc`).

## Déclarer l'appli chez pCloud (une seule fois)

1. Se connecter sur https://my.pcloud.com **avec le compte dédié à l'appli** (le 2e compte), puis ouvrir https://docs.pcloud.com/my_apps/.
2. Créer une nouvelle appli (« New app »), nom libre, ex. « Albums ».
3. Dans les réglages de l'appli, ajouter l'adresse de redirection (Redirect URI) **exactement** :
   `https://albums.phuc-lehong.workers.dev/` (avec la barre finale).
   Pour tester en local, ajouter aussi `http://localhost:8000/`.
4. Copier le **Client ID** (le Client secret ne sert pas et ne doit jamais être mis ici).
5. Le mettre dans `config.js` (`clientId: "..."`), ou le saisir directement dans l'appli (bouton Réglages de l'écran de connexion).

Le dossier partagé doit avoir été **accepté** par le 2e compte (invitation de partage) pour apparaître à la racine de l'explorateur.

## Tester en local

```
npx wrangler dev
```
puis ouvrir http://localhost:8787/ (ajouter cette adresse aux Redirect URIs pCloud).

## Format de albums.json

```json
{ "version": 1, "albums": [ {
  "id": "…", "title": "Vacances", "description": "", "cover": 123456, "sort": "date-asc",
  "folders": [ { "id": 7890, "recursive": true } ],
  "photos":  [ { "fileid": 123456, "name": "IMG_1.jpg", "date": 1704103200000, "folderid": 7890 } ],
  "exclude": [ 111 ] } ] }
```
Les photos et dossiers sont référencés par leur identifiant pCloud : renommer ou déplacer une photo ne casse pas l'album.

Note : pCloud ne fournit pas la date EXIF dans les listings ; le tri « date » utilise la date de modification du fichier.

# Albums photo pCloud

Appli web statique (HTML/CSS/JS, sans serveur) pour parcourir des photos rangées dans pCloud sous forme d'albums.

- Connexion OAuth 2.0 pCloud (flux implicite `response_type=token`, `state` anti-CSRF, serveur `api`/`eapi` détecté automatiquement). Le jeton reste dans le navigateur (localStorage) et est effacé de l'URL.
- **Lecture seule sur les photos** : l'appli n'appelle que des méthodes de lecture (`listfolder`, `getthumbslinks`, `userinfo`). Les méthodes d'écriture (`createfolderifnotexists`, `createfolder`, `uploadfile`, `deletefolderrecursive`) sont verrouillées dans le code et n'agissent que dans `/Albums-app/db` du compte connecté.
- **Stockage des albums** : pCloud interdit aux applis web de lire le contenu d'un fichier (`gettextfile`, `getfilelink`, `getzip` et liens publics renvoient 1000 ou 7010). Le JSON des albums est donc encodé en base64url et découpé dans les *noms* de petits fichiers : `/Albums-app/db/g<horodatage>/00000.<morceau>`, …, `end.<nombre>`. Chaque enregistrement écrit une nouvelle version puis supprime les anciennes. Ne pas modifier ce dossier à la main.
- La visionneuse affiche la miniature pCloud la plus grande (2048×1024) : l'original n'est pas accessible depuis une appli web.
- Un album = un ou plusieurs dossiers (dynamiques, avec ou sans sous-dossiers) + une sélection libre de photos − des photos masquées. Titre, description, couverture, tri.
- Accueil en mosaïque, grille triable (date/nom), visionneuse plein écran (← → Échap, espace = diaporama, + − 0 = zoom, molette, double-clic, glisser et pincer sur mobile), mode édition, explorateur des dossiers pCloud.

## Déclarer l'appli chez pCloud (une seule fois)

1. Se connecter sur https://my.pcloud.com **avec le compte dédié à l'appli** (le 2e compte), puis ouvrir https://docs.pcloud.com/my_apps/.
2. Créer une nouvelle appli (« New app »), nom libre, ex. « Albums ».
3. Dans les réglages de l'appli, ajouter l'adresse de redirection (Redirect URI) **exactement** :
   `https://plehong.github.io/albums/` (avec la barre finale).
   Pour tester en local, ajouter aussi `http://localhost:8000/`.
4. Copier le **Client ID** (le Client secret ne sert pas et ne doit jamais être mis ici).
5. Le mettre dans `config.js` (`clientId: "..."`), ou le saisir directement dans l'appli (bouton Réglages de l'écran de connexion).

Le dossier partagé doit avoir été **accepté** par le 2e compte (invitation de partage) pour apparaître à la racine de l'explorateur.

## Tester en local

```
python3 -m http.server 8000
```
puis ouvrir http://localhost:8000/.

## Format des données (JSON encodé dans /Albums-app/db)

```json
{ "version": 1, "albums": [ {
  "id": "…", "title": "Vacances", "description": "", "cover": 123456, "sort": "date-asc",
  "folders": [ { "id": 7890, "recursive": true } ],
  "photos":  [ { "fileid": 123456, "name": "IMG_1.jpg", "date": 1704103200000, "folderid": 7890 } ],
  "exclude": [ 111 ] } ] }
```
Les photos et dossiers sont référencés par leur identifiant pCloud : renommer ou déplacer une photo ne casse pas l'album.

Note : pCloud ne fournit pas la date EXIF dans les listings ; le tri « date » utilise la date de modification du fichier.

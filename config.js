// Réglages de l'appli. Le client_id n'est pas un secret : il peut être public.
// Il peut aussi être saisi dans l'appli (écran de connexion ou ⚙︎ Réglages),
// auquel cas il est gardé dans ce navigateur et prime sur la valeur ci-dessous.
window.ALBUMS_CONFIG = {
  // client_id de l'appli déclarée sur https://docs.pcloud.com/my_apps/
  clientId: "GUzCy4NQUwk",
  // Dossier (dans l'espace propre du compte connecté) où est rangé albums.json.
  // L'appli n'écrit JAMAIS ailleurs.
  appFolder: "/Albums-app",
  albumsFile: "albums.json",
};

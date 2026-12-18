/* Intermédiaire pCloud.
 *
 * pCloud refuse aux pages web (en-tête Referer ≠ pcloud.com) toute lecture du CONTENU d'un fichier.
 * Ce Worker fait ces lectures côté serveur, sans Referer, avec le jeton OAuth que le navigateur
 * lui transmet à chaque appel (en-tête Authorization). Rien n'est stocké ici.
 *
 *   GET  /api/albums        → contenu de /Albums-app/albums.json (ou liste vide)
 *   PUT  /api/albums        → remplace /Albums-app/albums.json (seule écriture possible)
 *   GET  /api/photo?id=N    → fichier original N (lecture seule)
 */
const APP_FOLDER = "/Albums-app";
const ALBUMS_FILE = "albums.json";
const MAX_ALBUMS_BYTES = 2 * 1024 * 1024;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);
    try {
      const auth = getAuth(request);
      if (url.pathname === "/api/albums" && request.method === "GET") return await getAlbums(auth);
      if (url.pathname === "/api/albums" && request.method === "PUT") return await putAlbums(auth, request);
      if (url.pathname === "/api/photo" && request.method === "GET") return await getPhoto(auth, url, request);
      return json({ result: 404, error: "Not found" }, 404);
    } catch (e) {
      if (e instanceof PcloudError) return json({ result: e.code, error: e.message, method: e.method }, 502);
      return json({ result: -1, error: String(e.message || e) }, e.status || 500);
    }
  },
};

class PcloudError extends Error {
  constructor(code, message, method) { super(message); this.code = code; this.method = method; }
}

function getAuth(request) {
  const m = /^Bearer\s+([A-Za-z0-9._~+\/-]+=*)$/.exec(request.headers.get("Authorization") || "");
  const host = request.headers.get("X-Pcloud-Host") || "";
  if (!m) throw Object.assign(new Error("Jeton manquant"), { status: 401 });
  if (!/^e?api\.pcloud\.com$/.test(host)) throw Object.assign(new Error("Serveur pCloud invalide"), { status: 400 });
  return { token: m[1], host };
}

async function call(auth, method, params = {}, init = {}) {
  const q = new URLSearchParams({ ...params, access_token: auth.token });
  const res = await fetch(`https://${auth.host}/${method}?${q}`, init);
  const j = await res.json();
  if (j.result !== 0) throw new PcloudError(j.result, j.error, method);
  return j;
}

const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
});

async function getAlbums(auth) {
  let link;
  try { link = await call(auth, "getfilelink", { path: `${APP_FOLDER}/${ALBUMS_FILE}` }); }
  catch (e) {
    if (e instanceof PcloudError && [2002, 2005, 2009].includes(e.code)) return json({ version: 1, albums: [] });
    throw e;
  }
  const res = await fetch(`https://${link.hosts[0]}${link.path}`);
  if (!res.ok) throw new Error("Téléchargement de albums.json impossible (" + res.status + ")");
  const text = await res.text();
  try { JSON.parse(text); } catch { throw new Error("albums.json illisible (JSON invalide)"); }
  return new Response(text, { headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
}

async function putAlbums(auth, request) {
  const text = await request.text();
  if (text.length > MAX_ALBUMS_BYTES) throw Object.assign(new Error("Données trop volumineuses"), { status: 413 });
  let data;
  try { data = JSON.parse(text); } catch { throw Object.assign(new Error("JSON invalide"), { status: 400 }); }
  if (!data || !Array.isArray(data.albums)) throw Object.assign(new Error("Format d'albums invalide"), { status: 400 });
  // Le dossier de l'appli doit appartenir au compte connecté : jamais d'écriture dans un dossier partagé.
  const f = await call(auth, "createfolderifnotexists", { path: APP_FOLDER });
  if (f.metadata.ismine === false) throw Object.assign(new Error("Le dossier de l'appli n'appartient pas à ce compte"), { status: 403 });
  const fd = new FormData();
  fd.append("file", new Blob([JSON.stringify(data, null, 1)], { type: "application/json" }), ALBUMS_FILE);
  await call(auth, "uploadfile", { folderid: f.metadata.folderid, filename: ALBUMS_FILE, nopartial: 1 }, { method: "POST", body: fd });
  return json({ result: 0 });
}

async function getPhoto(auth, url, request) {
  const id = url.searchParams.get("id") || "";
  if (!/^\d+$/.test(id)) throw Object.assign(new Error("id invalide"), { status: 400 });
  const link = await call(auth, "getfilelink", { fileid: id });
  const headers = {};
  const range = request.headers.get("Range");
  if (range) headers.Range = range;
  const res = await fetch(`https://${link.hosts[0]}${link.path}`, { headers });
  const out = new Headers();
  for (const h of ["Content-Type", "Content-Length", "Content-Range", "Accept-Ranges", "Content-Disposition"])
    if (res.headers.get(h)) out.set(h, res.headers.get(h));
  out.set("Cache-Control", "private, max-age=3600");
  return new Response(res.body, { status: res.status, headers: out });
}

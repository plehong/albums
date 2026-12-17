/* Albums photo au-dessus de pCloud — appli 100 % navigateur.
 *
 * Règle de sécurité : l'appli ne fait que des LECTURES, sauf deux méthodes
 * d'écriture (createfolderifnotexists, uploadfile), appelées uniquement par
 * saveAlbums() et uniquement dans le dossier de l'appli, après vérification
 * que ce dossier appartient bien au compte connecté (ismine).
 */
"use strict";

const CFG = Object.assign({ clientId: "", appFolder: "/Albums-app", albumsFile: "albums.json" },
  window.ALBUMS_CONFIG || {});
const LS = {
  token: "albums.token", host: "albums.host", clientId: "albums.clientId", state: "albums.oauthState",
};
const WRITE_METHODS = new Set(["createfolderifnotexists", "uploadfile", "getfilepublink"]);
const IMG_EXT_BROWSER = /\.(jpe?g|png|gif|webp|avif|bmp)$/i;
const ORIGINAL_MAX_BYTES = 20 * 1024 * 1024;
const THUMB_GRID = "400x400";
const THUMB_LARGE = "2048x1024";

const S = {
  token: localStorage.getItem(LS.token),
  host: localStorage.getItem(LS.host) || "api.pcloud.com",
  data: null,            // contenu de albums.json
  appFolderId: null,
  folders: new Map(),    // folderid -> metadata (sans contenu)
  listing: new Map(),    // "folderid|recursive" -> Promise<images[]>
  resolved: new Map(),   // albumId -> Promise<items[]>
};

const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const clientId = () => localStorage.getItem(LS.clientId) || CFG.clientId || "";
const redirectUri = () => location.origin + location.pathname;
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
const fmtDate = (ms) => ms ? new Date(ms).toLocaleDateString("fr-FR", { year: "numeric", month: "short", day: "numeric" }) : "";

/* ------------------------------------------------------------------ */
/* Authentification OAuth 2.0 (flux implicite, response_type=token)    */
/* ------------------------------------------------------------------ */

function login() {
  const id = clientId();
  if (!id) return settingsDialog();
  const state = uid() + uid();
  sessionStorage.setItem(LS.state, state);
  const q = new URLSearchParams({ client_id: id, response_type: "token", redirect_uri: redirectUri(), state, force_reapprove: "1" });
  location.assign("https://my.pcloud.com/oauth2/authorize?" + q);
}

function handleOAuthReturn() {
  const h = location.hash.slice(1);
  if (!/(^|&)(access_token|error)=/.test(h)) return;
  const p = new URLSearchParams(h);
  const expected = sessionStorage.getItem(LS.state);
  sessionStorage.removeItem(LS.state);
  // On efface tout de suite le jeton de l'URL (historique, favoris, partage d'écran…)
  history.replaceState(null, "", location.pathname + location.search + "#/");
  if (p.get("error")) return toast("Connexion refusée : " + p.get("error"), true);
  if (!expected || p.get("state") !== expected) return toast("Connexion rejetée (state invalide). Réessayez.", true);
  const host = p.get("hostname");
  if (!/^e?api\.pcloud\.com$/.test(host || "")) return toast("Serveur pCloud inattendu : " + host, true);
  S.token = p.get("access_token");
  S.host = host;
  localStorage.setItem(LS.token, S.token);
  localStorage.setItem(LS.host, S.host);
}

function logout() {
  localStorage.removeItem(LS.token);
  localStorage.removeItem(LS.host);
  location.replace(redirectUri());
}

/* ------------------------------------------------------------------ */
/* API pCloud                                                          */
/* ------------------------------------------------------------------ */

class ApiError extends Error {
  constructor(code, msg) { super(msg || "Erreur pCloud " + code); this.code = code; }
}

async function api(method, params = {}, { body, raw } = {}) {
  if (WRITE_METHODS.has(method) && !api._writeAllowed) throw new Error("Écriture interdite hors albums.json");
  const q = new URLSearchParams({ ...params, access_token: S.token });
  const res = await fetch(`https://${S.host}/${method}?${q}`, body ? { method: "POST", body } : {});
  if (raw) return res;
  const json = await res.json();
  if (json.result !== 0) {
    if ([2094, 2095].includes(json.result)) { toast("Session expirée, reconnectez-vous.", true); logout(); }
    const err = new ApiError(json.result, json.error); err.method = method; throw err;
  }
  return json;
}
api._writeAllowed = false;

async function folderMeta(folderid) {
  if (S.folders.has(folderid)) return S.folders.get(folderid);
  const r = await api("listfolder", { folderid, nofiles: 1 });
  rememberFolder(r.metadata);
  return r.metadata;
}
function rememberFolder(m) {
  const { contents, ...meta } = m;
  S.folders.set(Number(m.folderid), meta);
}

function toImage(m) {
  return { fileid: m.fileid, name: m.name, date: Date.parse(m.modified || m.created) || 0,
    size: m.size, folderid: m.parentfolderid };
}
const isImage = (m) => !m.isfolder && (m.category === 1 || /\.(jpe?g|png|gif|webp|heic|heif|avif|tiff?|bmp)$/i.test(m.name));

/** Liste les images d'un dossier (optionnellement récursif). Résultat mis en cache. */
function listImages(folderid, recursive) {
  const key = folderid + "|" + (recursive ? 1 : 0);
  if (!S.listing.has(key)) {
    const p = api("listfolder", { folderid, recursive: recursive ? 1 : 0 }).then((r) => {
      const out = [];
      const walk = (m) => {
        for (const c of m.contents || []) {
          if (c.isfolder) { rememberFolder(c); if (recursive) walk(c); }
          else if (isImage(c)) out.push(toImage(c));
        }
      };
      rememberFolder(r.metadata);
      walk(r.metadata);
      return out;
    });
    p.catch(() => S.listing.delete(key));
    S.listing.set(key, p);
  }
  return S.listing.get(key);
}

/* --- Miniatures : regroupées par lots pour limiter les appels --- */
const thumbCache = new Map();   // "fileid|size" -> {url, t} | Promise
const thumbQueue = new Map();   // size -> Map(fileid -> [resolve, reject])
let thumbTimer = null;

function thumbUrl(fileid, size = THUMB_GRID) {
  const key = fileid + "|" + size;
  const c = thumbCache.get(key);
  if (c && (c instanceof Promise || Date.now() - c.t < 3600e3)) return c instanceof Promise ? c : Promise.resolve(c.url);
  const p = new Promise((resolve, reject) => {
    if (!thumbQueue.has(size)) thumbQueue.set(size, new Map());
    const q = thumbQueue.get(size);
    if (!q.has(fileid)) q.set(fileid, []);
    q.get(fileid).push([resolve, reject]);
    clearTimeout(thumbTimer);
    thumbTimer = setTimeout(flushThumbs, 40);
  });
  thumbCache.set(key, p);
  p.then((url) => thumbCache.set(key, { url, t: Date.now() }), () => thumbCache.delete(key));
  return p;
}

async function flushThumbs() {
  const queues = [...thumbQueue.entries()];
  thumbQueue.clear();
  for (const [size, q] of queues) {
    const ids = [...q.keys()];
    for (let i = 0; i < ids.length; i += 100) {
      const batch = ids.slice(i, i + 100);
      try {
        const params = { fileids: batch.join(","), size };
        if (size === THUMB_GRID) params.crop = 1;
        const r = await api("getthumbslinks", params);
        const byId = new Map(r.thumbs.map((t) => [t.fileid, t]));
        for (const id of batch) {
          const t = byId.get(id);
          for (const [res, rej] of q.get(id)) {
            if (t && t.result === 0) res("https://" + t.hosts[0] + t.path);
            else rej(new ApiError(t ? t.result : -1, t && t.error));
          }
        }
      } catch (e) {
        for (const id of batch) for (const [, rej] of q.get(id)) rej(e);
      }
    }
  }
}

/* --- Contenu d'un fichier ---
 * pCloud interdit getfilelink et gettextfile aux applis web (referer limité à pcloud.com).
 * getzip, lui, est accepté : on télécharge un zip d'un seul fichier et on le décompresse ici. */
async function getZipBytes(fileid) {
  const asErr = (u8) => {
    let j; try { j = JSON.parse(new TextDecoder().decode(u8)); } catch { return new Error("réponse inattendue de pCloud"); }
    const e = new ApiError(j.result, j.error); e.method = "getzip"; return e;
  };
  const isZip = (u8) => u8[0] === 0x50 && u8[1] === 0x4b;
  // 1) jeton dans l'en-tête Authorization (le paramètre access_token est ignoré par getzip)
  let firstErr;
  try {
    const res = await fetch(`https://${S.host}/getzip?fileids=${fileid}`, { headers: { Authorization: "Bearer " + S.token } });
    const u8 = new Uint8Array(await res.arrayBuffer());
    if (isZip(u8)) return u8;
    firstErr = asErr(u8);
  } catch (e) { firstErr = e; }
  // 2) jeton en paramètre
  const res = await api("getzip", { fileids: String(fileid) }, { raw: true });
  const u8 = new Uint8Array(await res.arrayBuffer());
  if (isZip(u8)) return u8;
  const e = asErr(u8);
  e.message += " [en-tête : " + (firstErr && firstErr.message) + "]";
  throw e;
}

async function fetchFileBlob(fileid, type = "") {
  return unzipFirst(await getZipBytes(fileid), type);
}

async function unzipFirst(u8, type = "") {
  const buf = u8.buffer;
  const dv = new DataView(buf);
  let eocd = -1;
  for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 65557); i--)
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error("zip illisible");
  const cd = dv.getUint32(eocd + 16, true);
  const method = dv.getUint16(cd + 10, true);
  const csize = dv.getUint32(cd + 20, true);
  const loc = dv.getUint32(cd + 42, true);
  const start = loc + 30 + dv.getUint16(loc + 26, true) + dv.getUint16(loc + 28, true);
  const data = new Blob([u8.subarray(start, start + csize)]);
  if (method === 0) return new Blob([data], { type });
  if (method !== 8) throw new Error("compression zip non gérée (" + method + ")");
  const out = await new Response(data.stream().pipeThrough(new DecompressionStream("deflate-raw"))).blob();
  return new Blob([out], { type });
}

const MIME = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp", avif: "image/avif", bmp: "image/bmp" };
const mimeOf = (name) => MIME[(name.split(".").pop() || "").toLowerCase()] || "application/octet-stream";

/* ------------------------------------------------------------------ */
/* albums.json : seul fichier lu ET écrit                              */
/* ------------------------------------------------------------------ */

const albumsPath = () => CFG.appFolder.replace(/\/$/, "") + "/" + CFG.albumsFile;

/** Lit un fichier du compte de l'appli. Si getzip refuse le jeton OAuth, passe par un lien
 * public (non devinable) sur ce seul fichier, lu ensuite sans authentification. */
async function readOwnFileText(fileid) {
  try { return await (await fetchFileBlob(fileid)).text(); }
  catch (e) { if (!(e instanceof ApiError && e.code === 1000)) throw e; }
  let code = (await api("listpublinks")).publinks?.find((l) => l.metadata && l.metadata.fileid === fileid)?.code;
  if (!code) {
    api._writeAllowed = true;
    try { code = (await api("getfilepublink", { fileid })).code; } finally { api._writeAllowed = false; }
  }
  const res = await fetch(`https://${S.host}/getpubzip?code=${encodeURIComponent(code)}`, { cache: "no-store" });
  const u8 = new Uint8Array(await res.arrayBuffer());
  if (!(u8[0] === 0x50 && u8[1] === 0x4b)) {
    let j = {}; try { j = JSON.parse(new TextDecoder().decode(u8)); } catch {}
    const e = new ApiError(j.result, j.error || "lecture via lien public impossible"); e.method = "getpubzip"; throw e;
  }
  return (await unzipFirst(u8)).text();
}

async function loadAlbums() {
  let data = null;
  try {
    const r = await api("listfolder", { path: CFG.appFolder });
    if (r.metadata.ismine === false) throw new Error("le dossier de l'appli n'appartient pas à ce compte");
    S.appFolderId = r.metadata.folderid;
    const f = (r.metadata.contents || []).find((c) => !c.isfolder && c.name === CFG.albumsFile);
    if (f) {
      const text = await readOwnFileText(f.fileid);
      try { data = JSON.parse(text); } catch { throw new Error("albums.json illisible (JSON invalide)"); }
    }
  } catch (e) {
    if (!(e instanceof ApiError && [2002, 2005].includes(e.code))) throw e; // dossier pas encore créé : normal
  }
  S.data = data && Array.isArray(data.albums) ? data : { version: 1, albums: [] };
}

async function saveAlbums() {
  S.data.updated = new Date().toISOString();
  api._writeAllowed = true;
  try {
    if (S.appFolderId == null) {
      const r = await api("createfolderifnotexists", { path: CFG.appFolder });
      if (r.metadata.ismine === false)
        throw new Error("Le dossier de l'appli n'appartient pas à ce compte : écriture refusée.");
      S.appFolderId = r.metadata.folderid;
    }
    const fd = new FormData();
    fd.append("file", new Blob([JSON.stringify(S.data, null, 1)], { type: "application/json" }), CFG.albumsFile);
    await api("uploadfile", { folderid: S.appFolderId, filename: CFG.albumsFile, nopartial: 1 }, { body: fd });
  } finally {
    api._writeAllowed = false;
  }
}

async function commit(msg) {
  try { await saveAlbums(); if (msg) toast(msg); }
  catch (e) { toast("Échec de l'enregistrement : " + e.message, true); throw e; }
}

const album = (id) => S.data.albums.find((a) => a.id === id);

function newAlbum(title, description = "") {
  const a = { id: uid(), title: title || "Sans titre", description, cover: null, sort: "date-asc",
    folders: [], photos: [], exclude: [], created: new Date().toISOString() };
  S.data.albums.push(a);
  return a;
}

/** Contenu d'un album = dossiers (dynamiques) ∪ sélection libre − exclusions. */
function resolveAlbum(a, force) {
  if (force) { S.resolved.delete(a.id); for (const f of a.folders) S.listing.delete(f.id + "|" + (f.recursive ? 1 : 0)); }
  if (!S.resolved.has(a.id)) {
    const p = (async () => {
      const items = new Map();
      const lists = await Promise.all(a.folders.map((f) => listImages(f.id, f.recursive).catch(() => [])));
      lists.forEach((l, i) => l.forEach((it) => items.set(it.fileid, { ...it, src: "folder", srcFolder: a.folders[i].id })));
      for (const p of a.photos) if (!items.has(p.fileid)) items.set(p.fileid, { ...p, src: "photo" });
      for (const x of a.exclude || []) items.delete(x);
      return [...items.values()];
    })();
    S.resolved.set(a.id, p);
  }
  return S.resolved.get(a.id);
}
const invalidate = (a) => S.resolved.delete(a.id);

function sortItems(items, how) {
  const [key, dir] = (how || "date-asc").split("-");
  const k = dir === "desc" ? -1 : 1;
  const coll = new Intl.Collator("fr", { numeric: true, sensitivity: "base" });
  return [...items].sort((x, y) => k * (key === "name" ? coll.compare(x.name, y.name) : (x.date - y.date) || coll.compare(x.name, y.name)));
}

/* ------------------------------------------------------------------ */
/* Interface : utilitaires                                             */
/* ------------------------------------------------------------------ */

const view = $("#view");
let toastTimer;
function toast(msg, error) {
  const t = $("#toast");
  t.textContent = msg;
  t.className = "toast" + (error ? " error" : "");
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), error ? 7000 : 3000);
}

/** Ouvre un dialogue. `html` = contenu du formulaire. Renvoie la valeur du bouton cliqué + le form. */
function dialog(html, onOpen) {
  const dlg = $("#dlg"), form = $("#dlg-form");
  form.innerHTML = html;
  return new Promise((resolve) => {
    const done = () => { dlg.removeEventListener("close", done); resolve({ value: dlg.returnValue, form }); };
    dlg.returnValue = "";
    dlg.addEventListener("close", done);
    dlg.showModal();
    onOpen && onOpen(form, dlg);
  });
}

async function albumFormDialog(a) {
  const { value, form } = await dialog(`
    <h2>${a ? "Modifier l'album" : "Nouvel album"}</h2>
    <label class="field"><span>Titre</span><input type="text" name="title" required value="${esc(a?.title)}"></label>
    <label class="field"><span>Description</span><textarea name="desc">${esc(a?.description)}</textarea></label>
    <div class="actions"><button class="btn" value="">Annuler</button><button class="btn primary" value="ok">Enregistrer</button></div>`,
    (f) => f.title.focus());
  if (value !== "ok") return null;
  return { title: form.title.value.trim() || "Sans titre", description: form.desc.value.trim() };
}

/** Choisir un album cible (ou en créer un). Renvoie l'album ou null. */
async function pickAlbum(preferId) {
  const list = S.data.albums.map((a) => `<button class="btn" value="${esc(a.id)}">${a.id === preferId ? "★ " : ""}${esc(a.title)}</button>`).join("");
  const { value } = await dialog(`<h2>Ajouter à quel album ?</h2>
    <div class="pick">${list}<button class="btn primary" value="__new">+ Nouvel album…</button></div>
    <div class="actions"><button class="btn" value="">Annuler</button></div>`);
  if (!value) return null;
  if (value === "__new") {
    const v = await albumFormDialog(null);
    return v ? newAlbum(v.title, v.description) : null;
  }
  return album(value);
}

/** Lazy-loading des miniatures dans une grille. */
const io = new IntersectionObserver((entries) => {
  for (const e of entries) {
    if (!e.isIntersecting) continue;
    io.unobserve(e.target);
    const img = e.target.querySelector("img");
    const size = e.target.dataset.size || THUMB_GRID;
    thumbUrl(Number(e.target.dataset.fileid), size).then((u) => {
      img.onload = () => img.classList.add("loaded");
      img.onerror = () => e.target.classList.add("broken");
      img.src = u;
    }, () => e.target.classList.add("broken"));
  }
}, { rootMargin: "600px" });

function tileHtml(it, i, extra = "") {
  return `<button type="button" class="tile" data-i="${i}" data-fileid="${it.fileid}" title="${esc(it.name)}">
    <img alt="${esc(it.name)}"><span class="check"></span>${extra}</button>`;
}
function observeTiles(root) { root.querySelectorAll(".tile").forEach((t) => io.observe(t)); }

function setNav(active) {
  $("#topnav").hidden = !S.token;
  document.querySelectorAll("#topnav a").forEach((a) => a.classList.toggle("active", a.getAttribute("href").startsWith(active)));
}

/* ------------------------------------------------------------------ */
/* Écrans                                                              */
/* ------------------------------------------------------------------ */

function renderLogin() {
  setNav("");
  const hasId = !!clientId();
  view.innerHTML = `<div class="center-box">
    <h1>Albums photo pCloud</h1>
    <p>Connectez-vous avec le compte pCloud dédié à l'appli. Les photos partagées en lecture seule ne sont jamais modifiées&nbsp;; seuls les albums sont enregistrés, dans <code>${esc(albumsPath())}</code> de ce compte.</p>
    ${hasId ? "" : `<p>⚠︎ Aucun <b>client_id</b> configuré. Renseignez-le d'abord dans les réglages.</p>`}
    <div class="row"><button class="btn primary" id="go" ${hasId ? "" : "disabled"}>Se connecter à pCloud</button>
    <button class="btn" id="cfg">Réglages</button></div>
    <p style="font-size:13px">Adresse de redirection à déclarer chez pCloud&nbsp;: <code>${esc(redirectUri())}</code></p>
  </div>`;
  $("#go").onclick = login;
  $("#cfg").onclick = settingsDialog;
}

async function settingsDialog() {
  let info = "";
  if (S.token) {
    try { const u = await api("userinfo"); info = `<p>Connecté&nbsp;: <b>${esc(u.email)}</b></p>`; } catch {}
  }
  const { value, form } = await dialog(`<h2>Réglages</h2>${info}
    <label class="field"><span>client_id de l'appli pCloud</span><input type="text" name="cid" value="${esc(clientId())}" placeholder="ex. AbCdEf123"></label>
    <p style="font-size:13px;color:var(--muted)">Adresse de redirection&nbsp;: <code>${esc(redirectUri())}</code><br>Fichier des albums&nbsp;: <code>${esc(albumsPath())}</code></p>
    <div class="actions">${S.token ? `<button class="btn danger" value="logout">Se déconnecter</button>` : ""}
    <span class="spacer"></span><button class="btn" value="">Fermer</button><button class="btn primary" value="ok">Enregistrer</button></div>`);
  if (value === "logout") return logout();
  if (value === "ok") {
    const v = form.cid.value.trim();
    if (v) localStorage.setItem(LS.clientId, v); else localStorage.removeItem(LS.clientId);
    if (!S.token) renderLogin();
  }
}

/* --- Accueil : mosaïque d'albums --- */
async function renderHome() {
  setNav("#/");
  const albums = S.data.albums;
  view.innerHTML = `<div class="row"><h1>Albums</h1><span class="spacer"></span>
      <a class="btn" href="#/browse/0">Explorer les dossiers</a><button class="btn primary" id="new">+ Nouvel album</button></div>
    ${albums.length ? "" : `<p class="empty">Aucun album pour l'instant. Créez-en un, ou ouvrez l'explorateur et faites «&nbsp;Album depuis ce dossier&nbsp;».</p>`}
    <div class="albums">${albums.map((a) => `
      <a class="card" href="#/album/${esc(a.id)}" data-id="${esc(a.id)}">
        <div class="cover">📷</div>
        <div class="meta"><div class="title">${esc(a.title)}</div><div class="desc">${esc(a.description) || "&nbsp;"}</div></div>
      </a>`).join("")}</div>`;
  $("#new").onclick = async () => {
    const v = await albumFormDialog(null);
    if (!v) return;
    const a = newAlbum(v.title, v.description);
    await commit("Album créé");
    location.hash = "#/album/" + a.id;
  };
  for (const card of view.querySelectorAll(".card[data-id]")) {
    const a = album(card.dataset.id);
    const cov = card.querySelector(".cover");
    (async () => {
      let fid = a.cover;
      if (!fid) { const items = sortItems(await resolveAlbum(a), a.sort); fid = items[0]?.fileid; }
      if (!fid) return;
      const u = await thumbUrl(fid, THUMB_GRID);
      cov.textContent = "";
      cov.style.backgroundImage = `url("${u.replace(/"/g, "%22")}")`;
    })().catch(() => {});
  }
}

/* --- Page d'un album --- */
async function renderAlbum(id) {
  setNav("#/album");
  const a = album(id);
  if (!a) { view.innerHTML = `<p class="empty">Album introuvable. <a href="#/">Retour</a></p>`; return; }
  let editing = false;
  const sel = new Set();
  let items = [];

  const draw = async (force) => {
    view.innerHTML = `<div class="loading">Chargement…</div>`;
    try { items = sortItems(await resolveAlbum(a, force), a.sort); }
    catch (e) { view.innerHTML = `<p class="empty">Erreur&nbsp;: ${esc(e.message)}</p>`; return; }
    if (location.hash !== "#/album/" + id) return;
    const folderNames = await Promise.all(a.folders.map((f) => folderMeta(f.id).then((m) => m.name, () => "(dossier introuvable)")));
    view.innerHTML = `
      <h1>${esc(a.title)}</h1>
      ${a.description ? `<p class="sub">${esc(a.description)}</p>` : ""}
      <div class="row">
        <span style="color:var(--muted)">${items.length} photo${items.length > 1 ? "s" : ""}</span>
        <span class="spacer"></span>
        <select class="btn" id="sort" title="Tri">
          <option value="date-asc">Date ↑</option><option value="date-desc">Date ↓</option>
          <option value="name-asc">Nom A→Z</option><option value="name-desc">Nom Z→A</option></select>
        <button class="btn" id="play" ${items.length ? "" : "disabled"}>▶ Diaporama</button>
        <button class="btn" id="refresh" title="Relire les dossiers">⟳</button>
        <button class="btn ${editing ? "primary" : ""}" id="edit">${editing ? "Terminer" : "Modifier"}</button>
      </div>
      ${editing ? `
      <div class="sources">
        <div class="row" style="margin:0 0 6px">
          <button class="btn" id="meta">Titre / description</button>
          <a class="btn" href="#/browse/0?add=${esc(a.id)}">+ Ajouter des photos ou un dossier</a>
          <button class="btn" id="cover" disabled>Choisir comme couverture</button>
          <button class="btn" id="remove" disabled>Retirer de l'album</button>
          <span class="spacer"></span>
          <button class="btn danger" id="del">Supprimer l'album</button>
        </div>
        <div style="color:var(--muted);font-size:13px">Cochez des photos pour les retirer ou en faire la couverture. Retirer une photo ne la supprime jamais de pCloud.</div>
        ${a.folders.length ? `<div style="margin-top:8px">Dossiers inclus (mis à jour automatiquement)&nbsp;:</div><ul>${a.folders.map((f, i) => `
          <li>📁 ${esc(folderNames[i])} ${f.recursive ? "<small>(+ sous-dossiers)</small>" : ""}
          <button class="link" data-rmfolder="${i}" title="Retirer ce dossier de l'album">✕</button></li>`).join("")}</ul>` : ""}
        ${a.exclude?.length ? `<div style="font-size:13px">${a.exclude.length} photo(s) masquée(s) — <button class="link" id="unhide" style="font-size:13px">tout réafficher</button></div>` : ""}
      </div>` : ""}
      <div class="grid ${editing ? "selecting" : ""}" id="grid">${items.map((it, i) =>
        tileHtml(it, i, it.fileid === a.cover ? `<span class="badge">couverture</span>` : "")).join("")}</div>
      ${items.length ? "" : `<p class="empty">Album vide. ${editing ? "" : "Cliquez sur «&nbsp;Modifier&nbsp;» pour ajouter des photos."}</p>`}`;
    const grid = $("#grid");
    observeTiles(grid);
    $("#sort").value = a.sort || "date-asc";
    $("#sort").onchange = async (e) => { a.sort = e.target.value; draw(); commit().catch(() => {}); };
    $("#play").onclick = () => openViewer(items, 0, true);
    $("#refresh").onclick = () => draw(true);
    $("#edit").onclick = () => { editing = !editing; sel.clear(); draw(); };
    grid.onclick = (e) => {
      const t = e.target.closest(".tile"); if (!t) return;
      const i = Number(t.dataset.i);
      if (!editing) return openViewer(items, i);
      const fid = items[i].fileid;
      sel.has(fid) ? sel.delete(fid) : sel.add(fid);
      t.classList.toggle("selected", sel.has(fid));
      $("#cover").disabled = sel.size !== 1;
      $("#remove").disabled = sel.size === 0;
    };
    if (!editing) return;
    $("#meta").onclick = async () => {
      const v = await albumFormDialog(a); if (!v) return;
      Object.assign(a, v); await commit("Album mis à jour"); draw();
    };
    $("#cover").onclick = async () => { a.cover = [...sel][0]; sel.clear(); await commit("Couverture définie"); draw(); };
    $("#remove").onclick = async () => {
      for (const fid of sel) {
        const it = items.find((x) => x.fileid === fid);
        a.photos = a.photos.filter((p) => p.fileid !== fid);
        if (it && it.src === "folder") a.exclude = [...new Set([...(a.exclude || []), fid])];
        if (a.cover === fid) a.cover = null;
      }
      sel.clear(); invalidate(a); await commit("Photos retirées de l'album"); draw();
    };
    $("#del").onclick = async () => {
      const { value } = await dialog(`<h2>Supprimer «&nbsp;${esc(a.title)}&nbsp;» ?</h2>
        <p>Seule la définition de l'album est supprimée. Les photos restent dans pCloud.</p>
        <div class="actions"><button class="btn" value="">Annuler</button><button class="btn danger" value="ok">Supprimer</button></div>`);
      if (value !== "ok") return;
      S.data.albums = S.data.albums.filter((x) => x !== a);
      await commit("Album supprimé"); location.hash = "#/";
    };
    view.querySelectorAll("[data-rmfolder]").forEach((b) => b.onclick = async () => {
      a.folders.splice(Number(b.dataset.rmfolder), 1); invalidate(a); await commit("Dossier retiré"); draw();
    });
    const unhide = $("#unhide");
    if (unhide) unhide.onclick = async () => { a.exclude = []; invalidate(a); await commit(); draw(); };
  };
  draw();
}

/* --- Explorateur des dossiers pCloud --- */
async function renderBrowse(folderid, addTo) {
  setNav("#/browse");
  view.innerHTML = `<div class="loading">Chargement…</div>`;
  let r;
  try { r = await api("listfolder", { folderid }); }
  catch (e) { view.innerHTML = `<p class="empty">Erreur&nbsp;: ${esc(e.message)} <a href="#/browse/0">Racine</a></p>`; return; }
  const meta = r.metadata;
  rememberFolder(meta);
  const subs = (meta.contents || []).filter((c) => c.isfolder);
  subs.forEach(rememberFolder);
  const coll = new Intl.Collator("fr", { numeric: true });
  subs.sort((x, y) => coll.compare(x.name, y.name));
  const items = sortItems((meta.contents || []).filter(isImage).map(toImage), "name-asc");
  S.listing.set(folderid + "|0", Promise.resolve(items));

  // fil d'Ariane
  const crumbs = [];
  for (let m = meta, n = 0; m && n < 30; n++) {
    crumbs.unshift(m);
    if (!m.folderid || m.parentfolderid == null) break;
    m = S.folders.get(Number(m.parentfolderid)) || await folderMeta(m.parentfolderid).catch(() => null);
  }
  const q = addTo ? "?add=" + encodeURIComponent(addTo) : "";
  const target = addTo && album(addTo);
  const ro = meta.ismine === false;
  let selecting = false;
  const sel = new Set();

  view.innerHTML = `
    ${target ? `<div class="sources">Ajout à l'album <b>${esc(target.title)}</b> — <a href="#/album/${esc(target.id)}">revenir à l'album</a></div>` : ""}
    <div class="crumbs">${crumbs.map((c) => `<a href="#/browse/${c.folderid}${q}">${c.folderid === 0 ? "pCloud" : esc(c.name)}</a>`).join(" / ")}</div>
    <div class="row"><h1>${meta.folderid === 0 ? "Mon pCloud" : esc(meta.name)}</h1>${ro ? `<span class="folder"><span class="ro">lecture seule</span></span>` : ""}
      <span class="spacer"></span>
      ${meta.folderid !== 0 ? `<button class="btn" id="addfolder">${target ? "Ajouter ce dossier à l'album" : "Album depuis ce dossier"}</button>` : ""}
      ${items.length ? `<button class="btn" id="select">Sélectionner des photos</button>
      <button class="btn primary" id="addsel" hidden disabled>Ajouter à l'album</button>` : ""}
    </div>
    ${subs.length ? `<div class="folders">${subs.map((c) => `<a class="folder" href="#/browse/${c.folderid}${q}">📁 <span class="name">${esc(c.name)}</span>${c.ismine === false ? `<span class="ro">partagé · lecture</span>` : ""}</a>`).join("")}</div>` : ""}
    <div class="grid" id="grid">${items.map((it, i) => tileHtml(it, i)).join("")}</div>
    ${!subs.length && !items.length ? `<p class="empty">Dossier vide.</p>` : ""}
    ${folderid === 0 && !subs.some((c) => c.ismine === false) ? `<p class="empty">Le dossier partagé n'apparaît pas&nbsp;? Acceptez l'invitation de partage dans pCloud avec ce compte.</p>` : ""}`;
  const grid = $("#grid");
  observeTiles(grid);

  const addFolder = $("#addfolder");
  if (addFolder) addFolder.onclick = async () => {
    const hasSubs = subs.length > 0;
    const { value, form } = await dialog(`<h2>${target ? "Ajouter le dossier" : "Album depuis le dossier"} «&nbsp;${esc(meta.name)}&nbsp;»</h2>
      <p style="color:var(--muted)">L'album suivra le dossier&nbsp;: les photos ajoutées plus tard dans pCloud y apparaîtront automatiquement.</p>
      ${hasSubs ? `<label><input type="checkbox" name="rec" checked> Inclure les sous-dossiers</label>` : ""}
      <div class="actions"><button class="btn" value="">Annuler</button><button class="btn primary" value="ok">${target ? "Ajouter" : "Créer l'album"}</button></div>`);
    if (value !== "ok") return;
    const rec = hasSubs && form.rec.checked;
    let a = target;
    if (!a) {
      const v = await albumFormDialog({ title: meta.name, description: "" });
      if (!v) return;
      a = newAlbum(v.title, v.description);
    }
    if (!a.folders.some((f) => f.id === meta.folderid)) a.folders.push({ id: meta.folderid, recursive: rec });
    else a.folders.find((f) => f.id === meta.folderid).recursive = rec;
    invalidate(a);
    await commit("Dossier ajouté à l'album");
    location.hash = "#/album/" + a.id;
  };
  const selectBtn = $("#select"), addSel = $("#addsel");
  if (selectBtn) selectBtn.onclick = () => {
    selecting = !selecting; sel.clear();
    grid.classList.toggle("selecting", selecting);
    grid.querySelectorAll(".selected").forEach((t) => t.classList.remove("selected"));
    selectBtn.textContent = selecting ? "Annuler la sélection" : "Sélectionner des photos";
    addSel.hidden = !selecting; addSel.disabled = true; addSel.textContent = "Ajouter à l'album";
  };
  if (addSel) addSel.onclick = async () => {
    const a = target || await pickAlbum();
    if (!a) return;
    const have = new Set(a.photos.map((p) => p.fileid));
    for (const it of items) if (sel.has(it.fileid) && !have.has(it.fileid))
      a.photos.push({ fileid: it.fileid, name: it.name, date: it.date, folderid: it.folderid });
    a.exclude = (a.exclude || []).filter((x) => !sel.has(x));
    invalidate(a);
    await commit(`${sel.size} photo(s) ajoutée(s) à « ${a.title} »`);
    selectBtn.click();
  };
  grid.onclick = (e) => {
    const t = e.target.closest(".tile"); if (!t) return;
    const i = Number(t.dataset.i);
    if (!selecting) return openViewer(items, i);
    const fid = items[i].fileid;
    sel.has(fid) ? sel.delete(fid) : sel.add(fid);
    t.classList.toggle("selected", sel.has(fid));
    addSel.disabled = !sel.size;
    addSel.textContent = sel.size ? `Ajouter ${sel.size} photo${sel.size > 1 ? "s" : ""} à l'album` : "Ajouter à l'album";
  };
}

/* ------------------------------------------------------------------ */
/* Visionneuse plein écran                                             */
/* ------------------------------------------------------------------ */

const V = { items: [], i: 0, scale: 1, x: 0, y: 0, timer: null, token: 0, pointers: new Map(), gesture: null };
const vEl = $("#viewer"), vImg = $("#viewer-img"), vStage = $("#viewer-stage");

function openViewer(items, i, play) {
  if (!items.length) return;
  V.items = items; V.i = i;
  vEl.hidden = false;
  document.body.style.overflow = "hidden";
  vEl.requestFullscreen?.().catch(() => {});
  showPhoto();
  if (play) toggleSlideshow(true);
}
function closeViewer() {
  toggleSlideshow(false);
  vEl.hidden = true;
  vImg.removeAttribute("src");
  document.body.style.overflow = "";
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
}

function applyTransform() {
  vImg.style.transform = V.scale === 1 ? "" : `translate(${V.x}px, ${V.y}px) scale(${V.scale})`;
  vImg.classList.toggle("zoomed", V.scale > 1);
}
function resetZoom() { V.scale = 1; V.x = 0; V.y = 0; applyTransform(); }

/** Zoom en gardant fixe le point (cx, cy) de l'écran. */
function zoomAt(newScale, cx, cy) {
  newScale = Math.min(8, Math.max(1, newScale));
  if (newScale === 1) return resetZoom();
  const r = vImg.getBoundingClientRect();
  // coordonnées du point dans l'image non transformée
  const baseLeft = r.left - V.x, baseTop = r.top - V.y;
  const px = (cx - r.left) / V.scale, py = (cy - r.top) / V.scale;
  V.scale = newScale;
  V.x = cx - baseLeft - px * newScale;
  V.y = cy - baseTop - py * newScale;
  applyTransform();
}
function zoomCenter(f) { zoomAt(V.scale * f, innerWidth / 2, innerHeight / 2); }

async function showPhoto() {
  const it = V.items[V.i];
  const my = ++V.token;
  resetZoom();
  $("#viewer-caption").textContent = `${V.i + 1} / ${V.items.length} · ${it.name}${it.date ? " · " + fmtDate(it.date) : ""}`;
  $("#viewer-spinner").hidden = false;
  vImg.style.opacity = ".4";
  try {
    const u = await thumbUrl(it.fileid, THUMB_LARGE);
    if (my !== V.token) return;
    await loadImg(vImg, u);
  } catch { /* pas de miniature : on tentera l'original */ }
  if (my !== V.token) return;
  vImg.style.opacity = "1";
  // L'original n'est chargé qu'ici, en plein écran, s'il est affichable et pas trop lourd.
  if (IMG_EXT_BROWSER.test(it.name) && !(it.size > ORIGINAL_MAX_BYTES)) {
    try {
      const url = URL.createObjectURL(await fetchFileBlob(it.fileid, mimeOf(it.name)));
      if (my !== V.token) { URL.revokeObjectURL(url); return; }
      await loadImg(new Image(), url);
      if (my !== V.token) { URL.revokeObjectURL(url); return; }
      if (V.blobUrl) URL.revokeObjectURL(V.blobUrl);
      V.blobUrl = url; vImg.src = url;
    } catch {}
  }
  if (my === V.token) $("#viewer-spinner").hidden = true;
  // pré-chargement des voisines
  for (const d of [1, -1]) {
    const n = V.items[(V.i + d + V.items.length) % V.items.length];
    if (n) thumbUrl(n.fileid, THUMB_LARGE).then((u) => { new Image().src = u; }).catch(() => {});
  }
}
function loadImg(img, src) {
  return new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = src; });
}
function go(d) {
  if (!V.items.length) return;
  V.i = (V.i + d + V.items.length) % V.items.length;
  showPhoto();
}
function toggleSlideshow(on = !V.timer) {
  clearInterval(V.timer); V.timer = null;
  if (on) V.timer = setInterval(() => go(1), 4000);
  $("#v-play").textContent = V.timer ? "❚❚" : "▶";
}

$("#v-prev").onclick = () => go(-1);
$("#v-next").onclick = () => go(1);
$("#v-close").onclick = closeViewer;
$("#v-orig").onclick = async (e) => {
  e.preventDefault();
  const it = V.items[V.i]; if (!it) return;
  toast("Téléchargement de l'original…");
  try {
    const url = URL.createObjectURL(await fetchFileBlob(it.fileid, mimeOf(it.name)));
    const a = document.createElement("a"); a.href = url; a.download = it.name; document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  } catch (err) { toast("Échec du téléchargement : " + err.message, true); }
};
$("#v-play").onclick = () => toggleSlideshow();
$("#v-zoomin").onclick = () => zoomCenter(1.6);
$("#v-zoomout").onclick = () => zoomCenter(1 / 1.6);
// Échap quitte d'abord le plein écran du navigateur : on ferme alors aussi la visionneuse.
document.addEventListener("fullscreenchange", () => { if (!document.fullscreenElement && !vEl.hidden) closeViewer(); });

document.addEventListener("keydown", (e) => {
  if (vEl.hidden || $("#dlg").open) return;
  const k = e.key;
  if (k === "ArrowRight") go(1);
  else if (k === "ArrowLeft") go(-1);
  else if (k === "Escape") closeViewer();
  else if (k === " ") { e.preventDefault(); toggleSlideshow(); }
  else if (k === "+" || k === "=") zoomCenter(1.6);
  else if (k === "-") zoomCenter(1 / 1.6);
  else if (k === "0") resetZoom();
  else return;
  e.preventDefault();
});

vStage.addEventListener("wheel", (e) => {
  e.preventDefault();
  zoomAt(V.scale * (e.deltaY < 0 ? 1.15 : 1 / 1.15), e.clientX, e.clientY);
}, { passive: false });

vStage.addEventListener("dblclick", (e) => {
  V.scale > 1 ? resetZoom() : zoomAt(2.5, e.clientX, e.clientY);
});

// Gestes : glisser (changer de photo), déplacer (si zoomé), pincer (zoom)
vStage.addEventListener("pointerdown", (e) => {
  vStage.setPointerCapture(e.pointerId);
  V.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (V.pointers.size === 1) V.gesture = { type: "drag", sx: e.clientX, sy: e.clientY, ox: V.x, oy: V.y, t: Date.now() };
  else if (V.pointers.size === 2) {
    const [a, b] = [...V.pointers.values()];
    V.gesture = { type: "pinch", d: Math.hypot(a.x - b.x, a.y - b.y), s: V.scale };
  }
});
vStage.addEventListener("pointermove", (e) => {
  if (!V.pointers.has(e.pointerId)) return;
  V.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  const g = V.gesture; if (!g) return;
  if (g.type === "pinch" && V.pointers.size === 2) {
    const [a, b] = [...V.pointers.values()];
    zoomAt(g.s * Math.hypot(a.x - b.x, a.y - b.y) / g.d, (a.x + b.x) / 2, (a.y + b.y) / 2);
  } else if (g.type === "drag" && V.scale > 1) {
    V.x = g.ox + e.clientX - g.sx; V.y = g.oy + e.clientY - g.sy; applyTransform();
  }
});
const endPointer = (e) => {
  const g = V.gesture;
  V.pointers.delete(e.pointerId);
  if (g && g.type === "drag" && V.scale === 1 && V.pointers.size === 0) {
    const dx = e.clientX - g.sx, dy = e.clientY - g.sy;
    if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) && Date.now() - g.t < 800) go(dx < 0 ? 1 : -1);
    else if (dy > 90 && Math.abs(dy) > Math.abs(dx)) closeViewer();
  }
  if (V.pointers.size === 0) V.gesture = null;
};
vStage.addEventListener("pointerup", endPointer);
vStage.addEventListener("pointercancel", endPointer);

/* ------------------------------------------------------------------ */
/* Routage                                                             */
/* ------------------------------------------------------------------ */

async function route() {
  if (!vEl.hidden) closeViewer();
  if ($("#dlg").open) $("#dlg").close();
  if (!S.token) return renderLogin();
  if (!S.data) {
    view.innerHTML = `<div class="loading">Chargement des albums…</div>`;
    try { await loadAlbums(); }
    catch (e) {
      let who = "?";
      try { who = (await api("userinfo")).email; } catch (e2) { who = "jeton refusé (" + e2.code + ")"; }
      view.innerHTML = `<p class="empty">Impossible de lire ${esc(albumsPath())}&nbsp;: ${esc(e.message)}${e.code ? " (code " + e.code + ")" : ""}
        <br><small>méthode ${esc(e.method || "?")} · serveur ${esc(S.host)} · compte ${esc(who)}</small>
        <br><br><button class="btn" id="relog">Se reconnecter</button></p>`;
      $("#relog").onclick = logout;
      return;
    }
  }
  const [path, query] = location.hash.slice(1).split("?");
  const parts = path.split("/").filter(Boolean);
  const params = new URLSearchParams(query || "");
  window.scrollTo(0, 0);
  if (parts[0] === "album" && parts[1]) return renderAlbum(parts[1]);
  if (parts[0] === "browse") return renderBrowse(Number(parts[1]) || 0, params.get("add"));
  return renderHome();
}

$("#btn-settings").onclick = settingsDialog;
handleOAuthReturn();
window.addEventListener("hashchange", route);
route();

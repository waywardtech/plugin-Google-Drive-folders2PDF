const { PDFDocument, StandardFonts, rgb } = window.PDFLib || {};

const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive';
const MULTIPART_LIMIT = 4 * 1024 * 1024;
const CONFIG = {
  clientId: '',   // optional: paste your OAuth Web Client ID here, or enter it in the page
  scopes: `${DRIVE_SCOPE} openid email profile`,
  pagesMin: 200, pagesMax: 999, pagesDefault: 200
};

const DRIVE = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const FOLDER = 'application/vnd.google-apps.folder';
const EXPORTABLE = new Set([
  'application/vnd.google-apps.document',
  'application/vnd.google-apps.spreadsheet',
  'application/vnd.google-apps.presentation',
  'application/vnd.google-apps.drawing'
]);
const TYPE_LABEL = { pdf: 'PDF', export: 'Google Workspace file (exported to PDF)', jpg: 'JPEG image', png: 'PNG image' };
const PAGE_W = 595.28, PAGE_H = 841.89;

const $ = (id) => document.getElementById(id);
const isFolder = (item) => item.mimeType === FOLDER;
const escQ = (s) => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");

const S = {
  clientId: '',
  tokenClient: null,
  authReq: 0, authSession: 0, gisError: false,
  token: null, tokenExpiry: 0,
  signedIn: false, user: null,
  pending: null, refreshing: null,
  selected: new Map(),
  pathCache: new Map(),
  pathInflight: new Map(),
  running: false,
  browse: { stack: [{ id: 'root', name: 'My Drive' }], items: [], query: '', req: 0, loading: false },
  dest: { stack: [{ id: 'root', name: 'My Drive' }], items: [], query: '', req: 0, loading: false, chosen: null, id: null, path: null }
};

let srcSearchTimer = null, destSearchTimer = null;
function cancelSrcSearch() { clearTimeout(srcSearchTimer); srcSearchTimer = null; }
function cancelDestSearch() { clearTimeout(destSearchTimer); destSearchTimer = null; }

/* ---------- small DOM helper ---------- */
function el(tag, attrs = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') n.className = v;
    else if (k.startsWith('on') && typeof v === 'function') n.addEventListener(k.slice(2), v);
    else if (k === 'checked' || k === 'disabled' || k === 'hidden') n[k] = true;
    else if (v === true) n.setAttribute(k, '');
    else n.setAttribute(k, String(v));
  }
  for (const c of kids.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    n.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return n;
}

function log(msg, type = 'info') {
  const box = $('log');
  box.prepend(el('div', { class: 'line ' + type }, el('time', {}, new Date().toLocaleTimeString()), ' ' + msg));
  while (box.childElementCount > 300) box.lastElementChild.remove();
}

function setProgress(done, total, label) {
  $('progFill').style.width = (total ? Math.round((done / total) * 100) : 0) + '%';
  $('progText').textContent = label || '';
}

/* ---------- config ---------- */
function readClientId() {
  if (CONFIG.clientId) return CONFIG.clientId.trim();
  try { return (localStorage.getItem('gdpdf.clientId') || '').trim(); } catch { return ''; }
}
function storeClientId(v) {
  try { localStorage.setItem('gdpdf.clientId', v); } catch {}
}
function clampPages() {
  const n = parseInt($('pagesPerVol').value, 10);
  const v = Number.isFinite(n) ? n : CONFIG.pagesDefault;
  return Math.min(CONFIG.pagesMax, Math.max(CONFIG.pagesMin, v));
}

/* ---------- Google sign-in (GIS on web, chrome.identity.launchWebAuthFlow in Chrome extensions) ---------- */
function isExtensionAuth() {
  return typeof chrome !== 'undefined' && !!(chrome.identity && typeof chrome.identity.launchWebAuthFlow === 'function');
}

function randomState() {
  if (window.crypto && typeof window.crypto.getRandomValues === 'function') {
    const buf = new Uint8Array(16);
    window.crypto.getRandomValues(buf);
    return Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('');
  }
  return Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
}

function parseAuthRedirect(redirectUrl, expectedState) {
  const u = new URL(redirectUrl);
  const hash = new URLSearchParams(u.hash.startsWith('#') ? u.hash.slice(1) : u.hash);
  const query = u.searchParams;
  const error = hash.get('error') || query.get('error');
  if (error) {
    return { error, error_description: hash.get('error_description') || query.get('error_description') || '' };
  }
  const state = hash.get('state') || query.get('state');
  if (expectedState && state !== expectedState) {
    return { error: 'state_mismatch', error_description: 'OAuth state mismatch' };
  }
  return {
    access_token: hash.get('access_token') || '',
    expires_in: hash.get('expires_in') || '',
    scope: hash.get('scope') ?? undefined
  };
}

function createExtensionTokenClient(clientId, req) {
  return {
    requestAccessToken(opts = {}) {
      (async () => {
        try {
          const interactive = opts.interactive !== false;
          const state = randomState();
          const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
          authUrl.searchParams.set('client_id', clientId);
          authUrl.searchParams.set('redirect_uri', chrome.identity.getRedirectURL());
          authUrl.searchParams.set('response_type', 'token');
          authUrl.searchParams.set('scope', CONFIG.scopes);
          authUrl.searchParams.set('include_granted_scopes', 'true');
          authUrl.searchParams.set('state', state);
          const prompt = interactive ? (opts.prompt || '') : 'none';
          if (prompt) authUrl.searchParams.set('prompt', prompt);
          const responseUrl = await chrome.identity.launchWebAuthFlow({
            url: authUrl.toString(),
            interactive
          });
          if (req !== S.authReq) return;
          if (!responseUrl) throw new Error('cancelled');
          await onToken(parseAuthRedirect(responseUrl, state));
        } catch (err) {
          if (req !== S.authReq) return;
          const msg = (err && (err.message || err.type)) || 'cancelled';
          finishPending(new Error(msg));
          log(`Google sign-in did not complete (${msg}).`, 'error');
          renderAuth();
        }
      })();
    }
  };
}

function loadGisScript(force = false) {
  if (window.google && google.accounts && google.accounts.oauth2) return;
  if (!force && document.querySelector('script[data-gis-client]')) return;
  const s = document.createElement('script');
  s.src = 'https://accounts.google.com/gsi/client';
  s.async = true;
  s.dataset.gisClient = '1';
  document.head.append(s);
}

function revokeToken(token) {
  if (!token) return;
  if (window.google && google.accounts && google.accounts.oauth2) {
    google.accounts.oauth2.revoke(token, () => {});
    return;
  }
  if (isExtensionAuth()) {
    (async () => {
      try {
        await fetch('https://oauth2.googleapis.com/revoke', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: 'token=' + encodeURIComponent(token)
        });
      } catch {}
    })();
  }
}

function waitForGis(ms = 10000) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    (function poll() {
      if (window.google && google.accounts && google.accounts.oauth2) return resolve();
      if (Date.now() - t0 > ms) return reject(new Error('Google sign-in script did not load'));
      setTimeout(poll, 100);
    })();
  });
}

async function initAuth(reloadScript = false) {
  const req = ++S.authReq;
  const clientId = S.clientId;
  S.tokenClient = null;
  S.gisError = false;
  renderAuth();
  if (!clientId) return;
  if (isExtensionAuth()) {
    S.tokenClient = createExtensionTokenClient(clientId, req);
    renderAuth();
    return;
  }
  loadGisScript(reloadScript);
  try {
    await waitForGis();
    if (req !== S.authReq || S.clientId !== clientId) return;
    S.tokenClient = google.accounts.oauth2.initTokenClient({
      client_id: clientId,
      scope: CONFIG.scopes,
      callback: (resp) => {
        if (req !== S.authReq) return;
        return onToken(resp);
      },
      error_callback: (err) => {
        if (req !== S.authReq) return;
        const msg = (err && (err.message || err.type)) || 'cancelled';
        finishPending(new Error(msg));
        log(`Google sign-in did not complete (${msg}).`, 'error');
        renderAuth();
      }
    });
  } catch (e) {
    if (req !== S.authReq) return;
    S.gisError = true;
    log(e.message, 'error');
  }
  if (req === S.authReq) renderAuth();
}

function signIn() {
  if (!S.tokenClient) return log('Enter your OAuth Client ID first.', 'error');
  S.tokenClient.requestAccessToken({ prompt: S.user ? '' : 'consent', interactive: true });
}

function setUserForSession(session, user) {
  if (session === S.authSession && S.signedIn) S.user = user;
}

async function onToken(resp) {
  if (!resp || resp.error || !resp.access_token) {
    const msg = (resp && (resp.error_description || resp.error)) || 'no access token returned';
    finishPending(new Error(msg));
    log(`Google sign-in failed: ${msg}`, 'error');
    renderAuth();
    return;
  }
  if (typeof resp.scope === 'string' && !resp.scope.split(/\s+/).includes(DRIVE_SCOPE)) {
    const msg = 'Google Drive permission was not granted. Sign in again and allow Drive access.';
    revokeToken(resp.access_token);
    finishPending(new Error(msg));
    log(`Google sign-in failed: ${msg}`, 'error');
    renderAuth();
    return;
  }
  const session = ++S.authSession;
  const wasSignedIn = S.signedIn;
  S.token = resp.access_token;
  S.tokenExpiry = Date.now() + (Number(resp.expires_in) || 3600) * 1000 - 60000;
  S.signedIn = true;
  if (!S.user) {
    let user = null;
    try {
      const r = await fetch('https://openidconnect.googleapis.com/v1/userinfo', { headers: { Authorization: 'Bearer ' + S.token } });
      if (r.ok) user = await r.json();
    } catch {}
    if (session !== S.authSession || !S.signedIn) return;
    if (user) setUserForSession(session, user);
  }
  if (session !== S.authSession || !S.signedIn) return;
  finishPending(null);
  if (!wasSignedIn) log(`Signed in${S.user && S.user.email ? ' as ' + S.user.email : ''}.`, 'success');
  renderAuth();
  if (!wasSignedIn) loadBrowse();
}

function finishPending(err) {
  const p = S.pending;
  S.pending = null;
  if (!p) return;
  err ? p.reject(err) : p.resolve();
}

async function ensureToken() {
  if (S.token && Date.now() < S.tokenExpiry) return S.token;
  if (!S.tokenClient || !S.signedIn) throw new Error('Sign in with Google first');
  if (!S.refreshing) {
    let pending;
    S.refreshing = new Promise((resolve, reject) => {
      pending = { resolve, reject };
      S.pending = pending;
      S.tokenClient.requestAccessToken({ prompt: '', interactive: false });
    }).finally(() => {
      if (S.pending === pending) S.pending = null;
      S.refreshing = null;
    });
  }
  await S.refreshing;
  if (!S.token) throw new Error('Sign in with Google first');
  return S.token;
}

function signOut() {
  const wasSignedIn = S.signedIn;
  S.authSession++;
  finishPending(new Error('Signed out'));
  revokeToken(S.token);
  S.token = null; S.tokenExpiry = 0; S.signedIn = false; S.user = null;
  S.selected.clear();
  S.pathCache.clear();
  S.pathInflight.clear();
  cancelSrcSearch();
  S.browse.stack = [{ id: 'root', name: 'My Drive' }];
  S.browse.query = ''; $('srcSearch').value = '';
  closeDest();
  S.dest.stack = [{ id: 'root', name: 'My Drive' }];
  S.dest.items = [];
  S.dest.query = ''; $('destSearch').value = '';
  S.dest.chosen = null;
  S.dest.id = null; S.dest.path = null;
  renderAll();
  loadBrowse();
  if (wasSignedIn) log('Signed out.');
}

/* ---------- Drive API ---------- */
async function readApiError(r) {
  let msg = `${r.status} ${r.statusText}`;
  try { const j = await r.json(); msg = (j.error && j.error.message) || msg; } catch {}
  return msg;
}

async function api(url, opts = {}, retried = false) {
  const token = await ensureToken();
  const headers = { ...(opts.headers || {}), Authorization: 'Bearer ' + token };
  const r = await fetch(url, { ...opts, headers });
  if (!r.ok) {
    if (r.status === 401) {
      if (S.token === token) { S.token = null; S.tokenExpiry = 0; }
      if (!retried && S.signedIn && S.tokenClient) return api(url, opts, true);
    }
    throw new Error(await readApiError(r));
  }
  return r;
}

async function getJson(url) { return (await api(url)).json(); }

async function listDriveFiles(q, foldersOnly, orderBy) {
  if (foldersOnly) q += ` and mimeType = '${FOLDER}'`;
  const params = new URLSearchParams({
    q, fields: 'nextPageToken,incompleteSearch,files(id,name,mimeType,size,parents)',
    pageSize: '1000', supportsAllDrives: 'true', includeItemsFromAllDrives: 'true'
  });
  if (orderBy) params.set('orderBy', orderBy);
  const files = [], tokens = new Set();
  while (true) {
    const page = await getJson(`${DRIVE}/files?${params}`);
    if (page.incompleteSearch) throw new Error('Drive returned incomplete results. Narrow the search or choose a specific folder.');
    files.push(...(page.files || []));
    if (!page.nextPageToken) return files;
    if (tokens.has(page.nextPageToken)) throw new Error('Drive repeated a page token. Please retry.');
    tokens.add(page.nextPageToken);
    params.set('pageToken', page.nextPageToken);
  }
}

function listChildren(folderId, foldersOnly = false) {
  return listDriveFiles(`'${escQ(folderId)}' in parents and trashed = false`, foldersOnly, 'folder,name');
}

async function searchDrive(text, foldersOnly) {
  const files = await listDriveFiles(`name contains '${escQ(text)}' and trashed = false`, foldersOnly);
  // Resolve a bounded batch of parent paths at a time, preserving result order.
  const results = [];
  for (let start = 0; start < files.length; start += 8) {
    const batch = files.slice(start, start + 8);
    results.push(...await Promise.all(batch.map(async file => ({
      ...file, parentPath: await parentNames(file.parents?.[0])
    }))));
  }
  return results;
}

// Returns [{id,name}, ...] from My Drive down to (and including) the folder.
async function getFolderChain(id, depth = 0, seen = new Set()) {
  if (!id || depth > 40 || seen.has(id)) return [];
  if (S.pathCache.has(id)) return S.pathCache.get(id);
  if (depth === 0 && S.pathInflight.has(id)) return S.pathInflight.get(id);
  const nextSeen = new Set(seen);
  nextSeen.add(id);
  const session = S.authSession;
  const work = (async () => {
    try {
      const m = await getJson(`${DRIVE}/files/${encodeURIComponent(id)}?fields=id,name,parents&supportsAllDrives=true`);
      const parentId = m.parents && m.parents[0];
      if (parentId && nextSeen.has(parentId)) return [{ id: m.id, name: m.name }];
      const up = parentId ? await getFolderChain(parentId, depth + 1, nextSeen) : [];
      const chain = [...up, { id: m.id, name: m.name }];
      if (session === S.authSession && (!parentId || up.length)) S.pathCache.set(id, chain);
      return chain;
    } catch {
      return [];
    } finally {
      if (S.pathInflight.get(id) === work) S.pathInflight.delete(id);
    }
  })();
  if (depth === 0) S.pathInflight.set(id, work);
  return work;
}

async function parentNames(parentId) {
  return (await getFolderChain(parentId)).map((c) => c.name);
}

async function trashFile(id) {
  await api(`${DRIVE}/files/${encodeURIComponent(id)}?supportsAllDrives=true`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ trashed: true })
  });
}

async function uploadFile(name, bytes, parentId) {
  const meta = JSON.stringify({ name, parents: [parentId], mimeType: 'application/pdf' });
  const size = bytes.byteLength ?? bytes.size ?? 0;
  if (size > MULTIPART_LIMIT) {
    const init = await api(`${UPLOAD}/files?uploadType=resumable&supportsAllDrives=true&fields=id,name`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': 'application/pdf',
        'X-Upload-Content-Length': String(size)
      },
      body: meta
    });
    const loc = init.headers.get('Location');
    if (!loc) throw new Error('Drive did not return a resumable upload URL');
    const r = await fetch(loc, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/pdf' },
      body: bytes
    });
    if (!r.ok) throw new Error(await readApiError(r));
    return r.json();
  }
  const boundary = 'gdpdf' + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
  const body = new Blob([
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n`,
    `--${boundary}\r\nContent-Type: application/pdf\r\n\r\n`,
    bytes,
    `\r\n--${boundary}--`
  ]);
  const r = await api(`${UPLOAD}/files?uploadType=multipart&supportsAllDrives=true&fields=id,name`, {
    method: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, body
  });
  return r.json();
}

/* ---------- source browser ---------- */
function fallbackFolderStack(item) {
  return item.id === 'root'
    ? [{ id: 'root', name: 'My Drive' }]
    : [{ id: 'root', name: 'My Drive' }, { id: item.id, name: item.name }];
}

function setBrowseStack(stack) {
  S.browse.stack = stack;
  S.browse.query = '';
  $('srcSearch').value = '';
}

async function loadBrowse() {
  const req = ++S.browse.req;
  S.browse.loading = true;
  renderBrowser();
  let items = [];
  if (S.signedIn) {
    try {
      if (S.browse.query) {
        items = await searchDrive(S.browse.query, false);
      } else {
        const cur = S.browse.stack[S.browse.stack.length - 1];
        const names = S.browse.stack.map((c) => c.name);
        items = (await listChildren(cur.id)).map((f) => ({ ...f, parentPath: names }));
      }
    } catch (e) {
      if (req !== S.browse.req) return;
      log(`Could not load Drive: ${e.message}`, 'error');
    }
  }
  if (req !== S.browse.req) return;
  S.browse.items = items;
  S.browse.loading = false;
  renderBrowser();
}

async function openFromRow(item) {
  cancelSrcSearch();
  if (S.browse.query) {
    const req = ++S.browse.req;
    const chain = await getFolderChain(item.id);
    if (req !== S.browse.req || !S.signedIn) return;
    setBrowseStack(chain.length ? chain : fallbackFolderStack(item));
  } else {
    setBrowseStack([...S.browse.stack, { id: item.id, name: item.name }]);
  }
  loadBrowse();
}

function toggleSelect(item, on) {
  if (on) S.selected.set(item.id, item);
  else S.selected.delete(item.id);
  renderSelected();
}

function renderCrumbs(box, stack, onGo) {
  box.replaceChildren();
  stack.forEach((c, i) => {
    if (i) box.append(el('span', { class: 'sep' }, '/'));
    box.append(el('button', { class: 'crumb', onclick: () => onGo(i) }, c.name));
  });
}

function renderBrowser() {
  renderCrumbs($('srcCrumbs'), S.browse.stack, (i) => {
    cancelSrcSearch();
    setBrowseStack(S.browse.stack.slice(0, i + 1));
    loadBrowse();
  });
  const list = $('srcList');
  list.replaceChildren();
  if (!S.signedIn) return list.append(el('div', { class: 'empty' }, 'Sign in with Google to browse your Drive.'));
  if (S.browse.loading) return list.append(el('div', { class: 'empty' }, 'Loading…'));
  if (!S.browse.items.length) return list.append(el('div', { class: 'empty' }, S.browse.query ? 'No matches.' : 'This folder is empty.'));
  const searching = !!S.browse.query;
  for (const item of S.browse.items) list.append(srcRow(item, searching));
}

function srcRow(item, searching) {
  const folder = isFolder(item);
  const cb = el('input', { type: 'checkbox', checked: S.selected.has(item.id), 'aria-label': 'Select ' + item.name });
  cb.addEventListener('change', () => toggleSelect(item, cb.checked));
  const label = folder
    ? el('button', { class: 'linkish', onclick: () => openFromRow(item) }, item.name)
    : el('span', { class: 'name' }, item.name);
  const row = el('div', { class: 'row' },
    el('span', { class: 'ico' }, folder ? '📁' : '📄'),
    el('div', { class: 'main' }, label,
      searching && item.parentPath && item.parentPath.length ? el('small', {}, item.parentPath.join(' / ')) : null),
    cb);
  if (!folder) {
    row.addEventListener('click', (e) => {
      if (e.target === cb || e.target.closest('button')) return;
      cb.checked = !cb.checked;
      toggleSelect(item, cb.checked);
    });
  }
  return row;
}

function renderSelected() {
  const box = $('selList');
  box.replaceChildren();
  $('selCount').textContent = S.selected.size ? `(${S.selected.size})` : '';
  if (!S.selected.size) return box.append(el('div', { class: 'empty', style: 'width:100%' }, 'Nothing selected yet.'));
  for (const item of S.selected.values()) {
    box.append(el('span', { class: 'chip', title: [...(item.parentPath || []), item.name].join(' / ') },
      el('span', {}, (isFolder(item) ? '📁 ' : '📄 ') + item.name),
      el('button', { title: 'Remove', 'aria-label': 'Remove ' + item.name, onclick: () => { S.selected.delete(item.id); renderSelected(); renderBrowser(); } }, '×')));
  }
}

/* ---------- destination picker ---------- */
function setDestStack(stack) {
  S.dest.stack = stack;
  S.dest.query = '';
  $('destSearch').value = '';
  S.dest.chosen = null;
}

function openDest() {
  if (!S.signedIn) return log('Sign in with Google first.', 'error');
  cancelDestSearch();
  S.dest.query = ''; $('destSearch').value = ''; S.dest.chosen = null;
  const dlg = $('destModal');
  if (!dlg.open) dlg.showModal();
  loadDest();
}

function closeDest() {
  cancelDestSearch();
  S.dest.req++;
  const dlg = $('destModal');
  if (dlg.open) dlg.close();
}

function currentDestChoice() {
  if (S.dest.chosen) return S.dest.chosen;
  return { id: S.dest.stack[S.dest.stack.length - 1].id, path: S.dest.stack.map((c) => c.name) };
}

async function loadDest() {
  const req = ++S.dest.req;
  S.dest.loading = true;
  renderDestModal();
  let items = [];
  if (S.signedIn) {
    try {
      if (S.dest.query) {
        items = await searchDrive(S.dest.query, true);
      } else {
        items = await listChildren(S.dest.stack[S.dest.stack.length - 1].id, true);
      }
    } catch (e) {
      if (req !== S.dest.req) return;
      log(`Could not load folders: ${e.message}`, 'error');
    }
  }
  if (req !== S.dest.req) return;
  S.dest.items = items;
  S.dest.loading = false;
  renderDestModal();
}

async function enterDest(f) {
  cancelDestSearch();
  if (S.dest.query) {
    const req = ++S.dest.req;
    const chain = await getFolderChain(f.id);
    if (req !== S.dest.req || !S.signedIn || !$('destModal').open) return;
    setDestStack(chain.length ? chain : fallbackFolderStack(f));
  } else {
    setDestStack([...S.dest.stack, { id: f.id, name: f.name }]);
  }
  loadDest();
}

function renderDestModal() {
  renderCrumbs($('destCrumbs'), S.dest.stack, (i) => {
    cancelDestSearch();
    setDestStack(S.dest.stack.slice(0, i + 1));
    loadDest();
  });
  const list = $('destList');
  list.replaceChildren();
  if (S.dest.loading) list.append(el('div', { class: 'empty' }, 'Loading…'));
  else if (!S.dest.items.length) list.append(el('div', { class: 'empty' }, S.dest.query ? 'No folders match.' : 'No sub-folders here.'));
  else {
    for (const f of S.dest.items) {
      const chosen = S.dest.chosen && S.dest.chosen.id === f.id;
      const row = el('div', { class: 'row' + (chosen ? ' chosen' : '') },
        el('span', { class: 'ico' }, '📁'),
        el('div', { class: 'main' },
          el('button', { class: 'linkish', onclick: (e) => { e.stopPropagation(); enterDest(f); } }, f.name),
          S.dest.query && f.parentPath && f.parentPath.length ? el('small', {}, f.parentPath.join(' / ')) : null));
      row.addEventListener('click', () => {
        const path = S.dest.query
          ? [...(f.parentPath || []), f.name]
          : [...S.dest.stack.map((c) => c.name), f.name];
        S.dest.chosen = { id: f.id, path };
        renderDestModal();
      });
      list.append(row);
    }
  }
  $('destChosen').textContent = 'Save to: ' + currentDestChoice().path.join(' / ');
}

function confirmDest() {
  const c = currentDestChoice();
  S.dest.id = c.id;
  S.dest.path = c.path.join(' / ');
  closeDest();
  renderDest();
  log(`Destination set to ${S.dest.path}.`, 'success');
}

/* ---------- PDF building ---------- */
const WIN_ANSI_UNSAFE = /[^\u0020-\u007E\u00A0-\u00FF\u0152\u0153\u0160\u0161\u0178\u017D\u017E\u0192\u02C6\u02DC\u2013\u2014\u2018-\u201A\u201C-\u201E\u2020-\u2022\u2026\u2030\u2039\u203A\u20AC\u2122]/gu;
function safe(s) {
  return String(s)
    .replace(/[\t\r\n\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]/g, ' ')
    .replace(WIN_ANSI_UNSAFE, '?');
}

function wrapText(text, font, size, maxW) {
  const trimmed = String(text).trim();
  if (!trimmed) return [''];
  const lines = [];
  let cur = '';
  for (const w of trimmed.split(/\s+/)) {
    const test = cur ? cur + ' ' + w : w;
    if (font.widthOfTextAtSize(test, size) <= maxW) { cur = test; continue; }
    if (cur) lines.push(cur);
    let word = w;
    while (font.widthOfTextAtSize(word, size) > maxW && word.length > 1) {
      let n = word.length;
      while (n > 1 && font.widthOfTextAtSize(word.slice(0, n), size) > maxW) n--;
      lines.push(word.slice(0, n));
      word = word.slice(n);
    }
    cur = word;
  }
  if (cur) lines.push(cur);
  return lines.length ? lines : [''];
}

async function addCover(doc, { name, folder, type, pages }) {
  const page = doc.addPage([PAGE_W, PAGE_H]);
  const reg = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const M = 56, maxW = PAGE_W - 2 * M;
  const dark = rgb(0.18, 0.2, 0.21), grey = rgb(0.42, 0.45, 0.47), accent = rgb(0, 0.72, 0.58);
  page.drawRectangle({ x: 0, y: PAGE_H - 10, width: PAGE_W, height: 10, color: accent });
  let y = 720;
  page.drawText('SOURCE DOCUMENT', { x: M, y, size: 10, font: bold, color: accent });
  y -= 34;
  for (const line of wrapText(safe(name), bold, 24, maxW)) {
    page.drawText(line, { x: M, y, size: 24, font: bold, color: dark });
    y -= 30;
  }
  y -= 26;
  const rows = [
    ['Filename', name],
    ['Folder', folder || 'My Drive'],
    ['Type', type],
    ['Pages', String(pages)],
    ['Generated', new Date().toLocaleString()]
  ];
  for (const [label, value] of rows) {
    page.drawText(label.toUpperCase(), { x: M, y, size: 9, font: bold, color: grey });
    y -= 14;
    for (const line of wrapText(safe(value), reg, 13, maxW)) {
      page.drawText(line, { x: M, y, size: 13, font: reg, color: dark });
      y -= 18;
    }
    y -= 10;
  }
}

function fit(iw, ih) {
  const s = Math.min((PAGE_W - 72) / iw, (PAGE_H - 72) / ih, 1);
  return { w: iw * s, h: ih * s };
}

async function fetchSourceBytes(f, kind) {
  const id = encodeURIComponent(f.id);
  const url = kind === 'export'
    ? `${DRIVE}/files/${id}/export?mimeType=application%2Fpdf`
    : `${DRIVE}/files/${id}?alt=media&supportsAllDrives=true`;
  return (await api(url)).arrayBuffer();
}

function kindOf(f) {
  if (f.mimeType === 'application/pdf') return 'pdf';
  if (EXPORTABLE.has(f.mimeType)) return 'export';
  if (f.mimeType === 'image/jpeg') return 'jpg';
  if (f.mimeType === 'image/png') return 'png';
  return null;
}

// Cover page followed by the source pages, as one in-memory PDF.
async function buildDocument(f, kind) {
  const bytes = await fetchSourceBytes(f, kind);
  const out = await PDFDocument.create();
  let src = null, img = null, pages = 1;
  if (kind === 'jpg') img = await out.embedJpg(bytes);
  else if (kind === 'png') img = await out.embedPng(bytes);
  else {
    src = await PDFDocument.load(bytes);
    pages = src.getPageCount();
  }
  await addCover(out, { name: f.name, folder: (f.parentPath || []).join(' / '), type: TYPE_LABEL[kind], pages });
  if (src) {
    const copied = await out.copyPages(src, src.getPageIndices());
    copied.forEach((p) => out.addPage(p));
  } else {
    const { w, h } = fit(img.width, img.height);
    const page = out.addPage([PAGE_W, PAGE_H]);
    page.drawImage(img, { x: (PAGE_W - w) / 2, y: (PAGE_H - h) / 2, width: w, height: h });
  }
  return out;
}

// Splits a document into volumes of `size` pages. Single volume keeps no suffix.
async function splitVolumes(doc, size) {
  const total = doc.getPageCount();
  if (total <= size) return [{ suffix: '', bytes: await doc.save() }];
  const count = Math.ceil(total / size);
  if (count > 999) throw new Error(`would need ${count} volumes (maximum 999); raise pages per volume`);
  const vols = [];
  for (let v = 0; v < count; v++) {
    const start = v * size, end = Math.min(start + size, total);
    const part = await PDFDocument.create();
    const indices = [];
    for (let i = start; i < end; i++) indices.push(i);
    const copied = await part.copyPages(doc, indices);
    copied.forEach((p) => part.addPage(p));
    vols.push({ suffix: '_' + String(v + 1).padStart(3, '0'), bytes: await part.save() });
  }
  return vols;
}

function downloadBytes(name, bytes) {
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
  const a = el('a', { href: url, download: name }, name);
  $('downloads').append(el('li', {}, a));
  a.click();
}

const EXT_BY_KIND = {
  pdf: /\.pdf$/i,
  jpg: /\.(?:jpe?g|jpe|jfif)$/i,
  png: /\.png$/i
};
function stripExt(name, kind) {
  const re = kind ? EXT_BY_KIND[kind] : /\.(?:pdf|jpe?g|jpe|jfif|png)$/i;
  return (re ? name.replace(re, '') : name) || 'Untitled';
}
const cleanName = (s) => s.replace(/[\u0000-\u001F\u007F\\/:*?"<>|]/g, '_').trim();

function uniqueName(base, used) {
  let n = base, i = 2;
  while (used.has(n.toLowerCase())) n = `${base} (${i++})`;
  used.add(n.toLowerCase());
  return n;
}

/* ---------- selection expansion ---------- */
async function crawl(folderId, pathArr, out, visited) {
  if (visited.has(folderId)) return;
  visited.add(folderId);
  for (const k of await listChildren(folderId)) {
    if (isFolder(k)) await crawl(k.id, [...pathArr, k.name], out, visited);
    else out.push({ ...k, parentPath: pathArr });
  }
}

async function expandSelection(items = Array.from(S.selected.values())) {
  const out = [], seen = new Set(), visited = new Set();
  for (const item of items) {
    if (isFolder(item)) {
      const found = [];
      await crawl(item.id, [...(item.parentPath || []), item.name], found, visited);
      for (const f of found) if (!seen.has(f.id)) { seen.add(f.id); out.push(f); }
    } else if (!seen.has(item.id)) {
      seen.add(item.id);
      out.push(item);
    }
  }
  return out;
}

/* ---------- run ---------- */
function setRunning(on) {
  S.running = on;
  $('runBtn').disabled = on;
  $('resetBtn').disabled = on;
  $('chooseDest').disabled = on;
  $('saveMode').disabled = on;
  renderAuth();
}

async function runJob() {
  if (S.running) return;
  if (!PDFDocument) return log('PDF library unavailable. Reload the page or restore the vendor folder.', 'error');
  const destination = { id: S.dest.id, path: S.dest.path };
  const mode = $('saveMode').value;
  const pagesPer = clampPages();
  $('pagesPerVol').value = pagesPer;
  const consolidate = $('optConsolidate').checked;
  const cleanup = consolidate && $('optCleanup').checked;
  const outName = cleanName($('outputName').value).replace(/\.pdf$/i, '').trim() || 'Consolidated';

  if (!S.selected.size) return log('Select at least one file or folder first.', 'error');
  if (mode === 'drive') {
    if (!S.signedIn) return log('Sign in with Google to save to Drive.', 'error');
    if (!S.dest.id) { log('Choose a destination folder first.', 'error'); return openDest(); }
  }

  const selection = Array.from(S.selected.values());
  setRunning(true);
  const stats = { volumes: 0, skipped: [] };
  const trashIds = [];
  let cleanupStarted = false, confirmed = 0;
  let combined;
  let written = 0;
  const used = new Set();

  try {
    if (mode === 'drive') await ensureToken();
    log(`Expanding ${selection.length} selection(s)…`);
    const files = await expandSelection(selection);
    if (!files.length) throw new Error('No files found in the selection');
    log(`${files.length} file(s) found. Generating PDFs at ${pagesPer} pages per volume.`);

    if (consolidate) combined = await PDFDocument.create();

    // Generated (per-file) output. With clean-up on, Drive copies are trashed afterwards and local copies are never written.
    const emit = async (stem, bytes, final) => {
      const name = uniqueName(stem, used) + '.pdf';
      if (mode === 'drive') {
        const f = await uploadFile(name, bytes, destination.id);
        if (!final && cleanup) trashIds.push(f.id);
        log(`Saved ${name} to ${destination.path}.`, 'success');
      } else if (final || !cleanup) {
        downloadBytes(name, bytes);
        log(`Ready to download ${name}.`, 'success');
      }
    };

    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      setProgress(i, files.length, `Generating ${i + 1} of ${files.length}: ${f.name}`);
      const kind = kindOf(f);
      if (!kind) {
        stats.skipped.push(`${f.name} (${f.mimeType})`);
        log(`Skipped ${f.name}: file type cannot be converted in the browser.`, 'error');
        continue;
      }
      try {
        const doc = await buildDocument(f, kind);
        const base = cleanName(stripExt(f.name, kind)) || 'Untitled';
        const vols = cleanup && mode === 'local' ? [] : await splitVolumes(doc, pagesPer);
        for (const v of vols) {
          await emit(`${base}${v.suffix}`, v.bytes, false);
          stats.volumes++;
        }
        if (combined) {
          // Flush newly embedded images and fonts before copying their page objects.
          await doc.flush();
          const copied = await combined.copyPages(doc, doc.getPageIndices());
          copied.forEach(page => combined.addPage(page));
        }
        written++;
      } catch (e) {
        stats.skipped.push(`${f.name} (${e.message})`);
        log(`Failed ${f.name}: ${e.message}`, 'error');
      }
    }

    if (!written) throw new Error('No supported document was generated. See the file errors above.');
    if (combined) {
      setProgress(files.length, files.length, 'Consolidating');
      const vols = await splitVolumes(combined, pagesPer);
      for (const v of vols) {
        await emit(`${outName}${v.suffix}`, v.bytes, true);
        stats.volumes++;
      }
      if (cleanup && mode === 'drive' && trashIds.length && !stats.skipped.length) {
        setProgress(files.length, files.length, 'Cleaning up generated PDFs');
        cleanupStarted = true;
        for (const id of trashIds) {
          await trashFile(id);
          confirmed++;
        }
        log(`Moved ${trashIds.length} generated PDF(s) to Trash.`, 'success');
      }
    }

    if (stats.skipped.length && trashIds.length) log('Kept generated Drive copies because some inputs were skipped.', 'error');
    setProgress(1, 1, stats.skipped.length ? 'Partial output' : 'Complete');
    log(`Done. ${stats.volumes} PDF file(s) generated, ${stats.skipped.length} skipped.`, 'success');
    if (stats.skipped.length) log('Skipped: ' + stats.skipped.join('; '), 'error');
  } catch (e) {
    if (cleanupStarted) {
      log(`Consolidated PDFs saved. Confirmed ${confirmed} of ${trashIds.length} temporary copies moved to Trash. Check Drive before retrying. ${e.message}`, 'error');
      setProgress(1, 1, 'Cleanup incomplete');
      return;
    }
    log(`Stopped: ${e.message}`, 'error');
    if (trashIds.length) log(`${trashIds.length} generated PDF(s) were kept in Drive because the run did not finish.`, 'error');
    setProgress(0, 1, 'Stopped');
  } finally {
    setRunning(false);
  }
}

/* ---------- rendering ---------- */
function renderAuth() {
  const body = $('authBody');
  body.replaceChildren();
  if (!S.clientId) {
    const input = el('input', { type: 'text', id: 'clientIdInput', placeholder: 'xxxxxxxx.apps.googleusercontent.com', autocomplete: 'off' });
    body.append(
      el('p', { class: 'hint' }, 'This tool turns Google Drive folders into PDFs. To connect it to your Drive, it needs a Google client ID of your own: a free, one-time setup, explained in the notes below. The ID is not a secret and is remembered in this browser.'),
      el('label', { for: 'clientIdInput' }, 'Google OAuth client ID'),
      input,
      el('div', { style: 'margin-top:10px' }, el('button', {
        class: 'primary',
        onclick: () => {
          const v = input.value.trim();
          if (!v) return;
          S.clientId = v; storeClientId(v); initAuth();
        }
      }, 'Save client ID')),
      setupNotes()
    );
    return;
  }
  if (S.signedIn) {
    body.append(
      el('div', { class: 'who' }, S.user && S.user.name ? S.user.name : 'Signed in', el('span', {}, S.user && S.user.email ? S.user.email : '')),
      el('button', { class: 'ghost', onclick: signOut, disabled: S.running }, 'Sign out')
    );
  } else {
    body.append(
      el('p', { class: 'hint' }, 'Sign in with your Google account to browse Drive and save output.'),
      S.gisError
        ? el('button', { class: 'primary', onclick: () => initAuth(true) }, 'Retry Google sign-in')
        : el('button', { class: 'primary', onclick: signIn, disabled: !S.tokenClient || S.running }, S.tokenClient ? 'Sign in with Google' : 'Loading Google sign-in…')
    );
  }
  body.append(el('div', { style: 'margin-top:12px' }, el('button', {
    class: 'linkish',
    disabled: S.running,
    onclick: () => { S.authReq++; S.clientId = ''; storeClientId(''); S.tokenClient = null; S.gisError = false; signOut(); }
  }, 'Change client ID')));
}

function setupNotes() {
  const extRedirect = isExtensionAuth() && typeof chrome.identity.getRedirectURL === 'function'
    ? chrome.identity.getRedirectURL()
    : '';
  return el('details', { class: 'notes' },
    el('summary', {}, 'Setup notes'),
    el('ol', {},
      el('li', {}, 'Google Cloud Console: create a project and enable the Google Drive API.'),
      el('li', {}, 'OAuth consent screen: choose External, add your own Google account as a test user. Scopes: Drive, openid, email, profile.'),
      el('li', {}, 'Credentials: Create credentials → OAuth client ID → Web application.'),
      extRedirect
        ? el('li', {}, 'Authorised redirect URIs: add ', el('code', {}, extRedirect), ' (tied to this extension ID; if you move the unpacked folder or publish to the Chrome Web Store, update the URI to match the new ID).')
        : el('li', {}, 'Authorised JavaScript origins: the origin the page is served from, for example https://waywardtech.github.io. Google rejects file:// pages, so host the file (GitHub Pages works) or serve it from http://localhost.'),
      el('li', {}, 'Paste the client ID above. The Drive scope is broad; Google requires app verification before other people can use it.')
    )
  );
}

function renderDest() {
  const drive = $('saveMode').value === 'drive';
  $('destRow').hidden = !drive;
  const p = $('destPath');
  p.textContent = S.dest.path || 'Not chosen';
  p.classList.toggle('warn', drive && !S.dest.id);
}

function renderCleanup() {
  const on = $('optConsolidate').checked;
  $('optCleanup').disabled = !on;
}

function renderAll() {
  renderAuth();
  renderSelected();
  renderDest();
  renderCleanup();
  renderBrowser();
}

function resetAll() {
  if (S.running) return;
  closeDest();
  S.selected.clear();
  S.dest.chosen = null;
  S.dest.id = null; S.dest.path = null;
  $('pagesPerVol').value = CONFIG.pagesDefault;
  $('outputName').value = 'Consolidated';
  $('optConsolidate').checked = true;
  $('optCleanup').checked = false;
  $('saveMode').value = 'drive';
  for (const link of $('downloads').querySelectorAll('a')) URL.revokeObjectURL(link.href);
  $('downloads').replaceChildren();
  $('log').replaceChildren();
  setProgress(0, 0, '');
  renderAll();
}

/* ---------- wiring ---------- */
document.addEventListener('DOMContentLoaded', () => {
  S.clientId = readClientId();
  $('pagesPerVol').addEventListener('change', () => { $('pagesPerVol').value = clampPages(); });
  $('saveMode').addEventListener('change', renderDest);
  $('optConsolidate').addEventListener('change', renderCleanup);
  $('chooseDest').addEventListener('click', openDest);
  $('runBtn').addEventListener('click', runJob);
  $('resetBtn').addEventListener('click', resetAll);
  $('destConfirm').addEventListener('click', confirmDest);
  $('destCancel').addEventListener('click', closeDest);
  $('destClose').addEventListener('click', closeDest);
  $('destModal').addEventListener('close', () => { cancelDestSearch(); S.dest.req++; });
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    $('destModal').addEventListener('click', (e) => {
      const dlg = $('destModal');
      if (e.target !== dlg) return;
      const r = dlg.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) closeDest();
    });
  }

  $('srcSearch').addEventListener('input', (e) => {
    cancelSrcSearch();
    srcSearchTimer = setTimeout(() => { S.browse.query = e.target.value.trim(); loadBrowse(); }, 350);
  });
  $('destSearch').addEventListener('input', (e) => {
    cancelDestSearch();
    destSearchTimer = setTimeout(() => {
      if (!$('destModal').open) return;
      S.dest.query = e.target.value.trim();
      S.dest.chosen = null;
      loadDest();
    }, 350);
  });

  renderAll();
  if (!PDFDocument) log('PDF library unavailable. Reload the page or restore the vendor folder.', 'error');
  if (S.clientId) initAuth();
  log('Ready. Sign in with Google to browse your Drive.');
});

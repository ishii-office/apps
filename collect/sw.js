/* 資料回収（顧問先の画面）：画面を 端末に置いておき、開いたら 通信を待たずに すぐ出す（2026-11-04）
   ・扱うのは 顧問先の画面（/apps/collect/ と index.html）と 事務所の画面（office.html。2026-11-10〜）だけ。LINE の入口・サーバ（script.google.com）・version.txt には 手を出さない
   ・ふだん … 置いてある画面を すぐ出し、うしろで 新しいものを取って 置き換える（次に開いたときは 新しい画面）
   ・?v= が付いているとき（［↻ 開き直す］・「新しくなりました」から開き直したとき） … 必ず 取りに行く（古い画面に戻らない）
   ・取りに行けないとき（電波なし）は 置いてある画面を出す
   ・中身（顧問先の資料・合図）は 置かない。置くのは 画面（HTML）だけ（例外：［共有］で 受け取った 録音を 送るまでの あいだ。2026-12-02） */
const CACHE = 'collect-page-v1';
const SCOPE = new URL(self.registration.scope);
const PAGE = new URL('index.html', SCOPE).href;

self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (ks) {
    return Promise.all(ks.filter(function (k) { return k !== CACHE && k.indexOf('collect-page') === 0; }).map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});

/* 2026-11-10 事務所の画面（office.html）も 同じやり方で すぐ出す（顧問先の画面とは 別の札で置く） */
const OFFICE = new URL('office.html', SCOPE).href;
function pageOf(u) {
  if (u.origin !== SCOPE.origin) return '';
  if (u.pathname === SCOPE.pathname || u.pathname === SCOPE.pathname + 'index.html') return PAGE;
  if (u.pathname === SCOPE.pathname + 'office.html') return OFFICE;
  return '';
}
/* ★ S1203-林-01（林「開き直しても 改善が 出ていない」）：［↻ 開き直す］（?v=）のときは その URL（?v= つき）で 取る。
     途中の 配り所（CDN）は URL ごとに 覚えるので、いつも 新しい URL ＝ 古い 画面が 返らない。置くのは いつもの 札（page） */
function fresh(page, src) {
  return fetch(src || page, { cache: src ? 'no-store' : 'no-cache', credentials: 'same-origin' }).then(function (r) {
    if (r && r.ok && r.type === 'basic') { const c = r.clone(); caches.open(CACHE).then(function (ca) { return ca.put(page, c); }).catch(function () {}); }
    return r;
  });
}
/* ★★★ 2026-12-02（石井「PCM録音・ボイスメモで 録って、すぐ アプリへ」）：Android の［共有］→ Ism agent（事務所の アプリ）で 録音を 受け取る。
   受け取った 録音は 送るまでの あいだだけ 端末に 置き（collect-share）、事務所の 画面が サーバへ 送ったら 消す */
const SHARE = 'collect-share';
function shareIn(req) {
  return req.formData().then(function (fd) {
    const fs = fd.getAll('audio').filter(function (f) { return f && typeof f === 'object' && f.size; });
    return caches.open(SHARE).then(function (c) {
      return Promise.all(fs.map(function (f, i) {
        return c.put(new Request(new URL('share/' + Date.now() + '_' + i, SCOPE).href), new Response(f, { headers: { 'content-type': f.type || 'audio/mpeg', 'x-name': encodeURIComponent(f.name || '録音'), 'x-mod': String(f.lastModified || Date.now()) } }));
      }));
    });
  }).then(function () { return Response.redirect(OFFICE + '?shared=1', 303); }, function () { return Response.redirect(OFFICE + '?shared=0', 303); });
}
self.addEventListener('fetch', function (e) {
  const req = e.request;
  if (req.method === 'POST') { const su = new URL(req.url); if (su.origin === SCOPE.origin && su.pathname === SCOPE.pathname + 'office.html' && su.searchParams.get('share') === '1') { e.respondWith(shareIn(req)); return; } }
  if (req.method !== 'GET' || req.mode !== 'navigate') return;
  const u = new URL(req.url);
  const page = pageOf(u);
  if (!page) return;
  if (u.searchParams.has('v')) {
    e.respondWith(fresh(page, u.href).then(function (r) { return r && r.ok ? r : caches.match(page).then(function (h) { return h || r; }); }, function () { return caches.match(page).then(function (h) { return h || fetch(req); }); }));
    return;
  }
  e.respondWith(caches.match(page).then(function (hit) {
    const up = fresh(page).catch(function () { return null; });
    if (hit) { e.waitUntil(up); return hit; }
    return up.then(function (r) { return r || fetch(req); });
  }));
});

/* ★★★ 事務所の画面を閉じていても 担当者の端末に知らせる（Web プッシュ。2026-11-07）
   ・サーバからの知らせには 中身が無い。ここで 事務所の合図（collect_office_auth・IndexedDB）を持って サーバに「何が届いたか」を聞き、
     顧問先ごとに「📷 コード 名前 様から 届きました」を出す（事務所の画面が出すものと 同じ札＝tag なので 二重に並ばない）
   ・聞けなかったら（合図が切れた・電波が無い）「顧問先から 資料が届きました」だけ出す（知らせは 必ず1つ出す決まり）
   ・押すと 事務所の画面を開いて その顧問先の その箱を出す（開いていれば そこへ） */
function idbAuth(fn) {
  return new Promise(function (ok) {
    try {
      const r = indexedDB.open('collect_office_auth', 1);
      r.onupgradeneeded = function () { r.result.createObjectStore('a'); };
      r.onerror = function () { ok(null); };
      r.onsuccess = function () {
        try { const db = r.result, tx = db.transaction('a', 'readwrite'), st = tx.objectStore('a'); const q = fn(st); tx.oncomplete = function () { db.close(); ok(q && 'result' in q ? q.result : null); }; tx.onerror = tx.onabort = function () { db.close(); ok(null); }; }
        catch (e) { ok(null); }
      };
    } catch (e) { ok(null); }
  });
}
function askSrv(api, tok, fn, args) {
  return fetch(api, { method: 'POST', redirect: 'follow', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ fn: fn, args: args, tok: tok }) })
    .then(function (r) { return r.json(); }).then(function (o) { if (!o || !o.ok) throw new Error('ng'); return o.r; });
}
function officeUrl(code, box, bk, ym) { return new URL('office.html' + (code ? '?arr=' + encodeURIComponent(code) + (box ? '&box=' + encodeURIComponent(box) : '') + (bk ? '&bk=' + encodeURIComponent(bk) + '&ym=' + encodeURIComponent(ym || '') : '') : ''), SCOPE).href; }
function bkYmTxt(ym) { return /^\d{4}-\d{2}$/.test(ym) ? ' ' + Number(ym.slice(5, 7)) + '月分' : /^\d{4}$/.test(ym) ? ' ' + ym + '年分' : ''; }
async function onPush() {
  const shown = [];
  try {
    const a = await idbAuth(function (st) { return st.get('tok'); });
    const api = await idbAuth(function (st) { return st.get('api'); });
    const since = Number(await idbAuth(function (st) { return st.get('psince'); })) || Date.now() - 15 * 60000;
    if (a && a.tok && api) {
      const r = await askSrv(api, a.tok, 'arriveNews', [since, false]);
      if (r && r.t) await idbAuth(function (st) { return st.put(r.t, 'psince'); });
      for (const x of (r && r.items) || []) {
        shown.push(self.registration.showNotification('📷 ' + x.code + ' ' + x.name + ' 様から 届きました', { body: x.n + '件 届きました' + (x.box ? '（' + x.box + '）' : '') + '。押すと 回収資料を開きます。', tag: 'arr-' + x.code, icon: 'icon-192.png', data: { url: officeUrl(x.code, x.box) } }));
      }
      /* ★ S1211-林-01：顧問先が 帳簿を 保存した（押すと その月の 帳簿を 開く） */
      for (const x of (r && r.books) || []) {
        shown.push(self.registration.showNotification('📒 ' + x.code + ' ' + x.name + ' 様が ' + x.what + 'を 保存しました', { body: '［' + x.box + '］' + (x.ym ? bkYmTxt(x.ym) : '') + (x.n > 1 ? '（' + x.n + '回）' : '') + '。押すと その帳簿を 開きます。', tag: 'bk-' + x.code + '-' + x.box, icon: 'icon-192.png', data: { url: officeUrl(x.code, x.box, x.kind, x.ym) } }));
      }
      const lsince = Number(await idbAuth(function (st) { return st.get('lsince'); })) || since;
      const l = await askSrv(api, a.tok, 'lineNews', [lsince]).catch(function () { return null; });
      if (l && l.t) await idbAuth(function (st) { return st.put(l.t, 'lsince'); });
      for (const x of (l && l.items) || []) {
        shown.push(self.registration.showNotification('💬 ' + x.code + ' ' + x.name + ' 様から 公式LINEで届きました', { body: x.n + '件 届きました。押すと 事務所の画面を開きます。', tag: 'line-' + x.code, icon: 'icon-192.png', data: { url: officeUrl(x.code, '') } }));
      }
    }
  } catch (e) {}
  /* ★ S1203-林-01：開いている 事務所の 画面にも 知らせて すぐ 一覧を 取り直させる */
  try { (await self.clients.matchAll({ type: 'window', includeUncontrolled: true })).forEach(function (c) { if (/\/office\.html/.test(c.url)) c.postMessage({ news: 1 }); }); } catch (e) {}
  if (!shown.length) shown.push(self.registration.showNotification('📷 顧問先から 資料が届きました', { body: '押すと 事務所の画面を開きます。', tag: 'arr-any', icon: 'icon-192.png', data: { url: officeUrl('', '') } }));
  return Promise.all(shown);
}
self.addEventListener('push', function (e) { e.waitUntil(onPush()); });
self.addEventListener('notificationclick', function (e) {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || officeUrl('', '');
  const u = new URL(url);
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (cs) {
    const off = cs.find(function (c) { return /\/office\.html/.test(c.url); });
    if (off) { off.postMessage({ arr: u.searchParams.get('arr') || '', box: u.searchParams.get('box') || '', bk: u.searchParams.get('bk') || '', ym: u.searchParams.get('ym') || '' }); return off.focus(); }
    return self.clients.openWindow(url);
  }));
});

/* 政府標案情報：瀏覽器版（移植自 gov-tender 技能的 pcc.py，邏輯與輸出欄位相同）
 * 資料來源：g0v pcc-api（https://pcc-api.openfun.app，整理自政府電子採購網公開公告）。
 * 用法：const d = await PCC.run('search', {q:'影片', open:1}, {onProgress, signal})
 */
(function (global) {
  'use strict';
  const API = 'https://pcc-api.openfun.app/api';
  const VIEW = 'https://openfunltd.github.io/pcc-viewer/tender.html';
  const PAGE_LABEL = {searchbytitle: '搜尋公告', searchbycompanyid: '讀取廠商紀錄', searchbycompanyname: '比對廠商名稱',
    listbyunit: '讀取機關案件', listbydate: '讀取每日公告', unit: '讀取機關清單'};

  /* ------------------------------------------------ 快取（IndexedDB＋記憶體） */
  const MEM = new Map();
  let dbp = null;
  function db() {
    if (!dbp) dbp = new Promise(res => {
      try {
        const r = indexedDB.open('gov-tender', 1);
        r.onupgradeneeded = () => r.result.createObjectStore('http');
        r.onsuccess = () => res(r.result);
        r.onerror = () => res(null);
      } catch (e) { res(null); }
    });
    return dbp;
  }
  async function cacheRead(url) {
    if (MEM.has(url)) return MEM.get(url);
    const d = await db();
    if (!d) return null;
    return new Promise(res => {
      try {
        const q = d.transaction('http').objectStore('http').get(url);
        q.onsuccess = () => { if (q.result) MEM.set(url, q.result); res(q.result || null); };
        q.onerror = () => res(null);
      } catch (e) { res(null); }
    });
  }
  async function cacheWrite(url, data, perm = false) {
    const v = {t: Date.now(), data, perm};
    MEM.set(url, v);
    if (MEM.size > 3000) MEM.delete(MEM.keys().next().value);
    const d = await db();
    if (!d) return;
    try { d.transaction('http', 'readwrite').objectStore('http').put(v, url); } catch (e) { /* 空間滿了就算了 */ }
  }
  async function clearCache() {
    MEM.clear();
    const d = await db();
    if (d) try { d.transaction('http', 'readwrite').objectStore('http').clear(); } catch (e) {}
  }

  /* ------------------------------------------------ 節流（整頁共用） */
  const MIN_INTERVAL = 1500, MAX_INTERVAL = 6000;   // 一次一筆、每筆至少間隔 1.5 秒
  const WORKERS = 1;
  let lastT = 0, interval = MIN_INTERVAL, chain = Promise.resolve();
  const sleep = (ms, signal) => new Promise((res, rej) => {
    const t = setTimeout(res, ms);
    if (signal) signal.addEventListener('abort', () => { clearTimeout(t); rej(abortErr()); }, {once: true});
  });
  const abortErr = () => { const e = new Error('已取消'); e.name = 'AbortError'; return e; };
  function throttle(signal) {
    const p = chain.then(async () => {
      const wait = lastT + interval - Date.now();
      if (wait > 0) await sleep(wait);
      lastT = Date.now();
    });
    chain = p.catch(() => {});
    return p.then(() => { if (signal && signal.aborted) throw abortErr(); });
  }
  const rateFeedback = limited => {
    interval = limited ? Math.min(MAX_INTERVAL, Math.max(interval * 2, 1500)) : Math.max(MIN_INTERVAL, interval * 0.95);
  };
  const INFLIGHT = new Map();

  /* 被資料來源限流：立刻停，整頁冷卻一段時間不送任何查詢（重試只會讓限制越拉越長） */
  const CD_KEY = 'pcc_cooldown';
  const cdGet = () => { try { return JSON.parse(localStorage.getItem(CD_KEY)) || {}; } catch (e) { return {}; } };
  function cooldownLeft() { const c = cdGet(); return Math.max(0, (c.until || 0) - Date.now()); }
  function startCooldown() {
    const c = cdGet(), now = Date.now();
    // 30 分鐘內又被擋：冷卻加倍（5 → 10 → 20 → 最多 30 分鐘）
    const mins = c.at && now - c.at < 30 * 60000 ? Math.min(30, (c.mins || 5) * 2) : 5;
    try { localStorage.setItem(CD_KEY, JSON.stringify({until: now + mins * 60000, at: now, mins})); } catch (e) {}
    return mins;
  }
  const cdErr = ms => Object.assign(new Error(`資料來源暫時限制查詢次數，為了不讓限制越拉越長，網頁先暫停查詢。請 ${Math.ceil(ms / 60000)} 分鐘後再查（查過的資料都已暫存，再查會從中斷的地方接著跑）。`), {fatal: true, cooldown: true});
  /* 選填：歐噴資料庫的 API 金鑰，只存在這台裝置的瀏覽器裡 */
  const TOKEN_KEY = 'pcc_token';
  const getToken = () => { try { return localStorage.getItem(TOKEN_KEY) || ''; } catch (e) { return ''; } };
  const setToken = t => { try { t ? localStorage.setItem(TOKEN_KEY, t.trim()) : localStorage.removeItem(TOKEN_KEY); } catch (e) {} };

  /* ------------------------------------------------ 純函式（與 pcc.py 相同） */
  const today = () => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), d.getDate()); };
  const D = (y, m, d) => new Date(y, m - 1, d);
  const iso = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const ymdStr = d => iso(d).replace(/-/g, '');
  const ym = d => iso(d).slice(0, 7);
  const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
  const daysBetween = (a, b) => Math.round((a - b) / 86400000);
  function ymd(i) { const s = String(i); return D(+s.slice(0, 4), +s.slice(4, 6), +s.slice(6, 8)); }

  function money(s) {
    if (s == null) return null;
    const m = String(s).split('元')[0].replace(/[^\d]/g, '');
    return m ? parseInt(m, 10) : null;
  }
  function kindOf(t) {
    t = t || '';
    if (t.includes('無法決標')) return 'failed';
    if (t.includes('決標')) return 'award';
    if (t.includes('招標') || t.includes('報價單') || t.includes('企劃書')) return 'tender';
    if (t.includes('徵求') || t.includes('閱覽') || t.includes('預告')) return 'pre';
    return 'other';
  }
  function rocToIso(s) {
    if (!s) return null;
    const m = String(s).match(/^\s*(\d{2,3})\/(\d{1,2})\/(\d{1,2})([\s\S]*)/);
    if (!m) return s;
    return `${String(+m[1] + 1911).padStart(4, '0')}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}${m[4].trimEnd()}`;
  }
  function coreTitle(t) {
    t = t || '';
    t = t.replace(/[（(][^）)]{0,20}[）)]/g, '');
    t = t.replace(/(民國)?\d{2,4}\s*([-~～至、及]\s*\d{2,4}\s*)?(年度|年)/g, '');
    t = t.replace(/20\d\d/g, '');
    t = t.replace(/(上|下)半(年度|年)?/g, '');
    t = t.replace(/第?[一二三四五六七八九十\d]+(期|次|梯次|季)/g, '');
    t = t.replace(/[\s\-_‧．·、,，。「」『』"“”:：/]/g, '');
    return t;
  }
  /* difflib.SequenceMatcher(None, a, b).ratio()（字串短，不會觸發 autojunk） */
  function seqRatio(a, b) {
    a = [...a]; b = [...b];
    const b2j = new Map();
    b.forEach((ch, j) => { if (!b2j.has(ch)) b2j.set(ch, []); b2j.get(ch).push(j); });
    function longest(alo, ahi, blo, bhi) {
      let bi = alo, bj = blo, bs = 0, j2len = new Map();
      for (let i = alo; i < ahi; i++) {
        const nj = new Map();
        for (const j of (b2j.get(a[i]) || [])) {
          if (j < blo) continue;
          if (j >= bhi) break;
          const k = (j2len.get(j - 1) || 0) + 1;
          nj.set(j, k);
          if (k > bs) { bi = i - k + 1; bj = j - k + 1; bs = k; }
        }
        j2len = nj;
      }
      while (bi > alo && bj > blo && a[bi - 1] === b[bj - 1]) { bi--; bj--; bs++; }
      while (bi + bs < ahi && bj + bs < bhi && a[bi + bs] === b[bj + bs]) bs++;
      return [bi, bj, bs];
    }
    let matches = 0;
    const q = [[0, a.length, 0, b.length]];
    while (q.length) {
      const [alo, ahi, blo, bhi] = q.pop();
      const [i, j, k] = longest(alo, ahi, blo, bhi);
      if (k) {
        matches += k;
        if (alo < i && blo < j) q.push([alo, i, blo, j]);
        if (i + k < ahi && j + k < bhi) q.push([i + k, ahi, j + k, bhi]);
      }
    }
    const tot = a.length + b.length;
    return tot ? 2 * matches / tot : 1;
  }
  function sameTitle(a, b) {
    const ca = coreTitle(a), cb = coreTitle(b);
    if (!ca || !cb) return false;
    return ca === cb || seqRatio(ca, cb) >= 0.88;
  }
  function splitTerms(q) {
    q = q || '';
    const excl = [...q.matchAll(/(?:^|\s)-(\S+)/g)].map(m => m[1]);
    const q2 = q.replace(/(?:^|\s)-\S+/g, ' ');
    const ors = q2.split(/\s+OR\s+/).map(p => p.trim()).filter(Boolean);
    return [ors, excl];
  }
  function titleMatch(title, ors, excl) {
    title = title || '';
    if (excl.some(e => title.includes(e))) return false;
    if (!ors.length) return true;
    return ors.some(p => p.split(/\s+/).filter(Boolean).every(w => title.includes(w)));
  }
  const round = (x, n) => parseFloat(x.toFixed(n));  // 與 Python round() 一樣依精確值進位
  function pct(vals, p) {
    vals = vals.filter(v => v != null).sort((x, y) => x - y);
    if (!vals.length) return null;
    const k = (vals.length - 1) * p, f = Math.floor(k), c = Math.min(f + 1, vals.length - 1);
    return round(vals[f] + (vals[c] - vals[f]) * (k - f), 4);
  }
  const r1 = x => x == null ? null : round(x, 1);
  const mean = a => a.reduce((s, x) => s + x, 0) / a.length;
  const caseKey = r => r.unit_id + '\u0000' + r.job_number;

  class Counter extends Map {
    add(k, n = 1) { this.set(k, (this.get(k) || 0) + n); }
    get(k) { return super.get(k) || 0; }
    mostCommon(n) {
      const a = [...this.entries()].sort((x, y) => y[1] - x[1]);
      return n == null ? a : a.slice(0, n);
    }
    total() { let s = 0; for (const v of this.values()) s += v; return s; }
  }

  function briefRow(r) {
    const b = r.brief || {};
    return {
      date: r.date, type: b.type, title: b.title, unit_name: r.unit_name, unit_id: r.unit_id,
      job_number: r.job_number, category: b.category,
      bidders_n: kindOf(b.type) === 'award' ? ((b.companies || {}).ids || []).length : null,
    };
  }
  function latestPerCase(recs) {
    const best = new Map();
    for (const r of recs) {
      const k = caseKey(r);
      if (!best.has(k) || r.date > best.get(k).date) best.set(k, r);
    }
    return [...best.values()].sort((a, b) => b.date - a.date);
  }
  const qs = p => new URLSearchParams(Object.entries(p || {})).toString();

  /* ------------------------------------------------ 預建資料庫（GitHub Actions 每幾小時更新，放在 data/）
   * 影片相關關鍵字的公告索引＋案件詳細資料。查得到就直接用，查不到才現場向 pcc-api 要。 */
  const LDB = (() => {
    let p = null;
    const base = (typeof location !== 'undefined' && /^(localhost|127\.0\.0\.1)$/.test(location.hostname) && /[?&]localdb/.test(location.search))
      ? new URL('data/', location.href).href
      : 'https://raw.githubusercontent.com/whirework-cmd/tender/data/';
    const shards = new Map(), packs = new Map();
    // 壓縮檔：內容沒變（雜湊相同）就用瀏覽器裡存的，有變才下載
    function pack(meta, name) {
      const h = (meta.pub || {})[name];
      if (!h || typeof DecompressionStream === 'undefined') return Promise.resolve(null);
      if (!packs.has(name)) packs.set(name, (async () => {
        const key = 'ldb/' + name, c = await cacheRead(key);
        if (c && c.data && c.data.h === h) return c.data.d;
        const r = await fetch(base + 'pub/' + name + '.json.gz?h=' + h);
        if (!r.ok) return null;
        const d = await new Response(r.body.pipeThrough(new DecompressionStream('gzip'))).json();
        await cacheWrite(key, {h, d}, true);
        return d;
      })().catch(() => null));
      return packs.get(name);
    }
    function load() {
      if (!p) p = (async () => {
        try {
          const mr = await fetch(base + 'meta.json', {cache: 'no-cache'});
          if (!mr.ok) return null;
          const meta = await mr.json();
          const [nw, old] = await Promise.all([pack(meta, 'index-new'), pack(meta, 'index-old')]);
          let rows;
          if (nw && old) rows = nw.concat(old);
          else {
            const ir = await fetch(base + 'index.json?v=' + encodeURIComponent(meta.updated));
            if (!ir.ok) return null;
            rows = (await ir.json()).rows || [];
          }
          const recs = rows.map(r => ({date: r[0], filename: r[1], unit_id: r[2], job_number: r[3], unit_name: r[6],
            brief: {type: r[4], title: r[5], category: r[7] || undefined, companies: {ids: r[8] || [], names: r[9] || []}}}));
          const latest = new Map();
          for (const r of recs) { const k = r.unit_id + '|' + r.job_number; if (r.date > (latest.get(k) || 0)) latest.set(k, r.date); }
          return {meta, recs, latest};
        } catch (e) { return null; }
      })();
      return p;
    }
    async function hex2(s) {
      const b = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(s));
      return new Uint8Array(b)[0].toString(16).padStart(2, '0');
    }
    async function getCase(uid, job) {
      const db = await load();
      if (!db || !(typeof crypto !== 'undefined' && crypto.subtle)) return null;
      const k = uid + '|' + job, lat = db.latest.get(k);
      if (!lat) return null;
      const fresh = x => x && x.records && x.records.length && Math.max(...x.records.map(r => +r.date)) >= lat;
      const rec = await pack(db.meta, 'recent');
      if (rec && fresh(rec[k])) return rec[k];
      const s = await hex2(k);
      const sp = await pack(db.meta, 'case/' + s);
      if (sp) return fresh(sp[k]) ? sp[k] : null;
      if (!shards.has(s)) shards.set(s, fetch(base + 'case/' + s + '.json?v=' + encodeURIComponent(db.meta.updated))
        .then(r => (r.ok ? r.json() : {})).catch(() => ({})));
      const d = (await shards.get(s))[k];
      if (!d || !d.records || !d.records.length) return null;
      if (Math.max(...d.records.map(r => +r.date)) < lat) return null;   // 之後又有新公告 → 現場抓最新的
      return d;
    }
    // 關鍵字被資料庫涵蓋才用本機結果（標題含收錄關鍵字的公告全都在索引裡）
    async function search(query, maxPages, since) {
      const db = await load();
      if (!db) return null;
      const words = String(query || '').trim().split(/\s+/).filter(Boolean);
      if (!words.length) return null;
      let cov = null;
      for (const w of words) for (const [k, d] of Object.entries(db.meta.keywords || {}))
        if (w.includes(k) && (cov === null || d < cov)) cov = d;
      if (cov === null) return null;
      let out = db.recs.filter(r => words.every(w => (r.brief.title || '').includes(w)));
      const sinceI = since ? +ymdStr(since) : 0, floor = db.meta.floor || 0, enough = out.length >= maxPages * 100;
      if (cov && !(sinceI && sinceI >= cov) && !enough) return null;
      if (sinceI && sinceI < floor && !enough) return null;
      if (since) out = out.filter(r => ymd(r.date) >= since);
      return out;
    }
    return {load, getCase, search};
  })();

  /* ------------------------------------------------ 每次查詢一個執行環境 */
  function createRun(opts) {
    const signal = opts.signal, partial = [];
    const progress = m => { try { opts.onProgress && opts.onProgress(m); } catch (e) {} };
    const TODAY = today();

    async function get(path, params, ttl = 3600, permIf = null) {
      let url = `${API}/${path}`;
      if (params) url += '?' + qs(params);
      if (ttl !== 0) {
        const c = await cacheRead(url);
        if (c && (ttl == null || c.perm || Date.now() - c.t < ttl * 1000)) return c.data;
      }
      if (signal && signal.aborted) throw abortErr();
      if (cooldownLeft()) throw cdErr(cooldownLeft());
      if (INFLIGHT.has(url)) return INFLIGHT.get(url);
      const p = (async () => {
        if (PAGE_LABEL[path]) {
          const pg = (params || {}).page;
          progress(PAGE_LABEL[path] + (pg ? `（第 ${pg} 頁）` : '') + '…');
        }
        let last = null, netFails = 0;
        for (let i = 0; i < 4; i++) {
          if (cooldownLeft()) throw cdErr(cooldownLeft());
          await throttle(signal);
          try {
            const tok = getToken();
            const r = await fetch(url, tok ? {signal, headers: {Authorization: 'Bearer ' + tok}} : {signal});
            if ((r.status === 401 || r.status === 403) && tok)
              throw Object.assign(new Error('API 金鑰無效或過期，請到頁面最下方重新設定，或清除金鑰改用訪客身分。'), {fatal: true});
            if (r.status === 429) { startCooldown(); throw cdErr(cooldownLeft()); }
            if (!r.ok) throw new Error('HTTP ' + r.status);
            const data = await r.json();
            await cacheWrite(url, data, !!(permIf && permIf(data)));
            rateFeedback(false);
            return data;
          } catch (e) {
            if (e.name === 'AbortError' || e.fatal) throw e;
            last = e;
            // 被限流時 429 回應沒有 CORS 標頭，瀏覽器只看到 TypeError（Failed to fetch）
            if (e instanceof TypeError) {
              if (typeof navigator !== 'undefined' && navigator.onLine === false)
                throw Object.assign(new Error('網路沒有連線，請連上網路後再查。'), {fatal: true});
              if (++netFails >= 2) { startCooldown(); throw cdErr(cooldownLeft()); }
              rateFeedback(true);
              progress('連線失敗，3 秒後再試一次…');
              await sleep(3000, signal);
            } else {
              await sleep(2000 * (i + 1), signal);
            }
          }
        }
        throw new Error(`API 失敗：${url}：${last && last.message}`);
      })();
      INFLIGHT.set(url, p);
      try { return await p; } finally { INFLIGHT.delete(url); }
    }

    async function pmap(fn, items, workers = WORKERS, label = '分析案件') {
      workers = Math.min(workers, WORKERS);
      items = [...items];
      const n = items.length, out = new Array(n);
      let next = 0, done = 0;
      if (n > 1) progress(`${label} 0/${n}`);
      // 案件清單：先同時把資料庫檔案下載好（不經過 pcc-api，不受限流影響）
      const ids = items.map(x => Array.isArray(x) ? x : x && x.unit_id && x.job_number ? [x.unit_id, x.job_number] : null).filter(Boolean);
      if (ids.length > 1) await Promise.all(ids.map(([u, j]) => LDB.getCase(u, j).catch(() => null)));
      async function worker() {
        while (next < n) {
          const i = next++;
          out[i] = await fn(items[i]);
          done++;
          if (n > 1 && (done === n || done % Math.max(1, Math.floor(n / 40)) === 0)) progress(`${label} ${done}/${n}`);
        }
      }
      await Promise.all(Array.from({length: Math.min(workers, n)}, worker));
      return out;
    }

    /* ---------- 搜尋 */
    async function searchRaw(query, maxPages = 3, since = null) {
      const loc = await LDB.search(query, maxPages, since);
      if (loc) return loc;
      let out = [];
      for (let page = 1; page <= maxPages; page++) {
        let d;
        try { d = await get('searchbytitle', {query, page}, 3600); }
        catch (e) {
          if (e.name === 'AbortError' || e.fatal || page === 1) throw e;
          partial.push(`「${query}」只掃到第 ${page - 1} 頁（資料來源限流）`);
          break;
        }
        const recs = d.records || [];
        out.push(...recs);
        if (!recs.length || page >= (d.total_pages || 1)) break;
        if (since && ymd(recs[recs.length - 1].date) < since) break;
      }
      if (since) out = out.filter(r => ymd(r.date) >= since);
      return out;
    }
    async function searchMulti(q, maxPages = 3, since = null, unit = null) {
      const [ors, excl] = splitTerms(q);
      const seen = new Set(), out = [];
      for (const term of (ors.length ? ors : [''])) {
        for (const r of await searchRaw(term, maxPages, since)) {
          if (unit && !String(r.unit_id || '').startsWith(unit)) continue;
          if (!titleMatch((r.brief || {}).title, ors, excl)) continue;
          const k = r.unit_id + '\u0000' + r.job_number + '\u0000' + r.filename;
          if (seen.has(k)) continue;
          seen.add(k);
          out.push(r);
        }
      }
      out.sort((a, b) => b.date - a.date);
      return out;
    }

    /* ---------- 單案 */
    function parseCase(d, unitId, job) {
      const recs = [...(d.records || [])].sort((x, y) => x.date - y.date || (String(x.filename || '') < String(y.filename || '') ? -1 : String(x.filename || '') > String(y.filename || '') ? 1 : 0));
      if (!recs.length) return null;
      const last = recs[recs.length - 1];
      const c = {
        title: last.brief.title,
        unit_name: d.unit_name || last.unit_name,
        unit_id: unitId || last.unit_id,
        job_number: job || last.job_number,
        events: recs.map(r => ({date: r.date, type: r.brief.type})),
      };
      c.view_url = VIEW + '?' + qs({unit_id: c.unit_id, job_number: c.job_number});
      c.official_url = null;
      for (const r of [...recs].reverse()) {
        const u = String((r.detail || {}).url || '');
        if (u.startsWith('http')) { c.official_url = r.detail.url; break; }
      }
      const kinds = recs.map(r => kindOf(r.brief.type));
      c.failed_times = new Set(recs.filter((r, i) => kinds[i] === 'failed').map(r => r.date)).size;
      const tenders = recs.filter((r, i) => kinds[i] === 'tender');
      const awards = recs.filter((r, i) => kinds[i] === 'award');
      const first = (det, ...names) => { for (const n of names) if (n in det && det[n] != null && det[n] !== '') return det[n]; return null; };
      const detAll = {};
      for (const r of recs) Object.assign(detAll, r.detail || {});
      c.budget = money(first(detAll, '採購資料:預算金額', '已公告資料:預算金額'));
      c.category = first(detAll, '採購資料:標的分類', '已公告資料:標的分類');
      const loc = Object.entries(detAll).filter(([k]) => k.endsWith('履約地點')).map(([, v]) => v);
      c.location = loc.length ? loc[0] : null;
      if (tenders.length) {
        const td = tenders[tenders.length - 1].detail || {};
        c.tender_info = {
          '招標方式': first(td, '招標資料:招標方式'),
          '決標方式': first(td, '招標資料:決標方式'),
          '訂有底價': first(td, '招標資料:是否訂有底價'),
          '價格納入評選': first(td, '招標資料:價格是否納入評選'),
          '截止投標': rocToIso(first(td, '領投開標:截止投標')),
          '開標時間': rocToIso(first(td, '領投開標:開標時間')),
          '押標金': first(td, '領投開標:是否須繳納押標金'),
          '電子投標': first(td, '領投開標:是否提供電子投標'),
          '收受投標文件地點': first(td, '領投開標:收受投標文件地點'),
          '後續擴充': first(td, '其他:是否訂有後續擴充', '採購資料:是否訂有後續擴充'),
          '廠商資格': ((first(td, '其他:廠商資格摘要') || '').slice(0, 300)) || null,
        };
        c.deadline = (c.tender_info['截止投標'] || '').slice(0, 10) || null;
      }
      if (awards.length) {
        const ad = awards[awards.length - 1].detail || {};
        const aw = {
          '決標日期': rocToIso(first(ad, '決標資料:決標日期')),
          '總決標金額': money(first(ad, '決標資料:總決標金額')),
          '底價': money((Object.entries(ad).find(([k]) => k.includes('底價金額')) || [])[1] ?? null),
        };
        const bidders = new Map(), losers = new Map(), winsOrig = new Map();
        for (const [k, v] of Object.entries(ad)) {
          let m = k.match(/^投標廠商:投標廠商(\d+):(.+)$/);
          if (m) { const n = +m[1]; if (!bidders.has(n)) bidders.set(n, {}); bidders.get(n)[m[2]] = v; }
          m = k.match(/^決標品項:第\d+品項:未得標廠商(\d+):(.+)$/);
          if (m) { if (!losers.has(m[1])) losers.set(m[1], {}); losers.get(m[1])[m[2]] = v; }
          m = k.match(/^決標品項:第\d+品項:得標廠商(\d+):(.+)$/);
          if (m) { if (!winsOrig.has(m[1])) winsOrig.set(m[1], {}); winsOrig.get(m[1])[m[2]] = v; }
        }
        const loserBy = {}, winBy = {};
        for (const x of losers.values()) loserBy[x['未得標廠商']] = x;
        for (const x of winsOrig.values()) winBy[x['得標廠商']] = x;
        const blist = [];
        for (const n of [...bidders.keys()].sort((a, b) => a - b)) {
          const b = bidders.get(n), name = b['廠商名稱'], won = b['是否得標'] === '是';
          const cm = (b['廠商地址'] || '').match(/\d{3}\s*(\S{2}[市縣])/);
          const row = {name, id: b['廠商代碼'], won, city: cm ? cm[1] : null};
          if (won) {
            row.award = money(b['決標金額']);
            row.bid = money((winBy[name] || {})['得標廠商原始投標金額']);
          } else {
            const lo = loserBy[name] || {};
            row.bid = money(lo['標價金額']);
            row.qualified = lo['是否合格'];
            row.lose_reason = lo['未得標原因'];
          }
          blist.push(row);
        }
        aw.bidders = blist;
        aw.bidders_n = money(first(ad, '投標廠商:投標廠商家數')) || blist.length;
        aw.winners = blist.filter(b => b.won).map(b => b.name);
        if (c.budget && aw['總決標金額']) aw.award_ratio = round(aw['總決標金額'] / c.budget, 4);
        if (c.budget && aw['底價']) aw.reserve_ratio = round(aw['底價'] / c.budget, 4);
        c.award = aw;
      }
      const k = kinds[kinds.length - 1];
      if (k === 'award') c.status = '已決標';
      else if (k === 'failed') c.status = '無法決標（流標/廢標）';
      else if (k === 'tender') c.status = (c.deadline && c.deadline >= iso(TODAY)) ? '招標中' : '已截標、尚未決標';
      else c.status = last.brief.type;
      return c;
    }
    async function getCase(unitId, job) {
      // 已決標、無法決標的案子內容不會再變 → 永久暫存
      const final = d => { const rs = d.records || []; if (!rs.length) return false;
        const last = rs.reduce((m, r) => (r.date > m.date || (r.date === m.date && String(r.filename || '') > String(m.filename || '')) ? r : m), rs[0]);
        const k = kindOf((last.brief || {}).type); return k === 'award' || k === 'failed'; };
      try {
        const loc = await LDB.getCase(unitId, job);
        if (loc) return parseCase(loc, unitId, job);
      } catch (e) {}
      try { return parseCase(await get('tender', {unit_id: unitId, job_number: job}, 3 * 3600, final), unitId, job); }
      catch (e) { if (e.name === 'AbortError' || e.fatal) throw e; return {unit_id: unitId, job_number: job, error: e.message}; }
    }
    async function caseHistory(c, maxRounds = 8) {
      const core = coreTitle(c.title);
      if (!core) return [];
      const qsl = [core.slice(0, 30)];
      if ([...core].length > 12) qsl.push(core.slice(0, 12));
      let recs = [];
      for (const q of qsl) {
        try { recs = await searchRaw(q, 3); } catch (e) { if (e.name === 'AbortError' || e.fatal) throw e; recs = []; }
        recs = recs.filter(r => r.unit_id === c.unit_id && sameTitle(r.brief.title, c.title));
        if (recs.length) break;
      }
      const jobs = latestPerCase(recs).filter(r => r.job_number !== c.job_number).map(r => [r.unit_id, r.job_number]).slice(0, maxRounds);
      const rounds = [];
      for (const x of await pmap(j => getCase(...j), jobs)) {
        if (!x || x.error) continue;
        const aw = x.award || {};
        rounds.push({
          year: String(x.events[0].date).slice(0, 4), title: x.title, job_number: x.job_number,
          first_notice_month: String(x.events[0].date).slice(0, 6), status: x.status, budget: x.budget ?? null,
          award: aw['總決標金額'] ?? null, reserve: aw['底價'] ?? null, award_ratio: aw.award_ratio ?? null,
          bidders_n: aw.bidders_n ?? null, winners: aw.winners ?? null,
          bidders: (aw.bidders || []).map(b => ({name: b.name, bid: b.bid ?? null, won: b.won, lose_reason: b.lose_reason ?? null})),
          failed_times: x.failed_times,
        });
      }
      rounds.sort((a, b) => (a.first_notice_month < b.first_notice_month ? 1 : a.first_notice_month > b.first_notice_month ? -1 : 0));
      return rounds;
    }
    function historySummary(rounds) {
      const done = rounds.filter(r => r.winners && r.winners.length);
      if (!done.length) return null;
      const ws = done.map(r => r.winners.join(', '));
      let streak = 1;
      for (const w of ws.slice(1)) { if (w === ws[0]) streak++; else break; }
      const bn = done.map(r => r.bidders_n).filter(Boolean);
      const ratios = done.map(r => r.award_ratio).filter(Boolean);
      const months = rounds.map(r => +r.first_notice_month.slice(4));
      const wc = new Counter(); ws.forEach(w => wc.add(w));
      const mc = new Counter(); months.forEach(m => mc.add(m));
      return {
        rounds: rounds.length, latest_winner: ws[0], latest_winner_streak: streak,
        winner_counts: wc.mostCommon(), avg_bidders: bn.length ? r1(mean(bn)) : null,
        sole_bid_rounds: `${bn.filter(b => b === 1).length}/${bn.length}`,
        median_award_ratio: pct(ratios, 0.5),
        usual_notice_month: months.length ? mc.mostCommon(1)[0][0] : null,
      };
    }

    /* ---------- 指令 */
    async function cmdSearch(a) {
      let since = a.days ? addDays(TODAY, -a.days) : null;
      if (a.year) since = D(a.year, 1, 1);
      let recs = await searchMulti(a.q, a.pages, since, a.unit_f);
      if (a.year) recs = recs.filter(r => String(r.date).startsWith(String(a.year)));
      let cases = latestPerCase(recs);
      let kind = a.kind;
      if (a.open) {
        kind = 'tender';
        const cutoff = +ymdStr(addDays(TODAY, -75));
        cases = cases.filter(r => r.date >= cutoff);
      }
      if (kind) cases = cases.filter(r => kindOf(r.brief.type) === kind);
      const total = cases.length;
      let rows = cases.slice(0, a.limit * (a.open || a.budget_min || a.budget_max ? 4 : 1)).map(briefRow);
      if (a.detail || a.open || a.budget_min || a.budget_max) {
        const dets = await pmap(r => getCase(r.unit_id, r.job_number), rows);
        rows.forEach((r, i) => {
          const c = dets[i];
          if (c && !c.error) {
            Object.assign(r, {budget: c.budget ?? null, deadline: c.deadline ?? null, status: c.status ?? null,
              location: c.location ?? null, failed_times: c.failed_times ?? null});
            if (c.award) { r.winners = c.award.winners; r.award = c.award['總決標金額']; }
          }
        });
        if (a.open) rows = rows.filter(r => r.status === '招標中');
        if (a.budget_min) rows = rows.filter(r => (r.budget || 0) >= a.budget_min);
        if (a.budget_max) rows = rows.filter(r => r.budget && r.budget <= a.budget_max);
      }
      return {query: a.q, matched_cases_in_scanned_pages: total, shown: rows.slice(0, a.limit).length,
        note: 'scanned_pages 每頁 100 則公告；要找更舊的用 --pages 加大', results: rows.slice(0, a.limit)};
    }
    async function cmdNew(a) {
      const [ors, excl] = splitTerms(a.q || '');
      let rows = []; const seen = new Set();
      for (let i = 0; i < a.days; i++) {
        const day = addDays(TODAY, -i);
        let d;
        try { d = await get('listbydate', {date: ymdStr(day)}, i < 2 ? 3600 : null); }
        catch (e) {
          if (e.name === 'AbortError' || e.fatal) throw e;
          partial.push(`${iso(day).slice(5).replace('-', '/')} 的公告沒抓到（${e.message.slice(0, 60)}）`);
          continue;
        }
        for (const r of d.records || []) {
          const b = r.brief || {}, t = b.type || '';
          if (kindOf(t) !== 'tender' || t.includes('更正')) continue;
          if (!titleMatch(b.title, ors, excl)) continue;
          const k = caseKey(r);
          if (seen.has(k)) continue;
          seen.add(k);
          rows.push(briefRow(r));
        }
      }
      rows.sort((x, y) => y.date - x.date);
      rows = rows.slice(0, a.limit);
      const dets = await pmap(r => getCase(r.unit_id, r.job_number), rows);
      rows.forEach((r, i) => {
        const c = dets[i];
        if (c && !c.error) Object.assign(r, {budget: c.budget ?? null, deadline: c.deadline ?? null,
          location: c.location ?? null, failed_times: c.failed_times ?? null});
      });
      return {query: a.q, days: a.days, count: rows.length, results: rows};
    }
    async function cmdCase(a) {
      const c = await getCase(a.unit, a.job);
      if (!c || c.error) return c || {error: '查無此案'};
      if (!a.no_history) {
        const rounds = await caseHistory(c);
        c.history = {summary: historySummary(rounds), rounds};
      }
      return c;
    }
    async function peersFromMarket(q, years = 3, sample = 60, region = null) {
      const since = D(TODAY.getFullYear() - years, TODAY.getMonth() + 1, 1);
      const [ors, excl] = splitTerms(q);
      const perTerm = Math.max(10, Math.floor(sample / Math.max(1, ors.length)) + 5);
      async function scan(term) {
        const got = [];
        for (let page = 1; page <= 10; page++) {
          let d;
          try { d = await get('searchbytitle', {query: term, page}, 3600); }
          catch (e) {
            if (e.name === 'AbortError' || e.fatal) throw e;
            partial.push(`同類案「${term}」只掃到第 ${page - 1} 頁（資料來源限流）`);
            break;
          }
          const rs = d.records || [];
          for (const r of rs)
            if (ymd(r.date) >= since && kindOf(r.brief.type) === 'award' && titleMatch(r.brief.title, ors, excl)) got.push(r);
          if (new Set(got.map(caseKey)).size >= perTerm || !rs.length || ymd(rs[rs.length - 1].date) < since
            || page >= (d.total_pages || 1)) break;
        }
        return got;
      }
      const recs = (await pmap(scan, ors.length ? ors : [q], 1, '掃描關鍵字')).flat();
      const awards = latestPerCase(recs).slice(0, sample);
      let cases = (await pmap(r => getCase(r.unit_id, r.job_number), awards)).filter(c => c && !c.error && c.award);
      if (region) cases = cases.filter(c => (c.location || '').includes(region) || (c.unit_name || '').includes(region));
      return cases;
    }
    async function cmdBidders(a) {
      const c = await getCase(a.unit, a.job);
      if (!c || c.error) return c || {error: '查無此案'};
      const rounds = await caseHistory(c);
      const score = new Map();
      const S = n => { if (!score.has(n)) score.set(n, {score: 0, history_bids: 0, history_wins: 0, peer_bids: 0, peer_wins: 0, bids_list: [], city: null}); return score.get(n); };
      for (const r of rounds) for (const b of r.bidders || []) {
        const s = S(b.name);
        s.history_bids++; s.score += 3;
        if (b.won) { s.history_wins++; s.score += 2; }
        if (b.bid && r.budget) s.bids_list.push(b.bid / r.budget);
      }
      let peers = [];
      if (a.q_f) {
        peers = await peersFromMarket(a.q_f, 3, a.sample);
        for (const pc of peers) for (const b of pc.award.bidders) {
          const s = S(b.name);
          s.peer_bids++; s.score += 0.7; s.city = s.city || b.city;
          if (b.won) { s.peer_wins++; s.score += 0.5; }
          if (b.bid && pc.budget) s.bids_list.push(b.bid / pc.budget);
        }
      }
      const ranked = [...score.entries()].sort((x, y) => y[1].score - x[1].score).slice(0, a.limit);
      const res = ranked.map(([name, s]) => {
        const n = s.history_bids + s.peer_bids, w = s.history_wins + s.peer_wins;
        return {name, history_bids: s.history_bids, history_wins: s.history_wins, peer_bids: s.peer_bids,
          peer_wins: s.peer_wins, city: s.city, win_rate_in_sample: n ? round(w / n, 2) : null,
          median_bid_ratio: pct(s.bids_list, 0.5)};
      });
      return {case: c.title, status: c.status,
        basis: `同名案歷年 ${rounds.length} 輪` + (a.q_f ? ` + 「${a.q_f}」近 3 年 ${peers.length} 件同類決標案` : ''),
        note: '依公開決標紀錄推估，不是領標或投標名單；實際投標廠商以決標公告為準。',
        history_summary: historySummary(rounds), likely_bidders: res};
    }
    const tier = n => !n ? null : (n === 1 ? '1家' : (n === 2 ? '2家' : '3家以上'));
    async function cmdPrice(a) {
      const c = a.unit ? await getCase(a.unit, a.job) : null;
      const rounds = c && !c.error ? await caseHistory(c) : [];
      const peers = a.q_f ? await peersFromMarket(a.q_f, a.years, a.sample, a.region) : [];
      const rows = [];
      for (const r of rounds) if (r.award_ratio)
        rows.push(['history', r.bidders_n, r.award_ratio, (r.reserve && r.budget) ? r.reserve / r.budget : null]);
      for (const pc of peers) { const aw = pc.award; if (aw.award_ratio) rows.push(['peer', aw.bidders_n, aw.award_ratio, aw.reserve_ratio ?? null]); }
      const byTier = new Map();
      for (const [, n, ratio] of rows) { const t = tier(n); if (!byTier.has(t)) byTier.set(t, []); byTier.get(t).push(ratio); }
      const tiers = {};
      for (const [t, v] of byTier) if (t) tiers[t] = {n: v.length, p25: pct(v, .25), median: pct(v, .5), p75: pct(v, .75)};
      const allr = rows.map(x => x[2]), reserves = rows.map(x => x[3]).filter(Boolean);
      const budget = c && !c.error ? c.budget : null;
      let bands = null;
      if (allr.length) {
        bands = {'保守（容易得標）': pct(allr, .25), '中間': pct(allr, .5), '積極（利潤較高）': pct(allr, .75)};
        if (budget) for (const k of Object.keys(bands)) bands[k] = {ratio: bands[k], amount: Math.round(budget * bands[k])};
      }
      return {
        case: (c || {}).title ?? null, budget, '決標方式': ((c || {}).tender_info || {})['決標方式'] ?? null,
        sample: {history_rounds: rows.filter(x => x[0] === 'history').length, peer_cases: rows.filter(x => x[0] === 'peer').length},
        award_ratio_by_bidders: tiers,
        reserve_ratio: reserves.length ? {n: reserves.length, p25: pct(reserves, .25), median: pct(reserves, .5), p75: pct(reserves, .75)} : null,
        price_bands: bands,
        history_rounds: rounds.map(r => ({year: r.year, budget: r.budget, reserve: r.reserve, award: r.award, award_ratio: r.award_ratio, bidders_n: r.bidders_n, winners: r.winners})),
        note: 'award_ratio = 決標金額 / 預算。最有利標且固定價格的案子成數接近 100%，比的是企劃不是價格；最低標才需要看底價分布。樣本少於 8 件時只當參考。',
      };
    }

    const CANON = {'艷': '豔', '臺': '台', '羣': '群', '峯': '峰', '裏': '裡', '衆': '眾', '啓': '啟', '綫': '線',
      '双': '雙', '麪': '麵', '鄕': '鄉', '緑': '綠', '銹': '鏽', '滙': '匯', '着': '著'};
    const VARIANTS = Object.assign({}, CANON, Object.fromEntries(Object.entries(CANON).map(([k, v]) => [v, k])));
    const SUFFIXES = ['股份有限公司', '企業有限公司', '有限公司', '工作室', '工作坊', '企業社', '藝術社', '製作社', '公司', '商行', '社', '行'];
    const norm = t => [...(t || '')].map(ch => CANON[ch] || ch).join('');
    function vendorQueries(q) {
      const seen = new Set(), out = [];
      const add = x => { x = x.trim(); if ([...x].length >= 2 && !seen.has(x)) { seen.add(x); out.push(x); } };
      add(q);
      const alt = [...q].map(ch => VARIANTS[ch] || ch).join('');
      add(alt);
      for (const base of [q, alt]) {
        let b = base;
        for (let n = 0; n < 3; n++) for (const suf of SUFFIXES) {
          if (b.endsWith(suf) && b.length - suf.length >= 2) { b = b.slice(0, -suf.length); add(b); break; }
        }
      }
      return out;
    }
    async function resolveVendor(q) {
      q = q.trim();
      if (/^\d{8}$/.test(q)) return [q, null];
      const nq = norm(q);
      for (const term of vendorQueries(q)) {
        const d = await get('searchbycompanyname', {query: term, page: 1}, 86400);
        const nt = norm(term), cnt = new Counter(), names = {};
        for (const r of d.records || []) {
          const cs = r.brief.companies || {}, ids = cs.ids || [], ns = cs.names || [];
          for (let i = 0; i < Math.min(ids.length, ns.length); i++)
            if (norm(ns[i]).includes(nt)) { cnt.add(ids[i]); names[ids[i]] = ns[i]; }
        }
        if (!cnt.size) continue;
        const ranked = [...cnt.keys()].sort((x, y) => ((norm(names[x]) !== nq) - (norm(names[y]) !== nq)) || (cnt.get(y) - cnt.get(x)));
        const cands = ranked.slice(0, 8).map(v => ({id: v, name: names[v], hits: cnt.get(v)}));
        const exact = norm(cands[0].name) === nq;
        if (!exact && term !== q && cands.length > 1 && norm(term) !== nq) return [null, cands];
        return [cands[0].id, cands];
      }
      return [null, []];
    }
    async function companyPages(vid, since) {
      const recs = [];
      for (let page = 1; page < 30; page++) {
        let d;
        try { d = await get('searchbycompanyid', {query: vid, page}, 6 * 3600); }
        catch (e) {
          if (e.name === 'AbortError' || e.fatal || page === 1) throw e;
          partial.push(`只掃到第 ${page - 1} 頁（資料來源限流）`);
          break;
        }
        const rs = d.records || [];
        recs.push(...rs);
        if (!rs.length || page >= (d.total_pages || 1) || ymd(rs[rs.length - 1].date) < since) break;
      }
      return recs;
    }
    async function vendorAwardCases(vid, years, limit) {
      const since = D(TODAY.getFullYear() - years, TODAY.getMonth() + 1, 1);
      const recs = (await companyPages(vid, since)).filter(r => ymd(r.date) >= since && kindOf(r.brief.type) === 'award');
      const awards = latestPerCase(recs);
      const cases = (await pmap(r => getCase(r.unit_id, r.job_number), awards.slice(0, limit))).filter(c => c && !c.error && c.award);
      return [awards.length, cases];
    }
    async function registryName(vid) {
      const url = `https://company.g0v.ronny.tw/api/show/${vid}`;
      try {
        let c = await cacheRead(url), d;
        if (c && Date.now() - c.t < 30 * 86400000) d = c.data;
        else { d = await (await fetch(url, {signal})).json(); await cacheWrite(url, d); }
        const x = d.data || {};
        let name = x['公司名稱'] || x['商業名稱'] || (x['財政部'] || {})['營業人名稱'];
        if (Array.isArray(name)) name = name.length ? name[0] : null;
        const status = x['公司狀況'] || x['現況'];
        return name ? {name, status: status ?? null, address: x['公司所在地'] || x['地址'] || null} : null;
      } catch (e) { return null; }
    }
    async function cmdVendor(a) {
      const [vid, cands] = await resolveVendor(a.name);
      if (!vid) {
        if (cands && cands.length) return {error: '有幾家名稱相近的廠商，請點選正確的那一家（或改用統編查）', query: a.name, candidates: cands};
        return {error: '找不到廠商。政府資料只收有投過標的廠商；可改用統編，或只輸入名稱中的關鍵幾個字', query: a.name};
      }
      const [total, cases] = await vendorAwardCases(vid, a.years, a.limit);
      if (!cases.length) {
        const reg = /^\d{8}$/.test(a.name.trim()) ? await registryName(vid) : null;
        const who = reg ? `${reg.name}（統編 ${vid}）` : `統編 ${vid}`;
        const msg = total ? `${who}近 ${a.years} 年沒有投標紀錄，可以把年數調大再查。`
          : `${who}在政府採購資料裡查不到任何投標或得標紀錄。常見原因：沒投過政府標案、只做 10 萬元以下的小額採購（不必上網公告）、或只當過別家的下包。`;
        return {error: msg, registry: reg, query: a.name};
      }
      let bids = 0, wins = 0, wonAmt = 0, name = null;
      const units = new Counter(), rivals = new Counter(), lostTo = new Counter(), beat = new Counter();
      const ratios = [], recent = [], byYear = new Map();
      for (const c of cases) {
        const aw = c.award, me = aw.bidders.find(b => b.id === vid);
        if (!me) continue;
        name = name || me.name;
        bids++;
        const y = String(c.events[c.events.length - 1].date).slice(0, 4);
        if (!byYear.has(y)) byYear.set(y, [0, 0, 0]);
        const by = byYear.get(y);
        by[0]++;
        units.add(c.unit_name);
        const others = aw.bidders.filter(b => b.id !== vid);
        others.forEach(o => rivals.add(o.name));
        if (me.won) {
          wins++; by[1]++;
          const amt = me.award || aw['總決標金額'] || 0;
          wonAmt += amt; by[2] += amt;
          if (aw.award_ratio) ratios.push(aw.award_ratio);
          others.forEach(o => beat.add(o.name));
        } else aw.winners.forEach(w => lostTo.add(w));
        if (recent.length < a.show) recent.push({date: c.events[c.events.length - 1].date, title: c.title, unit: c.unit_name,
          unit_id: c.unit_id, job_number: c.job_number, budget: c.budget ?? null, won: me.won, my_bid: me.bid ?? null,
          award: aw['總決標金額'] ?? null, winners: aw.winners, bidders_n: aw.bidders_n ?? null, lose_reason: me.lose_reason ?? null});
      }
      const byYearOut = {};
      for (const y of [...byYear.keys()].sort()) { const v = byYear.get(y); byYearOut[y] = {bids: v[0], wins: v[1], won_amount: v[2]}; }
      return {
        vendor: name || (cands && cands.length ? cands[0].name : vid), id: vid, candidates: cands,
        period: `近 ${a.years} 年`, award_notices_total: total, analyzed: bids,
        bids, wins, win_rate: bids ? round(wins / bids, 3) : null, won_amount: wonAmt,
        median_award_ratio_when_won: pct(ratios, .5), by_year: byYearOut,
        top_units: units.mostCommon(10), rivals_most_met: rivals.mostCommon(10),
        lost_to: lostTo.mostCommon(10), beat: beat.mostCommon(10), recent,
        note: total > a.limit ? `只分析最近 ${a.limit} 件決標公告（--limit 可加大）。` : null,
      };
    }
    async function cmdH2H(a) {
      const [va, ca] = await resolveVendor(a.a), [vb, cb] = await resolveVendor(a.b);
      if (!va || !vb) {
        const miss = [[a.a, va], [a.b, vb]].filter(([, v]) => !v).map(([x]) => x);
        return {error: '找不到廠商：' + miss.join('、') + '（可改用統編，或只輸入名稱中的關鍵幾個字）',
          candidates: [...(!va ? (ca || []) : []), ...(!vb ? (cb || []) : [])]};
      }
      const since = D(TODAY.getFullYear() - a.years, TODAY.getMonth() + 1, 1);
      const both = (await companyPages(va, since)).filter(r => ymd(r.date) >= since && kindOf(r.brief.type) === 'award'
        && ((r.brief.companies || {}).ids || []).includes(vb));
      const cases = (await pmap(r => getCase(r.unit_id, r.job_number), latestPerCase(both))).filter(c => c && c.award);
      const rows = [], tally = new Counter();
      for (const c of cases) {
        const bs = {}; c.award.bidders.forEach(b => { bs[b.id] = b; });
        const A = bs[va], B = bs[vb];
        if (!A || !B) continue;
        const res = A.won ? 'A' : (B.won ? 'B' : '都沒得標');
        tally.add(res);
        rows.push({date: c.events[c.events.length - 1].date, title: c.title, unit: c.unit_name, unit_id: c.unit_id,
          job_number: c.job_number, budget: c.budget ?? null, A_bid: A.bid ?? null, B_bid: B.bid ?? null,
          result: res, winners: c.award.winners, bidders_n: c.award.bidders_n ?? null});
      }
      return {A: a.a, A_id: va, B: a.b, B_id: vb, period: `近 ${a.years} 年`, met: rows.length,
        A_won: tally.get('A'), B_won: tally.get('B'), neither: tally.get('都沒得標'), cases: rows};
    }

    const loadUnits = () => get('unit', {id: 'x'}, 7 * 86400);
    async function resolveUnit(q) {
      if (/^[\dA-Z]+(\.[\dA-Z]+)*$/.test(q)) return [q, (await loadUnits())[q] ?? null];
      const units = await loadUnits(), qq = q.replace(/臺/g, '台');
      const hits = Object.entries(units).filter(([, v]) => v.replace(/臺/g, '台').includes(qq)).sort((x, y) => x[1].length - y[1].length);
      return hits.length ? hits[0] : [null, null];
    }
    function recurringGroups(recs, minRounds = 3) {
      const groups = new Map();
      for (const r of recs) {
        const k = r.unit_id + '\u0000' + coreTitle(r.brief.title);
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push(r);
      }
      const res = [];
      for (const [k, rs] of groups) {
        const [uid, core] = k.split('\u0000');
        const years = new Set(rs.map(r => String(r.date).slice(0, 4)));
        if (years.size < minRounds || !core) continue;
        const tmonths = new Counter();
        for (const y of [...years].sort().reverse()) {  // 月份平手時，以最近幾年的為準
          const ty = rs.filter(r => String(r.date).slice(0, 4) === y && kindOf(r.brief.type) === 'tender');
          if (ty.length) tmonths.add(Math.min(...ty.map(r => +String(r.date).slice(4, 6))));
        }
        if (!tmonths.size) continue;
        const months = []; for (const [m, n] of tmonths) for (let i = 0; i < n; i++) months.push(m);
        const mode = tmonths.mostCommon(1)[0][0];
        const spread = Math.max(...months.map(m => Math.abs(m - mode)));
        const conf = spread <= 1 && years.size >= 4 ? '高' : (spread <= 2 ? '中' : '低');
        const latest = rs.reduce((m, r) => (r.date > m.date ? r : m), rs[0]);
        const lastDate = ymd(latest.date);
        const tds = rs.filter(r => kindOf(r.brief.type) === 'tender').map(r => ymd(r.date));
        const lastTender = tds.length ? new Date(Math.max(...tds)) : lastDate;
        let nxt = D(TODAY.getFullYear(), mode, 1);
        if (nxt < D(TODAY.getFullYear(), TODAY.getMonth() + 1, 1)) nxt = D(TODAY.getFullYear() + 1, mode, 1);
        if (daysBetween(TODAY, lastTender) < 300) {
          let cand = D(lastTender.getFullYear() + 1, mode, 1);
          if (daysBetween(cand, lastTender) < 200) cand = D(lastTender.getFullYear() + 1, lastTender.getMonth() + 1, 1);
          if (cand > nxt) nxt = cand;
        }
        const posted = kindOf(latest.brief.type) === 'tender' && daysBetween(TODAY, lastDate) < 60;
        res.push({title: latest.brief.title, unit_name: latest.unit_name, unit_id: uid, rounds: years.size,
          years: [...years].sort(), usual_tender_month: mode, next_estimate: posted ? '已上網' : ym(nxt),
          confidence: conf, latest_job_number: latest.job_number, latest_notice: latest.brief.type,
          _award_recs: rs.filter(r => kindOf(r.brief.type) === 'award')});
      }
      return res;
    }
    async function attachLastWinner(groups, cap = 25) {
      const todo = groups.filter(g => g._award_recs.length).slice(0, cap);
      const lasts = todo.map(g => g._award_recs.reduce((m, r) => (r.date > m.date ? r : m), g._award_recs[0]));
      const cases = await pmap(r => getCase(r.unit_id, r.job_number), lasts);
      todo.forEach((g, i) => {
        const c = cases[i];
        if (c && c.award) { g.last_winner = c.award.winners; g.last_award = c.award['總決標金額']; g.last_bidders_n = c.award.bidders_n; }
      });
      for (const g of groups) {
        const bn = g._award_recs.map(r => ((r.brief.companies || {}).ids || []).length);
        g.avg_bidders = bn.length ? r1(mean(bn)) : null;
        delete g._award_recs;
      }
    }
    const cmpEst = (x, y) => ((x.next_estimate === '已上網') - (y.next_estimate === '已上網')) || (x.next_estimate < y.next_estimate ? -1 : x.next_estimate > y.next_estimate ? 1 : 0);
    async function cmdUnit(a) {
      let [uid, uname] = await resolveUnit(a.unit);
      if (!uid) return {error: '找不到機關', query: a.unit};
      const since = D(TODAY.getFullYear() - a.years, 1, 1);
      let recs = [];
      for (let page = 1; page <= a.pages; page++) {
        let d;
        try { d = await get('listbyunit', {unit_id: uid, page}, 6 * 3600); }
        catch (e) {
          if (e.name === 'AbortError' || e.fatal || page === 1) throw e;
          partial.push(`只掃到第 ${page - 1} 頁（資料來源限流）`);
          break;
        }
        const rs = d.records || [];
        uname = uname || d.unit_name;
        recs.push(...rs);
        if (!rs.length || page >= (d.total_page || 1) || ymd(rs[rs.length - 1].date) < since) break;
      }
      recs = recs.filter(r => ymd(r.date) >= since);
      if (a.q_f) { const [ors, excl] = splitTerms(a.q_f); recs = recs.filter(r => titleMatch(r.brief.title, ors, excl)); }
      const cases = latestPerCase(recs);
      const kinds = new Counter(); cases.forEach(r => kinds.add(kindOf(r.brief.type)));
      const awards = cases.filter(r => kindOf(r.brief.type) === 'award');
      const bn = awards.map(r => ((r.brief.companies || {}).ids || []).length);
      const tm = new Counter();
      recs.forEach(r => { if (kindOf(r.brief.type) === 'tender' && !(r.brief.type || '').includes('更正')) tm.add(+String(r.date).slice(4, 6)); });
      const dets = (await pmap(r => getCase(r.unit_id, r.job_number), awards.slice(0, a.limit))).filter(c => c && c.award);
      const vend = new Counter(), vendAmt = new Counter(), ratios = [], reserve = [];
      for (const c of dets) {
        for (const w of c.award.winners) { vend.add(w); vendAmt.add(w, c.award['總決標金額'] || 0); }
        if (c.award.award_ratio) ratios.push(c.award.award_ratio);
        if (c.award.reserve_ratio) reserve.push(c.award.reserve_ratio);
      }
      const share = vend.size ? round(vend.mostCommon(5).reduce((s, [, n]) => s + n, 0) / vend.total(), 3) : null;
      const groups = recurringGroups(recs).sort(cmpEst);
      await attachLastWinner(groups.slice(0, 15));
      const af = kinds.get('award') + kinds.get('failed');
      const tmo = {}; [...tm.keys()].sort((x, y) => x - y).forEach(m => { tmo[m] = tm.get(m); });
      return {
        unit: uname, unit_id: uid, filter: a.q_f || null, period: `${since.getFullYear()} 年起`,
        cases: cases.length, by_status: Object.fromEntries(kinds),
        fail_rate: af ? round(kinds.get('failed') / af, 3) : null,
        avg_bidders: bn.length ? r1(mean(bn)) : null,
        sole_bid_rate: bn.length ? round(bn.filter(b => b === 1).length / bn.length, 3) : null,
        tender_month_distribution: tmo,
        top_vendors_by_wins: vend.mostCommon(10).map(([n, c]) => ({name: n, wins: c, amount: vendAmt.get(n)})),
        top5_share_of_wins: share, median_award_ratio: pct(ratios, .5), median_reserve_ratio: pct(reserve, .5),
        analyzed_awards: dets.length, recurring_cases: groups.slice(0, 15),
        note: 'recurring_cases 的 next_estimate 是依歷年招標月份推估，不是官方預告。',
      };
    }
    async function cmdMarket(a) {
      const since = D(TODAY.getFullYear() - a.years + 1, 1, 1);
      const cases = latestPerCase(await searchMulti(a.q, a.pages, since, a.unit_f));
      const per = new Map();
      for (const r of cases) {
        const y = String(r.date).slice(0, 4), k = kindOf(r.brief.type);
        if (!per.has(y)) per.set(y, {cases: 0, award: 0, failed: 0, bn: []});
        const v = per.get(y);
        v.cases++;
        if (k === 'award') { v.award++; v.bn.push(((r.brief.companies || {}).ids || []).length); }
        else if (k === 'failed') v.failed++;
      }
      const years = {};
      for (const y of [...per.keys()].sort()) {
        const v = per.get(y);
        years[y] = {cases: v.cases, awarded: v.award, failed: v.failed, avg_bidders: v.bn.length ? r1(mean(v.bn)) : null,
          sole_bid_rate: v.bn.length ? round(v.bn.filter(b => b === 1).length / v.bn.length, 3) : null};
      }
      const md = ymdStr(TODAY).slice(4);
      const ytd = y => cases.filter(r => String(r.date).slice(0, 4) === String(y) && String(r.date).slice(4) <= md && kindOf(r.brief.type) === 'award').length;
      const awards = cases.filter(r => kindOf(r.brief.type) === 'award').slice(0, a.sample);
      const dets = (await pmap(r => getCase(r.unit_id, r.job_number), awards)).filter(c => c && c.award);
      const byTier = new Map(), amts = [], winners = new Counter();
      for (const c of dets) {
        const aw = c.award;
        if (aw.award_ratio) { const t = tier(aw.bidders_n); if (!byTier.has(t)) byTier.set(t, []); byTier.get(t).push(aw.award_ratio); }
        if (aw['總決標金額']) amts.push(aw['總決標金額']);
        aw.winners.forEach(w => winners.add(w));
      }
      const tiers = {};
      for (const [t, v] of byTier) if (t) tiers[t] = {n: v.length, median: pct(v, .5), p25: pct(v, .25), p75: pct(v, .75)};
      const Y = TODAY.getFullYear();
      return {
        query: a.q, years, ytd_awards: {[Y]: ytd(Y), [Y - 1]: ytd(Y - 1)}, sample_awards: dets.length,
        award_amount: amts.length ? {p25: pct(amts, .25), median: pct(amts, .5), p75: pct(amts, .75)} : null,
        award_ratio_by_bidders: tiers, top_winners_in_sample: winners.mostCommon(15),
        note: `件數來自標題關鍵字掃描（最多 ${a.pages * 100} 則公告/每個關鍵字），金額與成數來自最近 ${a.sample} 件決標案。`,
      };
    }
    async function cmdRetender(a) {
      const since = D(TODAY.getFullYear() - 6, 1, 1);
      const recs = await searchMulti(a.q, a.pages, since, a.unit_f);
      const horizon = ym(addDays(TODAY, a.months * 31));
      const order = {'高': 0, '中': 1, '低': 2};
      let groups = recurringGroups(recs, a.min_rounds).filter(g => g.next_estimate === '已上網' || g.next_estimate <= horizon);
      groups.sort((x, y) => cmpEst(x, y) || (order[x.confidence] - order[y.confidence]));
      groups = groups.slice(0, a.limit);
      await attachLastWinner(groups);
      return {query: a.q, horizon_months: a.months, count: groups.length, results: groups,
        note: '依同機關同名案歷年招標月份推估，不是官方預告；信心度：高=歷年月份差 ≤1 個月且 ≥4 輪，中=差 ≤2 個月，低=其他。實際可能提前、延後、改名或停辦。'};
    }
    async function cmdFind(a) {
      const res = {query: a.name};
      try {
        const units = await loadUnits(), q = a.name.replace(/臺/g, '台');
        res.units = Object.entries(units).filter(([, v]) => v.replace(/臺/g, '台').includes(q))
          .map(([k, v]) => ({unit_id: k, name: v})).sort((x, y) => x.name.length - y.name.length).slice(0, 15);
      } catch (e) { if (e.name === 'AbortError' || e.fatal) throw e; res.units_error = e.message; }
      try { res.vendors = (await resolveVendor(a.name))[1]; }
      catch (e) { if (e.name === 'AbortError' || e.fatal) throw e; res.vendors_error = e.message; }
      return res;
    }

    const CMDS = {search: cmdSearch, new: cmdNew, case: cmdCase, bidders: cmdBidders, price: cmdPrice, vendor: cmdVendor,
      h2h: cmdH2H, unit: cmdUnit, market: cmdMarket, retender: cmdRetender, find: cmdFind};
    return {CMDS, partial};
  }

  /* 參數預設值（與 pcc.py argparse 相同） */
  const DEFAULTS = {
    search: {pages: 3, limit: 15}, new: {q: '', days: 1, limit: 40}, case: {}, bidders: {sample: 40, limit: 10},
    price: {years: 3, sample: 40}, vendor: {years: 3, limit: 80, show: 15}, h2h: {years: 5},
    unit: {years: 3, pages: 5, limit: 40}, market: {years: 5, pages: 6, sample: 40},
    retender: {months: 6, min_rounds: 3, pages: 6, limit: 20}, find: {},
  };
  const INTS = new Set(['days', 'year', 'budget_min', 'budget_max', 'pages', 'limit', 'sample', 'years', 'show', 'months', 'min_rounds']);
  const BOOLS = new Set(['open', 'detail', 'no_history']);

  async function run(cmd, params, opts = {}) {
    const r = createRun(opts);
    if (!r.CMDS[cmd]) return {error: 'unknown command'};
    const a = Object.assign({}, DEFAULTS[cmd]);
    for (const [k, v] of Object.entries(params || {})) {
      if (v === '' || v == null) continue;
      if (INTS.has(k)) { const n = parseInt(v, 10); if (!isNaN(n)) a[k] = n; }
      else if (BOOLS.has(k)) a[k] = v === true || v === 1 || v === '1' || v === 'true' || v === 'on';
      else a[k] = String(v);
    }
    let out;
    try { out = await r.CMDS[cmd](a); }
    catch (e) { if (e.name === 'AbortError') throw e; out = {error: e.message}; }
    if (r.partial.length && out && typeof out === 'object')
      out.partial_warning = [...new Set(r.partial)].join('；') + '。結果不完整，稍後再查一次會補齊。';
    return out;
  }

  global.PCC = {run, dbInfo: async () => { const d = await LDB.load(); return d && d.meta; }, clearCache, getToken, setToken, cooldownLeft, _test: {coreTitle, seqRatio, sameTitle, splitTerms, titleMatch, pct, money, rocToIso, kindOf}};
})(typeof window !== 'undefined' ? window : globalThis);

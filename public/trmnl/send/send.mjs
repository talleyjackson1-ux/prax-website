// send.mjs: the phone sender's logic (no DOM). phone/index.html is the screen; test/phone-send.test.mjs drives this.
// Path (Jackson 10-27, option A: "keep the upload path that already works"): the trmnl-phone edge function, unchanged.
//   upload_start {name,size,mime,to,r2:true} → {id,r2:true}   (or {id,urls,part} when no R2 machine is online)
//   upload_slot {id} until {url,type}; after SLOT_TRIES: upload_slot {id,giveup:true} → {urls,part} (Supabase parts) or {url}
//   PUT the file straight to that URL (R2: one PUT, ≤5 GB; fallback: ≤45 MB parts, ≤2 GB), then upload_done {id}.
// A machine (STABLE node/phone.mjs) writes the presigned URL and pulls the file into ~/TRMNL/Drop; it then adds its name
// to the row's received_by, which is how this page knows a file is "on laptop".

export const FN = 'https://ayedhlaggnkvjyqnyzps.supabase.co/functions/v1/trmnl-phone';
// public by design (the Supabase publishable key): Storage wants it beside a signed upload URL (fallback path only)
export const PUB = 'sb_publishable_MzAFSfWm7MIrzhPUANbZgg_0ie64Utf';
export const VERSION = '1.0.0';
export const R2_MAX = 5 * 1024 ** 3;         // one presigned PUT takes up to 5 GB
export const FALLBACK_MAX = 2 * 1024 ** 3;   // the Supabase fallback refuses over 2 GB
export const SLOT_TRIES = 16, SLOT_WAIT_MS = 750;
export const CALL_TIMEOUT_MS = 20_000;        // a gateway call that hangs (bad signal) fails instead of freezing the queue
export const FAST_POLL_MS = 5_000, WATCH_MS = 30 * 60_000;   // poll fast only for sends < 30 min old that have not landed

export class CallError extends Error {
  constructor(msg, status) { super(msg); this.status = status; }
}
export const isAuthError = (e) => e?.status === 401;

/** One door to the gateway. Every call carries the pairing key; a non-2xx throws CallError with the HTTP status. */
export function makeCall({ key, fetchFn = fetch, url = FN, ua = 'phone' }) {
  return async (op, body = {}) => {
    let r;
    try {
      r = await fetchFn(url, { method: 'POST', headers: { 'content-type': 'application/json' },
        signal: AbortSignal.timeout?.(CALL_TIMEOUT_MS), body: JSON.stringify({ key, op, ua, v: VERSION, ...body }) });
    } catch { throw new CallError('no connection: check signal and try again', 0); }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new CallError(j.error || `TRMNL said ${r.status}`, r.status);
    return j;
  };
}

/** Reads a pairing key from what was typed or pasted: the bare key, or the install link with ?k=. */
export function parseKey(text) {
  const s = String(text || '').trim();
  if (!s) return null;
  try { const k = new URL(s).searchParams.get('k'); if (k) return k; } catch { /* not a link */ }
  return /^[A-Za-z0-9_-]{20,}$/.test(s) ? s : null;
}

/**
 * The ?k= install-link key. Returns { key, clean }: key = the key to store (null when absent or the one the gateway already
 * refused, so a home-screen app launched from a stale link never overwrites a newer pairing); clean = this URL without k
 * (null when there was no k), for history.replaceState so the key does not stay in history or screenshots.
 */
export function keyFromUrl(href, rejected = null) {
  const u = new URL(href);
  const k = u.searchParams.get('k');
  if (k == null) return { key: null, clean: null };
  u.searchParams.delete('k');
  return { key: k && k !== rejected ? k : null, clean: u.pathname + u.search + u.hash };
}

/** How long until the next state poll: FAST_POLL_MS while a recent send has not landed, else null (no poll). Never when hidden. */
export function pollDelay(recent, me, { hidden = false, now = Date.now() } = {}) {
  if (hidden) return null;
  const waiting = (recent || []).some((t) => t.status === 'ready' && !rowStatus(t, me).landed && now - Date.parse(t.created_at) < WATCH_MS);
  return waiting ? FAST_POLL_MS : null;
}

/** PUT via XMLHttpRequest (fetch has no upload progress). Resolves on 2xx; rejects with a plain reason. */
export function xhrPut(XHR = globalThis.XMLHttpRequest) {
  return (url, body, headers, onProgress) => new Promise((res, rej) => {
    const x = new XHR();
    x.open('PUT', url);
    for (const [k, v] of Object.entries(headers)) x.setRequestHeader(k, v);
    x.upload.onprogress = (p) => onProgress?.(p.loaded);
    x.onload = () => (x.status >= 200 && x.status < 300 ? res() : rej(new Error(`upload refused (${x.status}): ${String(x.responseText || '').slice(0, 120)}`)));
    x.onerror = () => rej(new Error('connection dropped: keep the screen on and send it again'));
    x.send(body);
  });
}

/** Refuses a file before any network call. Returns a reason, or null when it can go. */
export function refuse(file) {
  if (file.size > R2_MAX) return `${size(file.size)} is over the 5 GB limit for one file`;
  return null;
}

/** Sends one file. onUpdate gets {phase, pct, note, id}; phases: checking → waiting → sending → sent | error. */
export async function sendFile(file, { call, to = 'laptop', put = xhrPut(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), onUpdate = () => {} }) {
  const up = (phase, extra = {}) => onUpdate({ phase, ...extra });
  const bad = refuse(file);
  if (bad) { up('error', { note: bad }); throw new Error(bad); }
  up('checking', { pct: 0, note: 'starting' });
  let u = await call('upload_start', { name: file.name, size: file.size, mime: file.type, to, r2: true });
  const id = u.id;
  if (u.r2) {
    up('waiting', { id, pct: 0, note: 'asking a computer for an upload link' });
    let s = null;
    for (let i = 0; i < SLOT_TRIES && !s?.url; i++) {
      s = await call('upload_slot', { id });
      if (!s.url) await sleep(SLOT_WAIT_MS);
    }
    if (!s?.url) {
      if (file.size > FALLBACK_MAX) {   // the gateway would refuse it anyway; say why in plain words
        await call('upload_slot', { id, giveup: true }).catch(() => {});
        throw fail(up, id, 'no computer answered, and over 2 GB only goes when the laptop or Mac is online');
      }
      s = await call('upload_slot', { id, giveup: true });
    }
    u = s.url ? { urls: [s.url], type: s.type, r2: true } : { urls: s.urls, part: s.part };
  }
  if (!u.urls?.length) throw fail(up, id, 'TRMNL gave no upload link');
  let sent = 0;
  try {
    for (let k = 0; k < u.urls.length; k++) {
      const piece = u.r2 ? file : file.slice(k * u.part, (k + 1) * u.part);
      const headers = u.r2 ? { 'content-type': u.type }   // exactly the type the link was signed for
        : { 'content-type': u.urls.length > 1 ? 'application/octet-stream' : (file.type || 'application/octet-stream'), apikey: PUB, 'x-upsert': 'true' };
      const note = u.urls.length > 1 ? `sending part ${k + 1} of ${u.urls.length}` : 'sending';
      up('sending', { id, pct: pct(sent, file.size), note });
      await put(u.urls[k], piece, headers, (loaded) => up('sending', { id, pct: pct(sent + loaded, file.size), note }));
      sent += piece.size;
    }
  } catch (e) { throw fail(up, id, e.message); }
  await call('upload_done', { id });
  up('sent', { id, pct: 100, note: `sent to ${to}` });
  return id;
}

function fail(up, id, note) { up('error', { id, note }); return new Error(note); }
const pct = (n, total) => (total ? Math.min(100, Math.round((100 * n) / total)) : 100);

/** The status of one sent row, read from the gateway's state.transfers. landed = the target machine has the file. */
export function rowStatus(t, me) {
  if (t.status === 'error') return { word: 'failed', tone: 'err' };
  if (t.status === 'uploading') return { word: 'not finished', tone: 'warn' };
  const got = (t.received_by || []).filter((r) => r !== me);
  if (t.to_device === 'all' ? got.length : got.includes(t.to_device)) return { word: `on ${t.to_device === 'all' ? got.join(' + ') : t.to_device}`, tone: 'done', landed: true };
  return { word: 'sent, waiting for the computer', tone: 'work' };
}

/** The phone's own recent file sends, newest first. */
export const recentSends = (transfers, me, n = 8) =>
  (transfers || []).filter((t) => t.from_device === me && t.kind === 'file').slice(0, n);

/** Machines that can receive (not phones), for the target picker; 'laptop' first when it exists. */
export function targets(devices) {
  const names = (devices || []).filter((d) => d.kind !== 'phone').map((d) => d.name);
  return names.sort((a, b) => (a === 'laptop' ? -1 : b === 'laptop' ? 1 : a.localeCompare(b)));
}

export function size(b) {
  if (b == null) return '';
  if (b < 1024) return `${b} B`;
  if (b < 2 ** 20) return `${Math.round(b / 1024)} KB`;
  if (b < 2 ** 30) return `${(b / 2 ** 20).toFixed(1)} MB`;
  return `${(b / 2 ** 30).toFixed(2)} GB`;
}

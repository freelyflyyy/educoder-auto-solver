import { STORAGE_KEYS } from './constants.js';

function parseAuthCookies() {
  let session = null;
  let trustieSession = null;
  let autologin = null;
  const raw = typeof document !== 'undefined' ? document.cookie : '';
  for (const chunk of String(raw || '').split(';')) {
    const entry = chunk.trim();
    const eq = entry.indexOf('=');
    if (eq <= 0) continue;
    const name = entry.slice(0, eq);
    if (session === null && name === '_educoder_session') {
      session = entry.slice(eq + 1);
      if (autologin !== null) break;
    } else if (trustieSession === null && name === '_trustie_session') {
      trustieSession = entry.slice(eq + 1);
    } else if (autologin === null && name === 'autologin_trustie') {
      autologin = entry.slice(eq + 1);
      if (session !== null) break;
    }
  }
  const activeName = session !== null ? '_educoder_session' : (trustieSession !== null ? '_trustie_session' : '');
  const activeValue = session ?? trustieSession ?? '';
  return { session: activeValue, cookieName: activeName, autologin: autologin || '' };
}

/**
 * Session credential reader for Educoder cookies and tenant identifiers (`zzud`).
 */
export const Session = {
  /** Single-pass read returning both session token and serialized Cookie header for `Http.once`. */
  authSnapshot() {
    const { session, cookieName, autologin } = parseAuthCookies();
    const parts = [];
    if (autologin) parts.push(`autologin_trustie=${autologin}`);
    if (session && cookieName) parts.push(`${cookieName}=${session}`);
    return { session, cookie: parts.join('; ') };
  },
  zzud() {
    return new URLSearchParams(location.search).get('zzud')
      || sessionStorage.getItem(STORAGE_KEYS.zzud)
      || localStorage.getItem(STORAGE_KEYS.zzud)
      || '';
  },
};

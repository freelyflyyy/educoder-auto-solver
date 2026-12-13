const EDU_SECTION_RE = /^(.*?)\/(?:classrooms|tasks|shixuns|myshixuns)(?:\/|$)/;
const EDU_API_ENTRY_RE = /^(https?:\/\/[^?#]+?\/api)\/(?:myshixuns\/[^?#]*\.json|shixuns\/[^?#]*\.json|courses\/[^/?#]+\/homework_commons\.json|homework_commons\/[^?#]*\.json|buckets\/[^?#]*\.json|tasks\/[^/?#]+(?:\/(?:choose_build|rep_content|get_answer_info|check_test_sets|game_build))?\.json|users\/get_user_info\.json)(?:$|\?)/i;
const EDU_PATH_HINT_RE = /(?:^|\/)(?:classrooms\/[^/]+\/(?:shixun_homework|common_homework)(?:\/|$)|myshixuns\/[A-Za-z0-9_-]+(?:\/|$)|tasks\/[A-Za-z0-9_-]+\/\d+\/[A-Za-z0-9_-]+(?:\/|$))/;
const EDU_COOKIE_RE = /(?:^|;\s*)(?:_educoder_session|autologin_trustie|_trustie_session)=/;

const cachedApiByOrigin = new Map();
let apiObserver = null;

function currentOrigin() {
  const origin = typeof location !== 'undefined' ? String(location.origin || '') : '';
  return origin && origin !== 'null' ? origin.replace(/\/+$/, '') : '';
}

function currentPathname() {
  return typeof location !== 'undefined' ? String(location.pathname || '/') : '/';
}

function sniffPerformanceApiBase() {
  if (typeof performance === 'undefined' || typeof performance.getEntriesByType !== 'function') return '';
  const entries = performance.getEntriesByType('resource') || [];
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const base = matchApiBase(entries[i]?.name);
    if (base) return base;
  }
  return '';
}

/**
 * Extracts the deployment sub-path prefix preceding Educoder's route sections
 * (e.g., `/touge/classrooms/c1` -> `/touge`, root deployment -> `''`).
 */
export function extractBasePath(pathname = currentPathname()) {
  const clean = String(pathname || '/').replace(/\/+$/, '') || '/';
  const match = EDU_SECTION_RE.exec(clean);
  if (!match) return '';
  return match[1].replace(/\/+$/, '');
}

/**
 * Extracts the normalized `.../api` base URL from a known Educoder API request URL,
 * returning an empty string for unrelated third-party URLs.
 */
export function matchApiBase(url) {
  const hit = EDU_API_ENTRY_RE.exec(String(url || '').trim());
  return hit ? hit[1].replace(/\/+$/, '') : '';
}

/**
 * Resolves the Educoder backend API base URL for the current origin without hardcoding domains.
 *
 * Resolution order:
 * 1. Cached base URL sniffed from live Educoder API network entries for the current `origin`
 * 2. Reverse scan of `performance.getEntriesByType('resource')` (handles split backend domains/ports)
 * 3. Dynamic same-origin fallback `${location.origin}${extractBasePath()}/api`
 */
export function resolveApiBase() {
  const origin = currentOrigin();
  if (origin && cachedApiByOrigin.has(origin)) {
    return cachedApiByOrigin.get(origin);
  }

  const sniffed = sniffPerformanceApiBase();
  if (sniffed) {
    if (origin) cachedApiByOrigin.set(origin, sniffed);
    return sniffed;
  }

  const basePath = extractBasePath();
  return origin ? `${origin}${basePath}/api` : `${basePath}/api`;
}

/** Starts a lightweight `PerformanceObserver` to capture split backend API origins dynamically. */
export function observeApiBase() {
  if (apiObserver || typeof PerformanceObserver !== 'function') return;
  try {
    const observer = new PerformanceObserver(list => {
      const origin = currentOrigin();
      if (!origin || cachedApiByOrigin.has(origin)) return;
      for (const entry of list.getEntries()) {
        const base = matchApiBase(entry?.name);
        if (base) {
          cachedApiByOrigin.set(origin, base);
          break;
        }
      }
    });
    observer.observe({ entryTypes: ['resource'] });
    apiObserver = observer;
  } catch { /* Ignore environments where resource PerformanceObserver is unavailable */ }
}

/** Clears cached API base URLs and disconnects active observers (primarily for tests). */
export function resetApiBaseCache() {
  cachedApiByOrigin.clear();
  if (apiObserver) {
    try { apiObserver.disconnect(); } catch { /* Ignore */ }
    apiObserver = null;
  }
}

/**
 * Determines whether the active page belongs to an Educoder / Trustie deployment (public or intranet)
 * using only strong platform fingerprints:
 * 1. Educoder / Trustie authentication cookies (`_educoder_session`, `_trustie_session`, `autologin_trustie`)
 * 2. Educoder-specific `.json` REST API requests in `performance` entries
 * 3. Educoder-specific nested challenge/homework route structures
 *
 * Weak signals such as page titles, generic `/api/*` paths, or query/storage keys alone are ignored
 * to prevent false activations on GitHub, ScriptCat, search pages, or unrelated web apps.
 */
export function isEducoderPage() {
  const cookie = typeof document !== 'undefined' ? String(document.cookie || '') : '';
  if (EDU_COOKIE_RE.test(cookie)) return true;

  if (EDU_PATH_HINT_RE.test(currentPathname())) return true;

  return Boolean(sniffPerformanceApiBase());
}

/**
 * Passively watches SPA navigations and resource loads on non-matched pages so intranet
 * deployments with generic login titles wake up once Educoder routes or API calls appear.
 */
export function watchEducoderSite(onDetected) {
  if (typeof onDetected !== 'function') return () => {};
  let fired = false;
  let observer = null;

  const cleanup = () => {
    if (typeof window !== 'undefined') window.removeEventListener('popstate', check);
    if (observer) {
      try { observer.disconnect(); } catch { /* Ignore */ }
      observer = null;
    }
  };

  const trigger = () => {
    if (fired) return;
    fired = true;
    cleanup();
    onDetected();
  };

  function check() {
    if (isEducoderPage()) trigger();
  }

  if (typeof window !== 'undefined') {
    window.addEventListener('popstate', check);
  }
  if (typeof PerformanceObserver === 'function') {
    try {
      observer = new PerformanceObserver(list => {
        for (const entry of list.getEntries()) {
          const base = matchApiBase(entry?.name);
          if (base) {
            const origin = currentOrigin();
            if (origin) cachedApiByOrigin.set(origin, base);
            trigger();
            break;
          }
        }
      });
      observer.observe({ entryTypes: ['resource'] });
    } catch { /* Ignore unsupported observer environments */ }
  }

  return cleanup;
}

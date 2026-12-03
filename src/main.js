import { isEducoderPage, observeApiBase, watchEducoderSite } from './core/site.js';
import { Prefs } from './config/prefs.js';
import { AiSettings } from './config/ai-settings.js';
import { TemplateCache } from './config/template-cache.js';
import { Route } from './platform/route.js';
import { Scanner } from './platform/scanner.js';
import { AiClient } from './ai/client.js';
import { Solver } from './solver/solver.js';
import { createStore } from './runner/store.js';
import { createRunner } from './runner/runner.js';
import { createView } from './ui/view.js';

let booted = false;

/**
 * Initializes preferences, mounts the Shadow DOM assistant dock, and starts the SPA route watcher.
 */
function boot() {
  if (booted) return;
  booted = true;
  observeApiBase();
  Prefs.load();
  AiSettings.load();
  const store = createStore();
  const runner = createRunner({
    store,
    prefs: Prefs,
    route: Route,
    scanner: Scanner,
    solver: Solver,
  });
  const view = createView({
    store,
    runner,
    prefs: Prefs,
    aiSettings: AiSettings,
    aiClient: AiClient,
    templateCache: TemplateCache,
    route: Route,
  });
  view.build();
  view.startWatcher();
}

/**
 * Boots immediately on detected Educoder / Trustie deployments (public or intranet),
 * otherwise passively watches SPA transitions and API traffic until Educoder markers appear.
 */
function init() {
  if (isEducoderPage()) {
    boot();
    return;
  }
  watchEducoderSite(boot);
}

if (document.body) init();
else document.addEventListener('DOMContentLoaded', init, { once: true });

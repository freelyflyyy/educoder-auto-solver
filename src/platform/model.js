import { resolveApiBase } from '../core/site.js';
import { norm, normalizeMatchRule, splitPaths } from '../core/utils.js';

/**
 * Normalizes raw challenge detail payloads into structured domain models.
 */
export const Model = {
  /** Extracts attachment URLs explicitly tagged with an `image/*` MIME type from HTML problem statements. */
  imagesOfHtml(html) {
    const text = String(html || '');
    if (!text.includes('attachments/')) return [];
    const found = new Set();
    for (const hit of text.matchAll(/attachments\/(\d+)(?:\?[^\s"')<>\]]*)?/g)) {
      const declared = /type=([^&\s"')<>\]]+)/i.exec(hit[0])?.[1] || '';
      let type = '';
      try {
        type = decodeURIComponent(declared).toLowerCase();
      } catch {
        continue;
      }
      if (!type.startsWith('image/')) continue;
      found.add(`${resolveApiBase()}/attachments/${hit[1]}?type=${type}`);
    }
    return [...found];
  },
  /**
   * Maps raw task detail JSON into a normalized challenge descriptor.
   *
   * @param detail Raw response from `GET /tasks/{gameId}.json`.
   * @returns Normalized challenge model.
   */
  read(detail) {
    const challenge = detail.challenge || {};
    const game = detail.game || {};
    // A challenge may attach multiple environments (e.g. tab=8 text view + tab=3 container);
    // prefer tab_type === 3 so container grading and scripts remain accessible.
    const envs = Array.isArray(detail.shixun_environments) ? detail.shixun_environments : [];
    const env = envs.find(item => Number(item?.tab_type) === 3) || envs[0] || {};
    const questions = (detail.chooses || [])
      .filter(item => Array.isArray(item.challenge_question) && item.challenge_question.length > 0)
      .map(item => ({
        position: Number(item.position) || 0,
        multi: Number(item.category) === 2,
      }));
    const paths = splitPaths(challenge.path);
    // Prefer tab_type because Office/Word stages (tab 1/4) may still carry "VNC" in mirror_name;
    // only fall back to mirror_name heuristics when tab_type is absent.
    const tabType = Number(env.tab_type);
    const linuxEnv = Number.isFinite(tabType) && tabType > 0
      ? tabType === 3
      : /StarUML|VNC|Logisim/i.test(String(detail.mirror_name || ''));
    // Unity 3D simulation challenges score inside the 3D scene and report back via postMessage,
    // so neither container grading scripts nor test_sets are available for API automation.
    const unity = detail.unity_3d === true || detail.unity_3d === 'true';
    const sets = (detail.test_sets || []).map(item => ({ matchRule: item.matchRule || '' }));
    return {
      title: norm(challenge.subject) || '(未命名关卡)',
      position: Number(challenge.position) || 0,
      shixunId: String(detail.myshixun?.identifier || ''),
      gameDbId: Number(game.id) || 0,
      body: String(challenge.task_pass ?? ''),
      passed: game.status === 2,
      questions,
      images: this.imagesOfHtml(challenge.task_pass),
      cases: (detail.test_sets || [])
        .filter(item => !item.is_invisible && item.input !== undefined)
        .map(item => ({ input: item.input, output: item.output })),
      paths,
      // False indicates the stage only accepts document/work submissions without a code-file channel.
      withCodeFile: challenge.with_code_file !== false,
      linuxEnv,
      unity,
      env,
      rules: {
        matchRule: normalizeMatchRule(sets, challenge),
        ignoreSpace: Number(challenge.ignore_space) === 1,
      },
    };
  },
};

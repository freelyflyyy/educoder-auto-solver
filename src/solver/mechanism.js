/**
 * Challenge evaluation mechanism classification and artifact helpers.
 *
 * Groups Educoder challenges by how the platform grades deliverables into four mutually
 * exclusive categories:
 * - `container-script`: Grading executes a script (`.py`/`.java`/`.sh`/`.js`) inside a Linux
 *   container backed by shared NFS storage, allowing direct script rewrite.
 * - `text-reference`: Grading compares submitted plain text against a reference artifact
 *   retrievable via `rep_content.json`.
 * - `server-side`: Grading parses structured/binary artifacts (Office documents, PDF, archives,
 *   media) on the server, where container hooks and API submissions cannot fabricate valid files.
 * - `no-artifact`: No `challenge.path` deliverable is configured.
 */

export const MECHANISM = Object.freeze({
  CONTAINER_SCRIPT: 'container-script',
  TEXT_REFERENCE: 'text-reference',
  SERVER_SIDE: 'server-side',
  NO_ARTIFACT: 'no-artifact',
});

/** Binary or structured document extensions parsed strictly on the server side. */
const BINARY_ARTIFACT = /\.(docx?|xlsx?|pptx?|pdf|png|jpe?g|gif|zip|rar|7z|mp4|mp3)$/i;
/** Executable script extensions eligible for container-side checker rewriting. */
const SCRIPT_ARTIFACT = /\.(py|java|sh|js)$/i;
/** Plain-text deliverable extensions eligible for `rep_content.json` reference matching. */
const TEXT_REFERENCE_ARTIFACT = /\.(txt|md|csv)$/i;
/** Text-based deliverable extensions recognized during mechanism classification. */
const TEXT_ARTIFACT = /\.(txt|md|csv|json|xml|sql|html|css)$/i;
/** Editable source-code extensions targeted during AI code generation. */
const CODE_ARTIFACT = /\.(py|java|c|cpp|h|hpp|js|mjs|ts|go|rb|php|sh|sql|cs|m|kt|swift|rs)$/i;

/** Returns trimmed, non-empty artifact paths declared on a normalized challenge model. */
export function normalizeArtifactPaths(model) {
  return (model?.paths || []).map(path => String(path || '').trim()).filter(Boolean);
}

/**
 * Returns `true` when all declared deliverable paths are server-parsed binary/document formats
 * that cannot be spoofed via text submission or container hooks.
 */
export function isBinaryArtifact(model) {
  const paths = normalizeArtifactPaths(model);
  return paths.length > 0 && paths.every(path => BINARY_ARTIFACT.test(path));
}

/** Returns `true` when `path` uses a recognized programming or scripting file extension. */
export function isCodeArtifactPath(path) {
  return CODE_ARTIFACT.test(String(path || '').trim());
}

/** Returns the first plain-text artifact path eligible for `rep_content.json`, or `''`. */
export function findTextReferenceTarget(model) {
  return normalizeArtifactPaths(model).find(path => TEXT_REFERENCE_ARTIFACT.test(path)) || '';
}

/**
 * Returns deduplicated, safe workspace-relative script paths eligible for container rewriting.
 * Strips leading slashes and rejects paths containing backslashes or `..` traversal segments.
 */
export function findContainerScriptTargets(model) {
  const seen = new Set();
  const targets = [];
  for (const rawPath of normalizeArtifactPaths(model)) {
    if (rawPath.includes('\\')) continue;
    const rel = rawPath.replace(/^\/+/, '');
    if (!rel || rel.split('/').some(segment => segment === '..')) continue;
    if (!SCRIPT_ARTIFACT.test(rel) || seen.has(rel)) continue;
    seen.add(rel);
    targets.push(rel);
  }
  return targets;
}

/**
 * Infers the platform grading mechanism for a normalized challenge model.
 *
 * Artifact format takes precedence so structured binary deliverables are always flagged as
 * `server-side` before checking container script or text reference opportunities.
 *
 * @param {object} model Normalized challenge model containing `paths` and `linuxEnv`.
 * @returns {{ mechanism: string, solvable: boolean, reason: string, target: string }}
 */
export function detectMechanism(model) {
  const paths = normalizeArtifactPaths(model);

  if (paths.length === 0) {
    return {
      mechanism: MECHANISM.NO_ARTIFACT,
      solvable: true,
      reason: '平台不下发判分产物，点开即通过',
      target: '',
    };
  }

  if (paths.every(path => BINARY_ARTIFACT.test(path))) {
    return {
      mechanism: MECHANISM.SERVER_SIDE,
      solvable: false,
      reason: '判分在服务端解析结构化产物，容器与接口都无法伪造',
      target: paths[0],
    };
  }

  const script = paths.find(path => SCRIPT_ARTIFACT.test(path));
  if (script && model?.linuxEnv) {
    return {
      mechanism: MECHANISM.CONTAINER_SCRIPT,
      solvable: true,
      reason: '判分脚本在容器内执行且位于共享 NFS，可改写脚本直接输出结果',
      target: script,
    };
  }

  const text = paths.find(path => TEXT_ARTIFACT.test(path));
  if (text) {
    return {
      mechanism: MECHANISM.TEXT_REFERENCE,
      solvable: true,
      reason: '平台比对文本内容，rep_content 可直接取到标准文本',
      target: text,
    };
  }

  return {
    mechanism: MECHANISM.SERVER_SIDE,
    solvable: false,
    reason: '未知产物形态，按服务端判分处理',
    target: paths[0],
  };
}

/** Checker sub-directory path segment indicating server-side repository grading. */
const CHECKER_DIR = /(^|\/)check\//i;

/**
 * Determines whether a challenge is structurally unsolvable by client-side automation based
 * on its platform environment (`tab_type`) and deliverable layout.
 *
 * Returns a concise user-facing reason string when unsolvable, or `null` when automation can proceed.
 *
 * @param {object} model Normalized challenge model containing `env` and `paths`.
 * @returns {string|null}
 */
export function unsolvableReason(model) {
  const tab = Number(model?.env?.tab_type ?? 0);
  const paths = normalizeArtifactPaths(model);

  if (tab === 4) {
    return 'Office 文档题，需手动完成';
  }
  if (model?.withCodeFile === false) {
    return '仅支持文档/作品提交，需手动完成';
  }
  if (tab === 1 && paths.some(path => CHECKER_DIR.test(path))) {
    return '暂不支持自动作答，需手动完成';
  }
  // Treat any deliverable list containing binary/Office files as unsolvable even when paired with .txt assets.
  if (paths.some(path => BINARY_ARTIFACT.test(path))) {
    return '文档/附件题，需手动完成';
  }
  if (tab === 8 && paths.length === 0) {
    return '阅读关卡，无需提交';
  }
  return null;
}


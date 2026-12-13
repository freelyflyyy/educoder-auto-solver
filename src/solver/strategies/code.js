import { MSG_LEVEL, TIMING } from '../../core/constants.js';
import { abortError, decodeBase64Text, isAbortError, sleep } from '../../core/utils.js';
import { AiRequestError } from '../../ai/errors.js';
import { CHALLENGE_TYPE } from '../classifier.js';
import { findTextReferenceTarget, isCodeArtifactPath, unsolvableReason } from '../mechanism.js';

/** Writes and grades a candidate file payload with bounded retries for non-fatal platform errors. */
async function submitSource(ctx, evaluator, { content, path, label, attempts = TIMING.sourceAttempts }) {
  const { detail, key, model, evalCtx, log, signal } = ctx;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (signal?.aborted) throw abortError();
    if (attempt > 1) {
      log(`第 ${attempt} 次重试提交…`, MSG_LEVEL.WARN);
      await sleep(TIMING.retryGap, signal);
    }
    try {
      const passed = await evaluator.writeAndGrade(
        detail,
        key,
        model,
        { [path]: content },
        evalCtx,
        { log: message => log(message, MSG_LEVEL.INFO), signal },
      );
      if (passed) return true;
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) throw abortError();
      if (error.code === 401) throw error;
      log(error.code === 'BUSY'
        ? '评测队列繁忙，稍后重试'
        : `提交异常：${error.message}`, MSG_LEVEL.WARN);
    }
  }
  return false;
}

/** Tier 1: Direct literal extraction from co-located evaluation script. */
async function tryCheckerTier(ctx, brief, { answerSource, evaluator }) {
  const { key, model, log, signal } = ctx;
  const checker = await answerSource.checkerPlan(key, model, brief.checker, signal);
  if (!checker) return false;
  if (signal?.aborted) throw abortError();
  log('已提取参考答案，正在写入…', MSG_LEVEL.INFO);
  if (await submitSource(ctx, evaluator, {
    content: checker.content,
    path: checker.path,
    label: '判分脚本答案',
  })) {
    return true;
  }
  if (signal?.aborted) throw abortError();
  log('未通过，尝试其他方式…', MSG_LEVEL.WARN);
  return false;
}

/** Tier 2: Official reference solution with lazy target resolution. */
async function tryReferenceTier(ctx, brief, getLookupPath, { answerSource, evaluator }) {
  const { model, log, signal } = ctx;
  if (!brief.reference) return false;
  const pyFiles = model.paths.filter(path => /\.py$/i.test(path));
  const needsLookupForRef = pyFiles.length === 1 && pyFiles[0] !== model.paths[0];
  const codeTarget = (needsLookupForRef ? await getLookupPath() : '') || model.paths[0] || '';
  if (!codeTarget || !answerSource.acceptReference(brief.reference.code, codeTarget)) return false;

  log('已获取参考答案，正在写入…', MSG_LEVEL.INFO);
  if (await submitSource(ctx, evaluator, {
    content: brief.reference.code,
    path: codeTarget,
    label: '参考答案',
  })) {
    return true;
  }
  if (signal?.aborted) throw abortError();
  log('未通过，尝试其他方式…', MSG_LEVEL.WARN);
  return false;
}

/**
 * Tier 2.5: Free platform reference artifact (`rep_content.json`).
 *
 * Applies to plain-text deliverables (`.txt`, `.md`, `.csv`). Propagates auth/abort errors,
 * rejects binary or blank payloads, and logs a warning before falling through on failure.
 */
async function tryRepContentTier(ctx, { api, evaluator }) {
  const { key, model, log, signal } = ctx;
  if (typeof api?.repContent !== 'function') return false;
  const target = findTextReferenceTarget(model);
  if (!target) return false;

  let text = null;
  try {
    const data = await api.repContent(key.gameId, key.homeworkId, signal);
    text = decodeBase64Text(data?.content?.content);
  } catch (error) {
    if (isAbortError(error) || signal?.aborted) throw abortError();
    if (error.code === 401) throw error;
    return false;
  }
  if (!text || !text.trim()) return false;

  log('已获取参考文本，正在写入…', MSG_LEVEL.INFO);
  if (await submitSource(ctx, evaluator, { content: text, path: target, label: '参考文本' })) {
    return true;
  }
  if (signal?.aborted) throw abortError();
  log('未通过，尝试其他方式…', MSG_LEVEL.WARN);
  return false;
}

/** Tier 3: Deterministic stdin/stdout lookup table synthesized from full test sets. */
async function tryLookupTier(ctx, brief, getLookupPath, { answerSource, evaluator, prefs }) {
  const { log, signal } = ctx;
  const cases = brief.cases || [];
  const lookupPath = cases.length ? await getLookupPath() : '';
  const usable = cases.length && lookupPath ? answerSource.casesUsable(cases) : { ok: false, why: '' };
  if (!usable.ok) {
    if (usable.why && prefs?.data?.devVerboseLog) {
      log(`[DEV] 跳过用例查表：${usable.why}`, MSG_LEVEL.INFO);
    }
    return false;
  }

  log('已获取评测用例，正在写入…', MSG_LEVEL.INFO);
  if (await submitSource(ctx, evaluator, {
    content: answerSource.buildLookup(cases),
    path: lookupPath,
    label: '用例匹配代码',
    attempts: 1,
  })) {
    return true;
  }
  if (signal?.aborted) throw abortError();
  log('未通过，切换为 AI 作答…', MSG_LEVEL.WARN);
  return false;
}

/** Loads workspace templates, requests AI code generation for editable code files, and submits for grading. */
async function submitAiCode(ctx, { brief, feedback, previousFiles, isRetry }, { answerSource, codeGenerator, evaluator }) {
  const { detail, key, model, evalCtx, log, signal } = ctx;
  const originals = await answerSource.readTemplates(key, model.paths, signal);
  const codePaths = model.paths.filter(path => isCodeArtifactPath(path));
  const targets = codePaths.length ? codePaths : model.paths;
  if (!isRetry) {
    log('正在调用 AI 编写代码…', MSG_LEVEL.INFO);
  }
  const generated = await codeGenerator.solve(model, originals, targets, {
    brief,
    feedback,
    previousFiles,
    log: message => log(message, MSG_LEVEL.INFO),
    signal,
  });
  const passed = await evaluator.writeAndGrade(
    detail,
    key,
    model,
    { ...originals, ...generated },
    evalCtx,
    { log: message => log(message, MSG_LEVEL.INFO), signal },
  );
  return { passed, generated };
}

/** Tier 4: AI code generation fallback with anti-regression retry feedback. */
async function solveWithAi(ctx, brief, { answerSource, codeGenerator, evaluator, prefs, aiSettings }) {
  const { key, model, evalCtx, log, signal } = ctx;
  if (!prefs.data.aiFallback) {
    return {
      status: 'skipped',
      title: model.title,
      reason: '需开启「AI 编程兜底」',
    };
  }
  if (!aiSettings.ready()) {
    return {
      status: 'skipped',
      title: model.title,
      reason: '未配置 AI 模型（设置 → AI 模型）',
    };
  }
  let reason = '评测未通过';
  let feedback = '';
  let previousFiles = null;
  const maxAttempts = 1 + prefs.data.codeRetries;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (signal?.aborted) throw abortError();
    try {
      if (attempt > 1) {
        log(`评测未通过，AI 修正重试（${attempt - 1}/${maxAttempts - 1}）…`, MSG_LEVEL.WARN);
      }
      const { passed, generated } = await submitAiCode(
        ctx,
        { brief, feedback, previousFiles, isRetry: attempt > 1 },
        { answerSource, codeGenerator, evaluator },
      );
      if (signal?.aborted) throw abortError();
      if (passed) return { status: 'passed', title: model.title };
      previousFiles = generated;
      const failed = await evaluator.failedDetail(key, evalCtx, signal, brief.cases);
      reason = failed.count ? `评测未通过（${failed.count} 组用例未过）` : '评测未通过';
      feedback = evaluator.buildFailureFeedback(failed);
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) throw abortError();
      reason = error.message;
      feedback = `上一次失败：${error.message}。`
        + '请只输出一个 JSON 对象，键必须是下面列出的完整文件路径。';
      const fatal = error.code === 401 || (error instanceof AiRequestError && !error.retryable);
      if (fatal) break;
    }
  }
  return { status: 'failed', title: model.title, reason };
}

/**
 * Strategy for programming and text fill-in-the-blank challenges via a tiered cascade:
 * 1. Evaluation script literal extraction
 * 2. Official reference solution
 * 2.5. Platform reference artifact (`rep_content.json`) for plain-text targets
 * 3. Full testcase lookup table
 * 4. AI code generation with anti-regression retry feedback
 */
export const codeStrategy = {
  name: CHALLENGE_TYPE.CODE,

  /** Executes the solving cascade (checker -> reference -> repContent -> lookup -> AI) for a stage. */
  async solve(ctx, { deps }) {
    const { key, model, log, signal } = ctx;
    const { answerSource } = deps;
    const dev = deps?.prefs?.data || {};

    // Skip server-side Office/document/check-dir/no-code-channel challenges early to save grading attempts.
    if (!dev.devIgnoreUnsolvable) {
      const skipReason = unsolvableReason(model);
      if (skipReason) {
        return { status: 'skipped', title: model.title, reason: skipReason };
      }
    }

    const brief = await answerSource.brief(key, model, signal);
    if (signal?.aborted) throw abortError();

    if (dev.devForceAi) {
      if (dev.devVerboseLog) log('[DEV] 强制跳过免 AI 捷径，直接调用 AI', MSG_LEVEL.INFO);
      return solveWithAi(ctx, brief, deps);
    }

    if (await tryCheckerTier(ctx, brief, deps)) {
      return { status: 'passed', title: model.title };
    }

    let lookupPathPromise = null;
    const getLookupPath = () => {
      if (!lookupPathPromise) lookupPathPromise = answerSource.lookupTarget(model, key, signal);
      return lookupPathPromise;
    };

    if (await tryReferenceTier(ctx, brief, getLookupPath, deps)) {
      return { status: 'passed', title: model.title };
    }

    if (await tryRepContentTier(ctx, deps)) {
      return { status: 'passed', title: model.title };
    }

    if (await tryLookupTier(ctx, brief, getLookupPath, deps)) {
      return { status: 'passed', title: model.title };
    }

    return solveWithAi(ctx, brief, deps);
  },
};

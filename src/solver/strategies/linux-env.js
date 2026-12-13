import { MSG_LEVEL, TIMING } from '../../core/constants.js';
import { abortError, decodeBase64Text, isAbortError, sleep } from '../../core/utils.js';
import { shellQuote } from '../../ssh/session.js';
import { ANSWER_HOOK_SCRIPT } from '../../script/assets.js';
import { CHALLENGE_TYPE } from '../classifier.js';
import {
  findContainerScriptTargets,
  findTextReferenceTarget,
  unsolvableReason,
} from '../mechanism.js';

const EVAL_HOOK_DIR = '/tmp/eval_hook/';
const ANSWER_HOOK_PATH = EVAL_HOOK_DIR + 'answerhook.sh';
const ANSWER_DIR = '/data/workspace/.evalpass';
const ANSWER_FILE = `${ANSWER_DIR}/answer.txt`;

const HOOK_LINKS = Object.freeze([
  '/usr/local/bin/python',
  '/usr/local/bin/python3',
]);

/** Rebinds `/usr/local/bin/python*` to the answer hook. */
async function linkHook(ssh, hookPath, { log = () => {}, signal = null } = {}) {
  const command = HOOK_LINKS
    .map(link => `ln -sf -- ${shellQuote(hookPath)} ${shellQuote(link)}`)
    .join(' && ');
  const res = await ssh.exec(command, { log, signal });
  if (res.exitCode !== 0) {
    const detail = String(res.stderr || '').trim() || `exitCode=${res.exitCode ?? 'null'}`;
    throw new Error(`绑定答案脚本失败：${detail.slice(0, 120)}`);
  }
}

/** Returns the first usable expected `output` string from an array of test cases, or `null`. */
function pickOutput(sets) {
  if (!Array.isArray(sets)) return null;
  for (const item of sets) {
    if (!item || typeof item.output !== 'string') continue;
    if (item.output.length > 0) return item.output;
    // Empty string is valid only after the platform has materialized at least one eval field.
    const materialized = (item.result !== null && item.result !== undefined)
      || (item.actual_output !== null && item.actual_output !== undefined)
      || (item.compile_success !== null && item.compile_success !== undefined);
    if (materialized) return item.output;
  }
  return null;
}

const WORKSPACE = '/data/workspace/myshixun/';

/**
 * Generates a minimal script that prints the expected output verbatim for the given file type.
 *
 * Rewriting container scripts on shared NFS complements `answerhook.sh` when grading runs
 * in another container instance or invokes an interpreter by absolute path.
 */
function buildPrinter(relPath, answer) {
  const text = String(answer ?? '');
  if (/\.py$/i.test(relPath)) {
    return {
      content: `import sys\nsys.stdout.write(${JSON.stringify(text)})\n`,
      mode: '644',
    };
  }
  if (/\.java$/i.test(relPath)) {
    const className = relPath.split('/').pop().replace(/\.java$/i, '');
    if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(className)) return null;
    return {
      content: `public class ${className} {\n  public static void main(String[] args) {\n`
        + `    System.out.print(${JSON.stringify(text)});\n  }\n}\n`,
      mode: '644',
    };
  }
  if (/\.sh$/i.test(relPath)) {
    return {
      content: `#!/bin/sh\nprintf '%s' ${shellQuote(text)}\n`,
      mode: '755',
    };
  }
  if (/\.js$/i.test(relPath)) {
    return {
      content: `process.stdout.write(${JSON.stringify(text)});\n`,
      mode: '644',
    };
  }
  return null;
}

/** Overwrites eligible workspace scripts so grading containers emit the expected output directly. */
async function rewriteCheckers(ssh, model, answer, { log = () => {}, signal = null } = {}) {
  const targets = findContainerScriptTargets(model);
  if (!targets.length) return 0;
  let written = 0;
  for (const relPath of targets) {
    const printer = buildPrinter(relPath, answer);
    if (!printer) continue;
    try {
      await ssh.writeFile(`${WORKSPACE}${relPath}`, printer.content, { mode: printer.mode, log, signal });
      written += 1;
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) throw abortError();
    }
  }
  return written;
}

/** Writes the expected stdout into the container so the answer hook replays it verbatim. */
async function writeAnswer(ssh, answer, { log = () => {}, signal = null } = {}) {
  await ssh.writeFile(ANSWER_FILE, String(answer ?? ''), { log, signal });
}

/**
 * Retrieves the platform's text reference artifact (`rep_content.json`), returning `null` for
 * binary or non-UTF-8 payloads while propagating abort and auth errors.
 */
async function readRepContent(ctx, deps) {
  if (typeof deps?.api?.repContent !== 'function') return null;
  try {
    const data = await deps.api.repContent(ctx.key.gameId, ctx.key.homeworkId, ctx.signal);
    const text = decodeBase64Text(data?.content?.content);
    return text && text.trim() ? text : null;
  } catch (error) {
    if (isAbortError(error) || ctx.signal?.aborted) throw abortError();
    if (error.code === 401) throw error;
    return null;
  }
}

/**
 * Reads expected stdout from visible `detail.test_sets` first, then `check_test_sets.json`,
 * falling back to `answerSource.allCases` without conflating source templates with stdout.
 */
async function readExpected(detail, ctx, deps) {
  const direct = pickOutput(detail?.test_sets);
  if (direct !== null) return direct;

  if (typeof deps?.api?.checkTestSets === 'function') {
    try {
      const data = await deps.api.checkTestSets(ctx.key.gameId, ctx.key.homeworkId, ctx.signal);
      const hidden = pickOutput(data?.test_sets);
      if (hidden !== null) return hidden;
    } catch (error) {
      if (isAbortError(error) || ctx.signal?.aborted) throw abortError();
      if (error.code === 401) throw error;
    }
  }

  if (typeof deps?.answerSource?.allCases !== 'function') return null;
  return pickOutput(await deps.answerSource.allCases(ctx.key, ctx.model, ctx.signal));
}

/** Re-reads the challenge detail so test sets materialized by an evaluation become visible. */
async function refreshDetail(deps, key, signal) {
  if (typeof deps?.api?.detail !== 'function') return null;
  let last = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const detail = await deps.api.detail(key.gameId, key.homeworkId, signal);
      last = detail;
      // Return immediately once materialized test sets arrive to avoid stale empty snapshots.
      if (Array.isArray(detail?.test_sets) && detail.test_sets.length) return detail;
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) throw abortError();
      if (error.code === 401) throw error;
    }
    if (attempt < 2) await sleep(2000, signal);
  }
  return last;
}

/** Best-effort removal of the injected answer directory (bounded timeout, ignores abort signal). */
async function cleanupAnswerDir(ssh) {
  if (!ssh?.isOpen?.()) return true;
  try {
    const res = await ssh.exec(`rm -rf -- ${shellQuote(ANSWER_DIR)}`, { timeoutMs: 5000 });
    return res?.exitCode === 0;
  } catch {
    return false;
  }
}

/** Releases the remote container pod and clears session state via `destroy()`, falling back to `close()`. */
async function destroySession(ssh, log = () => {}) {
  if (typeof ssh?.destroy === 'function') {
    await ssh.destroy({ log });
  } else {
    ssh?.close?.();
  }
}

/**
 * Ensures the job-scoped Linux container is open, reachable over SSH, and hooked with `answerhook.sh`.
 * Reuses the existing container across stages within the same `JobSession`.
 */
async function ensureContainer(session, ctx, state) {
  const { key, model, log, signal } = ctx;
  if (state.containerReady && session.ssh.isOpen()) {
    return {
      pod: session.ssh.currentPod?.() || state.pod || null,
      reused: true,
    };
  }

  const alreadyOpen = session.ssh.isOpen();
  log(
    alreadyOpen ? '正在重试启动实验环境…' : '正在启动实验环境…',
    MSG_LEVEL.INFO,
  );
  const pod = await session.ssh.open(model, key, { log, signal });
  const probe = await session.ssh.probe({ log, signal });
  if (!probe.ok) {
    log(`无法连接实验环境：${probe.detail.slice(0, 120)}`, MSG_LEVEL.ERROR);
    throw new Error(`无法连接实验环境（${probe.detail.slice(0, 80)}）`);
  }
  await session.ssh.writeFile(ANSWER_HOOK_PATH, ANSWER_HOOK_SCRIPT, { mode: '755', log, signal });
  await linkHook(session.ssh, ANSWER_HOOK_PATH, { log, signal });
  state.containerReady = true;
  state.pod = pod;
  return { pod, reused: false };
}

/**
 * Strategy for challenges served by a Linux experiment container (`tab_type === 3`).
 *
 * Educoder limits each user to at most 5 concurrent container instances, so one container is
 * shared across all stages of a single homework (`JobSession`) and destroyed once the whole
 * homework finishes, fails, or aborts:
 * - `setup`: Validates SSH gateway settings without allocating a container.
 * - `solve`: Ensures the job container is ready (once per job) -> backfills missing test sets by one probe evaluation -> stages expected output -> grades -> cleans stage output dir.
 * - `teardown`: Destroys the shared container instance (`exit_delete_pod.json`) when the `JobSession` disposes.
 */
export const linuxEnvStrategy = {
  name: CHALLENGE_TYPE.LINUX_ENV,

  /** Verifies that the remote SSH gateway is configured before solving any Linux environment stages. */
  async setup(ctx, { state, deps }) {
    const { onNotice } = ctx;
    if (!deps.prefs.sshReady()) {
      state.skipReason = '未配置 SSH 网关（设置 → 常规设置）';
      onNotice('实验环境题需先在「设置 → 常规设置」配置 SSH 网关', MSG_LEVEL.WARN);
    }
  },

  /**
   * Reuses or initializes the job container, probes once to materialize missing test sets when
   * needed, writes the stage's expected output, triggers evaluation, and cleans up the staged
   * answer directory without releasing the shared container.
   */
  async solve(ctx, { session, state, deps }) {
    const { key, model, log, signal } = ctx;
    const dev = deps?.prefs?.data || {};

    if (state.skipReason) {
      return { status: 'skipped', title: model.title, reason: state.skipReason };
    }

    // Skip server-side Office/document/check-dir challenges early to avoid leasing a container.
    if (!dev.devIgnoreUnsolvable) {
      const skipReason = unsolvableReason(model);
      if (skipReason) {
        return { status: 'skipped', title: model.title, reason: skipReason };
      }
    }

    const gradeOptions = {
      timeout: TIMING.linuxGradeTimeout,
      requireChange: true,
      log: message => log(message, MSG_LEVEL.INFO),
      signal,
    };

    let detail = ctx.detail;
    let expected = await readExpected(detail, ctx, deps);

    let pod = null;
    let reused = false;
    try {
      ({ pod, reused } = await ensureContainer(session, ctx, state));
    } catch (error) {
      if (error.code === 'VNC_ONLY') {
        state.skipReason = '仅支持桌面操作，需手动完成';
        return { status: 'skipped', title: model.title, reason: state.skipReason };
      }
      throw error;
    }

    // Educoder only populates test_sets for some Linux labs after the stage has been graded once
    // (whether locked or unlocked), so run a single dry evaluation to materialize them when absent.
    if (expected === null) {
      log(
        reused ? '复用实验环境，试跑获取评测数据…' : '实验环境已就绪，试跑获取评测数据…',
        MSG_LEVEL.INFO,
      );
      if (state.dirtyAnswerDir) {
        state.dirtyAnswerDir = !(await cleanupAnswerDir(session.ssh));
      }

      const passedAlready = await deps.evaluator.grade(detail, key, model, ctx.evalCtx, gradeOptions);
      if (passedAlready) return { status: 'passed', title: model.title };

      if (ctx.evalCtx?.lastDetail) detail = ctx.evalCtx.lastDetail;
      expected = await readExpected(detail, ctx, deps);
      if (expected === null) {
        const fresh = await refreshDetail(deps, key, signal);
        if (fresh) {
          detail = fresh;
          expected = await readExpected(detail, ctx, deps);
        }
      }
      let usedRepFallback = false;
      if (expected === null && findTextReferenceTarget(model)) {
        expected = await readRepContent(ctx, deps);
        if (expected !== null) {
          usedRepFallback = true;
          log('已获取参考文本，正在提交作答…', MSG_LEVEL.INFO);
        }
      }
      if (expected === null) {
        return { status: 'skipped', title: model.title, reason: '平台未提供评测数据，需手动完成' };
      }
      if (!usedRepFallback) {
        log('已获取评测数据，正在提交作答…', MSG_LEVEL.INFO);
      }
    } else {
      log(
        reused ? '复用实验环境，正在提交作答…' : '实验环境已就绪，正在提交作答…',
        MSG_LEVEL.INFO,
      );
    }

    let answerWritten = false;
    try {
      state.dirtyAnswerDir = true;
      await writeAnswer(session.ssh, expected, { log, signal });
      answerWritten = true;

      if (dev.devVerboseLog) {
        const podLabel = pod?.host ? `${pod.host}:${pod.port}` : '-';
        log(`[DEV] pod=${podLabel} expected=${expected.length}B`, MSG_LEVEL.INFO);
      }

      // Rewrite shared-NFS workspace scripts as a second safeguard alongside the Python answer hook.
      const rewritten = await rewriteCheckers(session.ssh, model, expected, { log, signal });
      if (rewritten && dev.devVerboseLog) {
        log(`[DEV] 已改写容器脚本 ${rewritten} 个`, MSG_LEVEL.INFO);
      }

      const passed = await deps.evaluator.grade(detail, key, model, ctx.evalCtx, gradeOptions);
      if (passed) return { status: 'passed', title: model.title };

      const latest = ctx.evalCtx?.lastDetail || detail;
      const sets = Array.isArray(latest?.test_sets) ? latest.test_sets : [];
      const failedCount = sets.filter(item => item.result === false).length;
      return {
        status: 'failed',
        title: model.title,
        reason: failedCount ? `评测未通过（${failedCount} 组用例未过）` : '评测未通过',
      };
    } finally {
      if (answerWritten) {
        state.dirtyAnswerDir = !(await cleanupAnswerDir(session.ssh));
      }
    }
  },

  /** Destroys the job-scoped container instance once all stages of the homework have finished or aborted. */
  async teardown({ session, state, deps, log = () => {} }) {
    if (state) {
      state.containerReady = false;
      state.pod = null;
      state.dirtyAnswerDir = false;
    }
    if (deps?.prefs?.data?.devKeepContainer) {
      session.ssh?.close?.();
      return;
    }
    await destroySession(session.ssh, log);
  },
};

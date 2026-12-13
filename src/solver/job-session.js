import { MSG_LEVEL } from '../core/constants.js';
import { abortError, isAbortError } from '../core/utils.js';
import { createSshSession } from '../ssh/session.js';
import { createEvalContext } from './evaluator.js';
import { unsolvableReason } from './mechanism.js';

/** Builds a lazy stage-scoped logger that emits a single `→ title` header on the first sub-log. */
function createStageLog(title, log) {
  let announced = false;
  return (message, level = MSG_LEVEL.INFO) => {
    const text = String(message ?? '').replace(/^[\u3000\s]+/, '').trimEnd();
    if (!text) return;
    if (!announced) {
      announced = true;
      log(`→ ${title}`, MSG_LEVEL.INFO);
    }
    log(`　${text}`, level);
  };
}

/**
 * Isolated solving session scoped strictly to a single homework/assignment (`job`).
 *
 * Activates each question-type strategy at most once on demand (`setup`), runs stage
 * steps cleanly (`solve`), and unconditionally tears down resources (`dispose`) when
 * the job finishes or is interrupted so no state ever leaks into subsequent jobs.
 */
export function createJobSession(job, {
  deps,
  strategies,
  classify,
  createSsh = createSshSession,
}) {
  const activated = new Map();
  const ssh = createSsh({ api: deps.api, sshClient: deps.sshClient });
  let disposed = false;

  const session = {
    job,
    ssh,

    /** Lazily initializes and caches the strategy entry for a given challenge step type. */
    async ensureStrategy(step, stageCtx) {
      if (disposed) throw new Error('答题会话已释放，无法激活题型策略');
      if (activated.has(step)) return activated.get(step);
      const strategy = strategies[step];
      if (!strategy) return null;

      const state = {};
      if (typeof strategy.setup === 'function') {
        await strategy.setup(stageCtx, { session, state, deps });
      }
      const entry = { strategy, state };
      activated.set(step, entry);
      return entry;
    },

    /** Fetches challenge details, runs the classified strategy steps, and returns the stage outcome. */
    async solveStage(item, { log = () => {}, signal = null, onTitle = () => {}, onNotice = () => {} } = {}) {
      if (signal?.aborted) throw abortError();

      const dev = deps?.prefs?.data || {};
      let detail = null;
      let challengeModel;
      if (item.common) {
        challengeModel = {
          title: item.title || job?.name || '图文作业',
          common: true,
          paths: [],
          questions: [],
          env: {},
          passed: false,
        };
        onTitle(challengeModel.title);
      } else {
        if (!item.gameId) {
          return { status: 'skipped', title: item.title || '未命名关卡', reason: '缺少关卡标识' };
        }
        try {
          detail = await deps.api.detail(item.gameId, item.homeworkId, signal);
        } catch (error) {
          if (isAbortError(error) || signal?.aborted) throw abortError();
          return { status: 'skipped', reason: `无法读取关卡（${error.message}）` };
        }

        challengeModel = deps.model.read(detail);
        onTitle(challengeModel.title);
        if (challengeModel.passed && !dev.devRedoCompleted) {
          return { status: 'passed', title: challengeModel.title, alreadyPassed: true };
        }
      }

      const plan = classify(challengeModel);
      if (!plan.steps.length) {
        return {
          status: 'skipped',
          title: challengeModel.title,
          reason: unsolvableReason(challengeModel) || '无可作答内容',
        };
      }

      const key = Object.freeze({
        gameId: item.gameId || '',
        homeworkId: item.homeworkId,
        courseId: item.courseId || job?.courseId || '',
      });
      const evalCtx = createEvalContext();
      const stageLog = createStageLog(challengeModel.title, log);
      if (dev.devVerboseLog) {
        stageLog(
          `[DEV] type=${plan.kind} tab=${challengeModel.env?.tab_type ?? '-'} paths=${challengeModel.paths.join(',') || '-'}`,
          MSG_LEVEL.INFO,
        );
      }

      for (let i = 0; i < plan.steps.length; i += 1) {
        if (signal?.aborted) throw abortError();
        const step = plan.steps[i];
        const nextStep = plan.steps[i + 1] || null;
        const stageCtx = {
          item,
          key,
          detail,
          model: challengeModel,
          evalCtx,
          hasMoreSteps: nextStep !== null,
          nextStep,
          log: stageLog,
          onNotice,
          signal,
        };

        const entry = await session.ensureStrategy(step, stageCtx);
        if (!entry) {
          return { status: 'skipped', title: challengeModel.title, reason: `暂不支持的题型（${step}）` };
        }

        const outcome = await entry.strategy.solve(stageCtx, {
          session,
          state: entry.state,
          deps,
        });
        if (!outcome || outcome.status === 'continue') continue;
        return outcome;
      }

      return { status: 'skipped', title: challengeModel.title, reason: '无可作答内容' };
    },

    /** Runs all activated strategy `teardown` hooks in reverse order and destroys any held SSH container. */
    async dispose({ log = () => {} } = {}) {
      if (disposed) return;
      disposed = true;
      const entries = [...activated.values()].reverse();
      activated.clear();
      try {
        for (const { strategy, state } of entries) {
          if (typeof strategy.teardown === 'function') {
            try {
              await strategy.teardown({ session, state, deps, log });
            } catch {
              // Best-effort cleanup: never block subsequent jobs or skip destroying the SSH container.
            }
          }
        }
      } finally {
        if (deps?.prefs?.data?.devKeepContainer) {
          if (ssh?.isOpen?.()) log('· 开发者模式：已保留实验环境不释放', MSG_LEVEL.INFO);
          ssh?.close?.();
        } else if (typeof ssh?.destroy === 'function') {
          await ssh.destroy({ log });
        } else {
          ssh?.close?.();
        }
      }
    },
  };

  return session;
}

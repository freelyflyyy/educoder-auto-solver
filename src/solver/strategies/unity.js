import { MSG_LEVEL } from '../../core/constants.js';
import { CHALLENGE_TYPE } from '../classifier.js';

/**
 * Strategy for Unity 3D simulation challenges.
 *
 * Scoring runs inside the 3D scene and reports back via `postMessage`,
 * so API-only automation skips these stages with an explicit notice.
 */
export const unityStrategy = {
  name: CHALLENGE_TYPE.UNITY,

  /** Emits one notice per job session and skips Unity 3D stages gracefully. */
  solve(ctx, { state } = {}) {
    const { model, onNotice } = ctx;
    if (!state || !state.notified) {
      if (state) state.notified = true;
      onNotice('Unity 仿真题需手动完成，已跳过', MSG_LEVEL.WARN);
    }
    return {
      status: 'skipped',
      title: model.title,
      reason: 'Unity 仿真题，需手动完成',
    };
  },
};

import { TIMING } from '../core/constants.js';
import { abortError, decodeBase64Text, isAbortError, sleep } from '../core/utils.js';
import { Session } from '../core/session.js';
import { Http } from '../core/transport.js';

/** Appends URL-encoded query parameters and the current `zzud` session token to a path. */
function withQuery(path, params = {}) {
  const parts = [];
  for (const [key, value] of Object.entries(params)) {
    parts.push(`${key}=${encodeURIComponent(value ?? '')}`);
  }
  parts.push(`zzud=${encodeURIComponent(Session.zzud())}`);
  return `${path}?${parts.join('&')}`;
}

/**
 * Client wrapper for Educoder REST API endpoints and resilient evaluation triggering.
 */
export const Api = {
  /** Builds the shared `extras` metadata object required by file update and grading requests. */
  gradeExtras(detail, key) {
    return {
      challenge_id: detail.challenge?.id,
      homework_common_id: key.homeworkId,
      currentUserId: detail.user?.user_id,
      exercise_id: '',
      question_id: '',
      subject_id: '',
      competition_entry_id: '',
    };
  },
  /** Builds the payload for submitting a grading build (`game_build.json`). */
  gradePayload(detail, key, { env, commitId, tabType }) {
    return {
      sec_key: detail.sec_key || '',
      resubmit: '',
      first: 1,
      content_modified: 0,
      shixun_environment_id: env.shixun_environment_id,
      tab_type: tabType,
      extras: { ...this.gradeExtras(detail, key), commitID: String(commitId || '') },
    };
  },
  /** Fetches the user's enrolled courses list. */
  courses(signal = null) {
    return Http.get(withQuery('/courses.json', {
      page: 1,
      limit: 100,
      order: 'mine',
      search: '',
    }), signal).then(data => data.courses || []);
  },
  /**
   * Fetches pending homework items within a classroom course across both shixun (`type=4`)
   * and common text/attachment (`type=1`) tracks, tagging each item with `kind`.
   *
   * Propagates cancellation and auth (`401`) errors immediately; tolerates partial non-fatal
   * branch failures as long as the other branch succeeds.
   */
  async homeworks(courseId, signal = null) {
    if (signal?.aborted) throw abortError();
    const fetchType = type => Http.get(withQuery(`/courses/${encodeURIComponent(courseId)}/homework_commons.json`, {
      limit: 100,
      status: 0,
      id: courseId,
      type,
      order: 0,
    }), signal).then(data => data?.homeworks || []);

    const [shixunRes, commonRes] = await Promise.allSettled([fetchType(4), fetchType(1)]);
    for (const res of [shixunRes, commonRes]) {
      if (res.status === 'rejected') {
        if (isAbortError(res.reason) || signal?.aborted) throw abortError();
        if (res.reason?.code === 401) throw res.reason;
      }
    }
    if (shixunRes.status === 'rejected' && commonRes.status === 'rejected') {
      throw shixunRes.reason;
    }

    const shixun = shixunRes.status === 'fulfilled' ? shixunRes.value : [];
    const common = commonRes.status === 'fulfilled' ? commonRes.value : [];
    return [
      ...shixun.map(item => ({ ...item, kind: 'shixun' })),
      ...common.map(item => ({ ...item, kind: 'common' })),
    ];
  },
  /**
   * Fetches common homework metadata (`homework_commons/{id}.json`), enriching or falling back
   * to `student_works/new.json` when the primary endpoint redirects or omits submission flags.
   */
  async commonHomework(homeworkId, signal = null) {
    if (signal?.aborted) throw abortError();
    const id = encodeURIComponent(homeworkId);
    let detail = null;
    let primaryError = null;
    try {
      detail = await Http.get(withQuery(`/homework_commons/${id}.json`), signal);
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) throw abortError();
      if (error?.code === 401) throw error;
      primaryError = error;
    }

    const hasUsablePrimary = detail
      && typeof detail === 'object'
      && (detail.homework_id || detail.reference_answer !== undefined || detail.homework_name);
    const missingWorkId = detail?.student_work_id === undefined && detail?.work_id === undefined;
    const needsFallback = !hasUsablePrimary || detail.must_file === undefined || !detail.homework_name || missingWorkId;
    if (!needsFallback) return detail;

    let fallback = null;
    try {
      fallback = await Http.get(withQuery(`/homework_commons/${id}/student_works/new.json`), signal);
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) throw abortError();
      if (error?.code === 401) throw error;
      if (hasUsablePrimary) return detail;
      throw primaryError || error;
    }

    if (!hasUsablePrimary) return fallback || null;
    if (!fallback || typeof fallback !== 'object') return detail;
    return {
      ...fallback,
      ...detail,
      homework_name: detail.homework_name || fallback.homework_name || '',
      course_id: detail.course_id || fallback.course_id || '',
      description: detail.description || fallback.description || '',
      reference_answer: detail.reference_answer ?? fallback.reference_answer ?? '',
      student_work_id: detail.student_work_id || fallback.student_work_id || 0,
      work_id: detail.work_id || fallback.work_id || 0,
    };
  },
  /** Resolves the entry `game_identifier` for a shixun homework assignment. */
  entryGame(shixunId, homeworkId, signal = null) {
    return Http.get(withQuery(`/shixuns/${encodeURIComponent(shixunId)}/shixun_exec.json`, {
      homework_common_id: homeworkId,
    }), signal).then(data => (data.game_identifier ? String(data.game_identifier) : ''));
  },
  /** Fetches detailed challenge metadata, choices, repository paths, and test sets for a stage. */
  detail(gameId, homeworkId, signal = null) {
    return Http.get(withQuery(`/tasks/${encodeURIComponent(gameId)}.json`, {
      homework_common_id: homeworkId,
    }), signal);
  },
  /** Submits multiple-choice answers (`choose_build.json`) and returns grading feedback. */
  choose(gameId, body, signal = null) {
    return Http.post(withQuery(`/tasks/${encodeURIComponent(gameId)}/choose_build.json`), body, signal);
  },
  /** Fetches the encrypted STS credentials used to upload an attachment straight to OSS. */
  attachmentToken(signal = null) {
    return Http.get(withQuery('/buckets/get_attachment_token.json'), signal).then(data => data.data || '');
  },
  /**
   * Submits a common text/attachment homework work with OSS callback attachment IDs (`att-...`)
   * and body content (`description`).
   */
  submitWork(homeworkId, { coursesId, description, attachmentIds = [] }, signal = null) {
    return Http.post(withQuery(`/homework_commons/${encodeURIComponent(homeworkId)}/student_works.json`), {
      coursesId: String(coursesId ?? ''),
      commonHomeworkId: String(homeworkId),
      description: String(description ?? ''),
      attachment_ids: attachmentIds,
      type: 3,
    }, signal);
  },
  /**
   * Updates the text body and optional attachments of an existing common-homework work (`update_des.json`).
   *
   * Educoder rejects duplicate `student_works.json` posts once submitted, but permits
   * updating `description` (and `attachment_ids` when re-uploaded) via this endpoint while editable.
   */
  updateWorkDescription(workId, description, attachmentIdsOrSignal = null, maybeSignal = null) {
    const hasAttachmentsArg = Array.isArray(attachmentIdsOrSignal);
    const attachmentIds = hasAttachmentsArg ? attachmentIdsOrSignal.filter(Boolean) : [];
    const signal = hasAttachmentsArg ? maybeSignal : attachmentIdsOrSignal;
    const body = { description: String(description ?? '') };
    if (attachmentIds.length > 0) {
      body.attachment_ids = attachmentIds;
    }
    return Http.post(withQuery(`/student_works/${encodeURIComponent(workId)}/update_des.json`), body, signal);
  },
  /** Fetches and decodes a base64-encoded repository file from the task workspace. */
  async readFile(gameId, homeworkId, path, signal = null) {
    const data = await Http.get(withQuery(`/tasks/${encodeURIComponent(gameId)}/rep_content.json`, {
      path,
      homework_common_id: homeworkId,
      exercise_id: '',
    }), signal);
    return decodeBase64Text(data?.content?.content, { rejectBinary: false });
  },
  /** Retrieves official reference answers (`get_answer_info.json`). */
  answerInfo(gameId, homeworkId, signal = null) {
    return Http.get(withQuery(`/tasks/${encodeURIComponent(gameId)}/get_answer_info.json`, {
      homework_common_id: homeworkId,
      cost_time: 0,
    }), signal);
  },
  /** Retrieves all grading test sets (`check_test_sets.json`), including hidden cases. */
  checkTestSets(gameId, homeworkId, signal = null) {
    return Http.get(withQuery(`/tasks/${encodeURIComponent(gameId)}/check_test_sets.json`, {
      homework_common_id: homeworkId,
    }), signal);
  },
  /**
   * Retrieves the reference artifact (`rep_content.json`) — the platform's own copy of the
   * expected file. Free of charge, unlike `check_test_sets`, so it is the preferred answer
   * source for text/source-file challenges. Returns base64 in `content.content`.
   */
  repContent(gameId, homeworkId, signal = null) {
    return Http.get(withQuery(`/tasks/${encodeURIComponent(gameId)}/rep_content.json`, {
      homework_common_id: homeworkId,
    }), signal);
  },
  /** Commits updated file content to the task repository without triggering immediate evaluation. */
  saveFile(shixunId, payload, signal = null) {
    return Http.post(withQuery(`/myshixuns/${encodeURIComponent(shixunId)}/update_file.json`), payload, signal);
  },
  /** Triggers a single asynchronous grading build (`game_build.json`). */
  grade(gameId, payload, signal = null) {
    return Http.post(withQuery(`/tasks/${encodeURIComponent(gameId)}/game_build.json`), payload, signal);
  },
  /** Launches the experiment container and retrieves SSH/VNC connection info (`start.json`). */
  startEnv(shixunId, { envId, gameDbId, tabType = 3, homeworkId } = {}, signal = null) {
    return Http.get(withQuery(`/myshixuns/${encodeURIComponent(shixunId)}/start.json`, {
      shixun_environment_id: envId,
      game_id: gameDbId,
      tab_type: tabType,
      homework_common_id: homeworkId,
    }), signal);
  },
  /**
   * Destroys the active challenge container (`exit_delete_pod.json`) to release its instance slot.
   *
   * Educoder caps concurrent container instances at 5 per user, so containers should be destroyed
   * once a homework `JobSession` finishes all stages (whether passed, failed, or aborted).
   */
  exitDeletePod(shixunId, { envId, gameDbId, tabType = 3, homeworkId } = {}, signal = null) {
    return Http.post(withQuery(`/myshixuns/${encodeURIComponent(shixunId)}/exit_delete_pod.json`), {
      shixun_environment_id: envId,
      game_id: gameDbId,
      tab_type: tabType,
      homework_common_id: homeworkId,
    }, signal);
  },
  /**
   * Triggers an evaluation build with linear backoff on platform queue congestion (`status: -2`).
   *
   * @returns `true` if accepted (or timed out after submission); `false` if rejected.
   */
  async gradeWithRetry(gameId, payload, { log = () => {}, signal = null } = {}) {
    const total = TIMING.gradeAttempts;
    for (let attempt = 1; attempt <= total; attempt += 1) {
      if (signal?.aborted) throw abortError();
      try {
        await this.grade(gameId, payload, signal);
        return true;
      } catch (error) {
        if (isAbortError(error) || signal?.aborted) throw abortError();
        if (error.code === 'TIMEOUT') {
          log('评测提交超时，继续等待结果…');
          return true;
        }
        if (error.code !== -2) {
          log(`提交评测失败：${error.message}`);
          return false;
        }
        if (attempt >= total) {
          log('平台评测繁忙，请稍后再试');
          return false;
        }
        const waitMs = attempt * TIMING.gradeBackoff;
        log(`评测队列繁忙，${Math.round(waitMs / 1000)} 秒后重试（${attempt}/${total}）…`);
        await sleep(waitMs, signal);
      }
    }
    return false;
  },
};

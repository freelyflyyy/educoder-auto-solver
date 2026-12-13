import { abortError, isAbortError, norm } from '../core/utils.js';
import { Prefs } from '../config/prefs.js';
import { Api } from './api.js';
import { Route } from './route.js';

/** Normalizes `work.work_status` (array or string) into trimmed status labels. */
function normalizeWorkStatuses(work) {
  const raw = work?.work_status;
  if (Array.isArray(raw)) return raw.map(item => String(item || '').trim()).filter(Boolean);
  const single = String(raw || '').trim();
  return single ? [single] : [];
}

/** Returns `true` when an assignment in a classroom list has never been submitted yet. */
function isCommonPending(work) {
  const statuses = normalizeWorkStatuses(work);
  if (statuses.length === 0) return work?.un_commit_work === true;
  return statuses.some(status => status.includes('提交作品') || status.includes('补交作品'));
}

/** Returns `true` when an assignment on a pinned homework page still allows submission or text editing. */
function isCommonEditable(work) {
  const statuses = normalizeWorkStatuses(work);
  if (statuses.length === 0) return work?.un_commit_work === true;
  return statuses.some(status =>
    status.includes('提交作品') || status.includes('补交作品') || status.includes('修改作品'));
}

/**
 * Course assignment and bidirectional challenge chain scanner.
 */
export function createScanner({ api = Api, route = Route, prefs = Prefs } = {}) {
  const shouldIncludeCompleted = options => options?.includeCompleted ?? Boolean(prefs?.data?.devScanCompleted);

  return {
    /** Filters assignments that still have pending shixun stages or unsubmitted common works. */
    open(works, options = {}) {
      const includeCompleted = shouldIncludeCompleted(options);
      return works.filter(work => {
        if (work.kind === 'common') {
          return includeCompleted || isCommonPending(work);
        }
        const total = Number(work.challenge_count) || 0;
        const done = Number(work.finished_challenge_count) || 0;
        if (includeCompleted) return total > 0 || Boolean(work.shixun_identifier);
        return total > 0 && done < total;
      });
    },
    /**
     * Traverses a challenge doubly-linked list (`prev_game` and `next_game`) concurrently
     * in both directions from the entry game and returns target challenges in sequential order.
     */
    async chain(work, courseId, signal = null, options = {}) {
      if (signal?.aborted) throw abortError();
      const includeCompleted = shouldIncludeCompleted(options);
      // Common homework has no stage chain; represent the whole assignment as one submission item.
      if (work.kind === 'common') {
        return [{
          gameId: '',
          common: true,
          homeworkId: work.homework_id,
          courseId,
          title: norm(work.name) || '图文作业',
          passed: false,
        }];
      }
      const entry = await api.entryGame(work.shixun_identifier, work.homework_id, signal);
      if (!entry) return [];

      const read = async gameId => {
        if (signal?.aborted) throw abortError();
        try {
          return await api.detail(gameId, work.homework_id, signal);
        } catch (error) {
          if (isAbortError(error) || signal?.aborted) throw abortError();
          return null;
        }
      };

      const seed = String(entry);
      const entryDetail = await read(seed);
      if (!entryDetail) return [];

      const note = (gameId, detail) => ({ gameId, passed: detail?.game?.status === 2 });
      const walk = async (startCursor, field) => {
        const visited = new Set([seed]);
        const nodes = [];
        let cursor = startCursor;
        while (cursor && cursor !== 'null' && !visited.has(cursor)) {
          visited.add(cursor);
          const detail = await read(cursor);
          if (!detail) break;
          nodes.push(note(cursor, detail));
          cursor = detail?.[field] ? String(detail[field]) : '';
        }
        return nodes;
      };

      const prevStart = entryDetail?.prev_game ? String(entryDetail.prev_game) : '';
      const nextStart = entryDetail?.next_game ? String(entryDetail.next_game) : '';
      const [prevNodes, nextNodes] = await Promise.all([
        walk(prevStart, 'prev_game'),
        walk(nextStart, 'next_game'),
      ]);

      const seen = new Set();
      const ordered = [];
      for (const item of [...prevNodes.reverse(), note(seed, entryDetail), ...nextNodes]) {
        if (seen.has(item.gameId)) continue;
        seen.add(item.gameId);
        ordered.push(item);
      }

      return ordered
        .filter(item => includeCompleted || !item.passed)
        .map(item => ({
          gameId: item.gameId,
          homeworkId: work.homework_id,
          courseId,
        }));
    },
    /** Resolves the list of target assignments covered by the current page route. */
    async homeworkList(courseId, signal = null, options = {}) {
      const includeCompleted = shouldIncludeCompleted(options);
      if (route.isTask()) {
        const key = route.keyOf();
        const works = await api.homeworks(key.courseId, signal);
        const one = works.find(work => Number(work.homework_id) === Number(key.homeworkId));
        return one ? [one] : [];
      }
      // Pin single homework detail routes (shixun or common); only classroom lists scan all open works.
      const pinned = route.isHomeworkPage?.() ? route.homeworkId() : 0;
      if (pinned) {
        const works = await api.homeworks(courseId, signal);
        return works
          .filter(work => Number(work.homework_id) === pinned)
          // Allow editable common works (-> update_des.json), skipping read-only ones unless devScanCompleted is on.
          .filter(work => work.kind !== 'common' || includeCompleted || isCommonEditable(work));
      }
      if (courseId) return this.open(await api.homeworks(courseId, signal), { includeCompleted });
      throw new Error('请先打开班级作业列表页、作业详情页或任意关卡');
    },
    async courseName(courseId, signal = null) {
      if (!courseId) return '';
      try {
        const courses = await api.courses(signal);
        const hit = courses.find(course => course.identifier === courseId);
        return hit ? norm(hit.name) : courseId;
      } catch (error) {
        if (isAbortError(error) || signal?.aborted) throw abortError();
        return courseId;
      }
    },
  };
}

export const Scanner = createScanner();

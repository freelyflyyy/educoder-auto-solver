import { extractBasePath } from '../core/site.js';

/**
 * URL route parser for extracting deployment prefix, course, homework, and challenge identifiers.
 */
export const Route = {
  /** Returns the normalized pathname without a trailing slash. */
  path() { return location.pathname.replace(/\/$/, ''); },
  /** Extracts any reverse-proxy deployment sub-path prefix preceding Educoder routes. */
  basePath(pathname = location.pathname) { return extractBasePath(pathname); },
  /** Extracts the classroom/course identifier from root or sub-path deployments. */
  courseId() {
    const hit = location.pathname.match(/(?:^|\/)classrooms\/([^/]+)/);
    return hit ? hit[1] : '';
  },
  /** Returns `true` when on a shixun homework detail route (`/shixun_homework/:id`). */
  isShixunHomework(path = this.path()) {
    return /\/shixun_homework\/\d+/.test(path);
  },
  /** Returns `true` when on a common text/attachment homework detail route (`/common_homework/:id`). */
  isCommonHomework(path = this.path()) {
    return /\/common_homework\/\d+/.test(path);
  },
  /** Returns `true` when on any pinned single-homework detail route (shixun or common). */
  isHomeworkPage(path = this.path()) {
    return this.isShixunHomework(path) || this.isCommonHomework(path);
  },
  /** Returns `true` when the path points to an Educoder challenge stage page. */
  isTask(path = this.path()) { return /(?:^|\/)tasks\/[^/]+\/[^/]+\/[^/]+\/?$/.test(path); },
  /** Extracts the homework identifier from the current route path or query parameters. */
  homeworkId() {
    const hit = location.pathname.match(/\/(?:shixun_homework|common_homework)\/(\d+)/);
    if (hit) return Number(hit[1]);
    if (this.isTask()) {
      const id = Number(this.keyOf().homeworkId);
      return Number.isFinite(id) && id > 0 ? id : 0;
    }
    const queryId = Number(new URLSearchParams(location.search || '').get('homework_common_id'));
    return Number.isFinite(queryId) && queryId > 0 ? queryId : 0;
  },
  /** Parses `gameId`, `homeworkId`, and `courseId` from a challenge URL at any base path. */
  keyOf(url = location.href) {
    const parsed = new URL(url);
    const parts = parsed.pathname.split('/').filter(Boolean);
    const taskIdx = parts.indexOf('tasks');
    if (taskIdx < 0 || parts.length - taskIdx < 3) throw new Error('不是关卡地址');
    const tail = parts.slice(taskIdx);
    const homeworkId = parsed.searchParams.get('homework_common_id') || (tail.length >= 4 ? tail[2] : '');
    return { gameId: tail[3] || tail[tail.length - 1], homeworkId, courseId: tail[1] };
  },
};

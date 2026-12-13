import { MSG_LEVEL } from '../../core/constants.js';
import { abortError, decodeHtmlToText, isAbortError, sleep } from '../../core/utils.js';
import { gmRequest } from '../../core/transport.js';
import { Session } from '../../core/session.js';
import { decryptSts, uploadAttachment } from '../../platform/oss.js';
import { AiClient } from '../../ai/client.js';
import { AiRequestError } from '../../ai/errors.js';
import { AiSettings } from '../../config/ai-settings.js';
import { CHALLENGE_TYPE } from '../classifier.js';

const MAX_CONTENT = 20000;
const WORK_SUBMIT_ATTEMPTS = 3;
const WORK_RETRY_GAP_MS = 2000;

const COMMON_SYSTEM_PROMPT = '你是一名已完成本节课程实验的在校学生，正在填写头歌平台需要直接提交的图文作业正文。只输出作业正文内容，不要任何寒暄、元说明、免责声明或命名提醒。';

/** Extracts meaningful plain text from an HTML or raw string payload. */
function cleanText(raw) {
  const source = String(raw ?? '').trim();
  if (!source) return '';
  return /<[a-z][\w-]*[\s>/]/i.test(source) ? decodeHtmlToText(source) : source;
}

/** Builds the user prompt for generating a common homework submission body from metadata. */
function buildPrompt(meta, title) {
  const name = String(meta?.homework_name || title || '课程作业').trim();
  const requirement = cleanText(meta?.description).slice(0, 4000);
  const lines = [
    '请以完成实验的学生第一人称视角，直接撰写一份可提交的头歌图文作业正文。',
    '写作要求：',
    '1. 全文使用自然简洁的中文，550-850 字，围绕实际操作过程、核心思路/参数调优与最终完成效果自然分段或分点叙述；',
    '2. 若题干引用了附件文档、课堂资料或前序实验结果但未给出具体细节，请结合课程常见场景直接选定一个具体合理的对象或方案展开叙述，当作你本人已经完成并验证过的实验过程来写；',
    '3. 严禁出现“未获取/未提供附件或前序资料”“以下以……为示例”“示例产品”“提交时请按……命名”“请自行……”等元说明、提醒或 AI 自爆措辞；',
    '4. 严禁使用 Markdown 标题语法（#）、代码块围栏（```）或千篇一律的“一、操作步骤 / 二、工具与平台说明 / 三、关键参数与结果总结”三段式模板。',
    `作业名称：${name}`,
  ];
  if (requirement) {
    lines.push('作业要求：', requirement);
  }
  return lines.join('\n');
}

/** Builds a safe attachment filename from the homework title. */
function safeAttachmentName(title) {
  const stem = String(title || '作业')
    .replace(/[\\/:*?"<>|\r\n]+/g, '_')
    .trim()
    .slice(0, 80);
  return `${stem || '作业'}.txt`;
}

/** Extracts a non-zero existing student work ID from common homework metadata, or `0`. */
function resolveWorkId(meta) {
  const raw = meta?.student_work_id || meta?.work_id || 0;
  if (!raw || String(raw) === '0') return 0;
  return raw;
}

/** Checks whether metadata explicitly indicates this common homework is read-only (not editable). */
function isReadOnlySubmitted(meta) {
  if (!meta || typeof meta !== 'object') return false;
  if (meta.un_commit_work === true) return false;
  const statuses = Array.isArray(meta.work_status)
    ? meta.work_status.map(item => String(item || '').trim()).filter(Boolean)
    : (meta.work_status ? [String(meta.work_status).trim()].filter(Boolean) : []);
  if (statuses.length > 0) {
    return !statuses.some(status =>
      status.includes('提交作品') || status.includes('补交作品') || status.includes('修改作品'));
  }
  return false;
}

/** Generates a submission body using the configured AI client with a single retry on transient errors. */
async function generateWorkBody(meta, title, deps, signal) {
  const aiSettings = deps?.aiSettings || AiSettings;
  const aiClient = deps?.aiClient || AiClient;
  const cfg = aiSettings.load();

  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (signal?.aborted) throw abortError();
    try {
      const reply = await aiClient.request(
        cfg,
        COMMON_SYSTEM_PROMPT,
        buildPrompt(meta, title),
        false,
        [],
        signal,
      );
      const text = String(reply?.content || '').trim();
      if (text) return text;
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) throw abortError();
      if (error?.code === 401) throw error;
      if (error instanceof AiRequestError && !error.retryable) break;
      if (attempt === 1) break;
    }
  }
  return '';
}

/** Resolves the submission body from platform reference answer first, falling back to AI generation. */
async function resolveSubmissionBody({ meta, title, log, signal }, deps, dev = {}) {
  const reference = String(meta?.reference_answer || '').trim();
  if (!dev.devForceAi && cleanText(reference)) {
    log('已获取参考答案，正在准备提交…', MSG_LEVEL.INFO);
    return { content: reference.slice(0, MAX_CONTENT), skipReason: '' };
  }
  if (dev.devForceAi && dev.devVerboseLog) {
    log('[DEV] 强制使用 AI 生成正文', MSG_LEVEL.INFO);
  }

  if (deps?.prefs?.data && deps.prefs.data.aiFallback === false) {
    return { content: '', skipReason: '无参考答案，需开启「AI 编程兜底」' };
  }
  const aiSettings = deps?.aiSettings || AiSettings;
  if (!aiSettings.ready()) {
    return { content: '', skipReason: '无参考答案，未配置 AI 模型（设置 → AI 模型）' };
  }

  log('正在调用 AI 编写作业…', MSG_LEVEL.INFO);
  const generated = await generateWorkBody(meta, title, deps, signal);
  if (!generated) {
    return { content: '', skipReason: '无参考答案且 AI 生成失败' };
  }
  return { content: generated.slice(0, MAX_CONTENT), skipReason: '' };
}

/** Attempts to upload the submission body as a `.txt` attachment to OSS, returning `{ id, error }`. */
async function uploadWorkAttachment({ content, title, meta, signal }, deps) {
  const decrypt = deps?.decryptSts || decryptSts;
  const upload = deps?.uploadAttachment || uploadAttachment;
  const sessionReader = deps?.session || Session;
  const request = deps?.request || gmRequest;

  try {
    const blob = await deps.api.attachmentToken(signal);
    const creds = await decrypt(blob);
    const login = String(meta?.login || deps?.login || sessionReader?.zzud?.() || '');
    const result = await upload({
      creds,
      filename: safeAttachmentName(title),
      content,
      mime: 'text/plain; charset=utf-8',
      login,
      request,
      signal,
    });
    const id = typeof result === 'string'
      ? result.trim()
      : String(result?.id || result?.data?.attachment_id || result?.attachment_id || '').trim();
    return id ? { id, error: '' } : { id: '', error: '未返回附件编号' };
  } catch (error) {
    if (isAbortError(error) || signal?.aborted) throw abortError();
    if (error?.code === 401) throw error;
    return { id: '', error: String(error?.message || error).slice(0, 80) };
  }
}

/** Submits the common homework work with retries on transient queue or network failures. */
async function submitWorkWithRetry({ homeworkId, workId, coursesId, content, attachmentIds, log, signal }, deps) {
  let lastReason = '未知错误';
  for (let attempt = 1; attempt <= WORK_SUBMIT_ATTEMPTS; attempt += 1) {
    if (signal?.aborted) throw abortError();
    let out = null;
    let transient = false;
    try {
      // Existing works (`workId > 0`) cannot be recreated; update description and re-uploaded attachments instead.
      out = workId
        ? await deps.api.updateWorkDescription(workId, content, attachmentIds, signal)
        : await deps.api.submitWork(homeworkId, {
          coursesId,
          description: content,
          attachmentIds,
        }, signal);
      if (out?.status === 0) return { ok: true, reason: '' };
      lastReason = String(out?.message || '提交被拒绝').trim();
      transient = /繁忙|稍后|重试/.test(lastReason);
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) throw abortError();
      if (error?.code === 401) throw error;
      lastReason = String(error?.message || error).trim() || '请求失败';
      transient = error?.code === -2 || error?.code === 'TIMEOUT' || error?.code === 'NETWORK';
    }
    if (!transient || attempt >= WORK_SUBMIT_ATTEMPTS) break;
    log('平台繁忙，稍后重试…', MSG_LEVEL.WARN);
    await sleep(WORK_RETRY_GAP_MS, signal);
  }
  return { ok: false, reason: lastReason };
}

/**
 * Strategy for common text/attachment homework assignments (`type=1`).
 *
 * Educoder validates submission body (`description`) and attachment IDs (`att-*` via OSS
 * callback) without automated code grading. Resolves body from `reference_answer` or AI,
 * uploads a `.txt` attachment to OSS, and submits via `student_works.json`.
 */
export const commonHomeworkStrategy = {
  name: CHALLENGE_TYPE.COMMON,

  /** Fetches common homework metadata, builds body & attachment, and submits the assignment. */
  async solve(ctx, { session, deps }) {
    const { key, model, log, signal } = ctx;
    const homeworkId = key?.homeworkId;
    let title = String(model?.title || session?.job?.name || '图文作业').trim();
    if (signal?.aborted) throw abortError();

    let meta = null;
    try {
      meta = await deps.api.commonHomework(homeworkId, signal);
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) throw abortError();
      if (error?.code === 401) throw error;
      return {
        status: 'failed',
        title,
        reason: `读取作业失败：${String(error?.message || error).slice(0, 80)}`,
      };
    }

    const dev = deps?.prefs?.data || {};
    title = String(meta?.homework_name || title).trim() || '图文作业';
    if (!dev.devRedoCompleted && isReadOnlySubmitted(meta)) {
      return { status: 'passed', title, alreadyPassed: true };
    }

    const workId = resolveWorkId(meta);
    if (workId && typeof deps?.api?.updateWorkDescription !== 'function') {
      return { status: 'failed', title, reason: '当前环境不支持更新已提交正文' };
    }

    const { content, skipReason } = await resolveSubmissionBody({ meta, title, log, signal }, deps, dev);
    if (skipReason) {
      return { status: 'skipped', title, reason: skipReason };
    }

    const coursesId = String(meta?.course_id || key?.courseId || session?.job?.courseId || deps?.courseId || '').trim();
    if (!workId && !coursesId) {
      return { status: 'failed', title, reason: '缺少课程信息，无法提交' };
    }

    let attachmentId = '';
    if (dev.devSkipCommonAttachment) {
      if (dev.devVerboseLog) log('[DEV] 已跳过 OSS 附件上传', MSG_LEVEL.INFO);
    } else {
      const uploaded = await uploadWorkAttachment({ content, title, meta, signal }, deps);
      attachmentId = uploaded.id;
      if (!attachmentId) {
        if (meta?.must_file === true) {
          return {
            status: 'failed',
            title,
            reason: `附件上传失败：${uploaded.error || '未返回附件编号'}`,
          };
        }
        log(workId ? '附件上传失败，尝试仅更新正文…' : '附件上传失败，尝试直接提交…', MSG_LEVEL.WARN);
      }
    }

    if (dev.devVerboseLog) {
      log(
        `[DEV] mode=${workId ? `update(${workId})` : 'create'} course=${coursesId || '-'} must_file=${Boolean(meta?.must_file)} att=${attachmentId || 'none'}`,
        MSG_LEVEL.INFO,
      );
    }

    const attachmentIds = attachmentId ? [attachmentId] : [];
    const submitted = await submitWorkWithRetry(
      {
        homeworkId,
        workId,
        coursesId,
        content,
        attachmentIds,
        log,
        signal,
      },
      deps,
    );
    if (submitted.ok) {
      return { status: 'passed', title, submitted: true };
    }
    return {
      status: 'failed',
      title,
      reason: `提交失败：${submitted.reason.slice(0, 80)}`,
    };
  },
};

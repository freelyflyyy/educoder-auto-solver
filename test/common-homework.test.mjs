import test from 'node:test';
import assert from 'node:assert/strict';
import { MSG_LEVEL } from '../src/core/constants.js';
import { matchApiBase, resetApiBaseCache } from '../src/core/site.js';
import { isAbortError } from '../src/core/utils.js';
import { Api } from '../src/platform/api.js';
import { Route } from '../src/platform/route.js';
import { createScanner } from '../src/platform/scanner.js';
import { decryptSts, ossSign, uploadAttachment } from '../src/platform/oss.js';
import { createPrefs } from '../src/config/prefs.js';
import { AiRequestError } from '../src/ai/errors.js';
import { CHALLENGE_TYPE, classifyChallenge } from '../src/solver/classifier.js';
import { commonHomeworkStrategy } from '../src/solver/strategies/common-homework.js';
import { createSolver } from '../src/solver/solver.js';

function withGlobals(mocks, fn) {
  const saved = new Map();
  for (const [k, v] of Object.entries(mocks)) {
    saved.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
    Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  }
  return Promise.resolve().then(fn).finally(() => {
    for (const [k, desc] of saved.entries()) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete globalThis[k];
    }
  });
}

async function encryptStsPayload(obj) {
  const encoder = new TextEncoder();
  const key = await globalThis.crypto.subtle.importKey(
    'raw',
    encoder.encode('bf3c199c2470cb477d907b1e0917c17b'),
    { name: 'AES-CBC' },
    false,
    ['encrypt'],
  );
  const cipher = await globalThis.crypto.subtle.encrypt(
    { name: 'AES-CBC', iv: encoder.encode('5183666c72eec9e4') },
    key,
    encoder.encode(JSON.stringify(obj)),
  );
  return Buffer.from(cipher).toString('base64');
}

test('oss.decryptSts, ossSign, and uploadAttachment handle Chinese filenames, dynamic callback, and error guards', async () => {
  const rawCreds = {
    access_key_id: 'STS.testId',
    access_key_secret: 'test-secret-key',
    security_token: 'token-abc',
    bucket: 'educoder-bucket',
    end_point: 'oss-cn-beijing.aliyuncs.com',
    disk_directory: '2026/12',
  };
  const blob = await encryptStsPayload(rawCreds);
  const decrypted = await decryptSts(blob);
  assert.deepEqual(decrypted, rawCreds);

  await assert.rejects(decryptSts(''), /附件上传凭证无效/);
  await assert.rejects(decryptSts('not-base64!!!'), /附件上传凭证无效/);

  const incompleteBlob = await encryptStsPayload({ bucket: 'only-bucket' });
  await assert.rejects(decryptSts(incompleteBlob), /附件上传凭证无效/);

  let capturedReq = null;
  const uploaded = await uploadAttachment({
    creds: decrypted,
    filename: '实验一：需求分析报告.txt',
    content: '正文内容第一行\n第二行',
    mime: 'text/plain; charset=utf-8',
    login: 'user+01',
    apiBase: 'http://10.1.2.3:8080/touge/api',
    request: async req => {
      capturedReq = req;
      return { status: 200, responseText: JSON.stringify({ id: 'att-xyz123' }) };
    },
  });

  assert.equal(uploaded.id, 'att-xyz123');
  assert.equal(capturedReq.method, 'PUT');
  assert.equal(capturedReq.anonymous, true);
  assert.match(capturedReq.url, /^https:\/\/educoder-bucket\.oss-cn-beijing\.aliyuncs\.com\/2026\/12\/.+\.dm$/);

  const callbackJson = JSON.parse(Buffer.from(capturedReq.headers['x-oss-callback'], 'base64').toString('utf8'));
  assert.equal(callbackJson.callbackUrl, 'http://10.1.2.3:8080/touge/api/buckets/callback.json');
  assert.equal(callbackJson.callbackHost, '10.1.2.3:8080');
  assert.ok(callbackJson.callbackBody.includes(`login=${encodeURIComponent('user+01')}`));
  assert.ok(callbackJson.callbackBody.includes(`file_name=${encodeURIComponent('实验一：需求分析报告.txt')}`));

  const callbackVars = JSON.parse(Buffer.from(capturedReq.headers['x-oss-callback-var'], 'base64').toString('utf8'));
  assert.equal(callbackVars['x:id'], '实验一：需求分析报告.txt');

  // Verify signature header matches direct ossSign call
  const keyPath = new URL(capturedReq.url).pathname.slice(1);
  const expectedSig = await ossSign({
    method: 'PUT',
    contentType: 'text/plain; charset=utf-8',
    date: capturedReq.headers.Date,
    ossHeaders: {
      'x-oss-security-token': capturedReq.headers['x-oss-security-token'],
      'x-oss-callback': capturedReq.headers['x-oss-callback'],
      'x-oss-callback-var': capturedReq.headers['x-oss-callback-var'],
    },
    resource: `/${decrypted.bucket}/${keyPath}`,
    secret: decrypted.access_key_secret,
  });
  assert.equal(capturedReq.headers.Authorization, `OSS ${decrypted.access_key_id}:${expectedSig}`);

  // Non-2xx upload status must throw
  await assert.rejects(
    uploadAttachment({
      creds: decrypted,
      filename: 'test.txt',
      content: 'abc',
      apiBase: 'https://www.educoder.net/api',
      request: async () => ({ status: 403, responseText: 'Forbidden' }),
    }),
    /附件上传失败（HTTP 403）/,
  );

  // Aborted upload fails before issuing request
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    uploadAttachment({
      creds: decrypted,
      filename: 'test.txt',
      content: 'abc',
      apiBase: 'https://www.educoder.net/api',
      request: async () => { throw new Error('must not be called'); },
      signal: ac.signal,
    }),
    err => isAbortError(err),
  );
});

test('Route, Scanner, Api.homeworks, and Api.commonHomework handle common homework lifecycle', async () => {
  // 1. Route recognition for common_homework vs shixun_homework
  await withGlobals({
    location: { origin: 'https://www.educoder.net', pathname: '/classrooms/c1/common_homework/987/', search: '', href: 'https://www.educoder.net/classrooms/c1/common_homework/987/' },
  }, () => {
    assert.equal(Route.isCommonHomework(), true);
    assert.equal(Route.isShixunHomework(), false);
    assert.equal(Route.isHomeworkPage(), true);
    assert.equal(Route.homeworkId(), 987);
  });

  // 2. Scanner open() & chain() & homeworkList() for common works
  const scanner = createScanner({
    route: Route,
    api: {
      async homeworks() {
        return [
          { homework_id: 1, name: '未交图文1', kind: 'common', work_status: ['提交作品'] },
          { homework_id: 2, name: '补交图文2', kind: 'common', un_commit_work: true, work_status: ['补交作品'] },
          { homework_id: 3, name: '已交图文3', kind: 'common', un_commit_work: false, work_status: ['查看作品'] },
          { homework_id: 4, name: '可改图文4', kind: 'common', un_commit_work: false, work_status: ['修改作品'] },
        ];
      },
    },
  });
  await withGlobals({
    location: { origin: 'https://www.educoder.net', pathname: '/classrooms/c1/common_homework/1', search: '', href: 'https://www.educoder.net/classrooms/c1/common_homework/1' },
  }, async () => {
    const pinned = await scanner.homeworkList('c1');
    assert.deepEqual(pinned.map(w => w.homework_id), [1]);
    const items = await scanner.chain(pinned[0], 'c1');
    assert.deepEqual(items, [{
      gameId: '',
      common: true,
      homeworkId: 1,
      courseId: 'c1',
      title: '未交图文1',
      passed: false,
    }]);
  });
  await withGlobals({
    location: { origin: 'https://www.educoder.net', pathname: '/classrooms/c1/common_homework/4', search: '', href: 'https://www.educoder.net/classrooms/c1/common_homework/4' },
  }, async () => {
    const editable = await scanner.homeworkList('c1');
    assert.deepEqual(editable.map(w => w.homework_id), [4]);
  });
  await withGlobals({
    location: { origin: 'https://www.educoder.net', pathname: '/classrooms/c1/common_homework/3', search: '', href: 'https://www.educoder.net/classrooms/c1/common_homework/3' },
  }, async () => {
    assert.deepEqual(await scanner.homeworkList('c1'), []);
    const forced = await scanner.homeworkList('c1', null, { includeCompleted: true });
    assert.deepEqual(forced.map(w => w.homework_id), [3]);
  });

  // 3. Api.homeworks, Api.commonHomework, and Api.submitWork via GM_xmlhttpRequest mock
  resetApiBaseCache();
  let mode = 'normal';
  const requests = [];
  await withGlobals({
    document: { cookie: '_educoder_session=s1' },
    location: { origin: 'https://www.educoder.net', pathname: '/classrooms/c1', search: '?zzud=u9' },
    performance: { getEntriesByType: () => [] },
    sessionStorage: { getItem: () => null },
    localStorage: { getItem: () => null },
    GM_xmlhttpRequest: opts => {
      requests.push(opts);
      queueMicrotask(() => {
        const url = new URL(opts.url);
        if (mode === '401' && url.searchParams.get('type') === '1') {
          opts.onload({ status: 200, response: { status: 401 } });
          return;
        }
        if (url.pathname === '/api/courses/c1/homework_commons.json') {
          const type = url.searchParams.get('type');
          opts.onload({
            status: 200,
            response: {
              homeworks: type === '4'
                ? [{ homework_id: 10, name: '实训1' }]
                : [{ homework_id: 20, name: '图文1' }],
            },
          });
          return;
        }
        if (url.pathname === '/api/homework_commons/20.json') {
          opts.onload({ status: 200, response: { homework_id: 20, reference_answer: '参考答案正文' } });
          return;
        }
        if (url.pathname === '/api/homework_commons/20/student_works/new.json') {
          opts.onload({ status: 200, response: { homework_name: '合并标题', must_file: true, course_id: 777, student_work_id: 501 } });
          return;
        }
        if (url.pathname === '/api/homework_commons/20/student_works.json') {
          opts.onload({ status: 200, response: { status: 0 } });
          return;
        }
        if (url.pathname === '/api/student_works/501/update_des.json') {
          opts.onload({ status: 200, response: { status: 0 } });
          return;
        }
        opts.onload({ status: 404, response: {} });
      });
      return { abort() {} };
    },
  }, async () => {
    const works = await Api.homeworks('c1');
    assert.deepEqual(works, [
      { homework_id: 10, name: '实训1', kind: 'shixun' },
      { homework_id: 20, name: '图文1', kind: 'common' },
    ]);

    const merged = await Api.commonHomework(20);
    assert.equal(merged.homework_name, '合并标题');
    assert.equal(merged.must_file, true);
    assert.equal(merged.course_id, 777);
    assert.equal(merged.student_work_id, 501);
    assert.equal(merged.reference_answer, '参考答案正文');

    const submitResp = await Api.submitWork(20, { coursesId: 777, description: '内容', attachmentIds: ['att-1'] });
    assert.equal(submitResp.status, 0);
    const lastPost = requests.at(-1);
    assert.deepEqual(JSON.parse(lastPost.data), {
      coursesId: '777',
      commonHomeworkId: '20',
      description: '内容',
      attachment_ids: ['att-1'],
      type: 3,
    });

    const updateResp = await Api.updateWorkDescription(501, '更新后的正文');
    assert.equal(updateResp.status, 0);
    const updatePost = requests.at(-1);
    assert.equal(new URL(updatePost.url).pathname, '/api/student_works/501/update_des.json');
    assert.deepEqual(JSON.parse(updatePost.data), { description: '更新后的正文' });

    const updateWithAttResp = await Api.updateWorkDescription(501, '含附件正文', ['att-2']);
    assert.equal(updateWithAttResp.status, 0);
    const updateWithAttPost = requests.at(-1);
    assert.deepEqual(JSON.parse(updateWithAttPost.data), {
      description: '含附件正文',
      attachment_ids: ['att-2'],
    });

    mode = '401';
    await assert.rejects(Api.homeworks('c1'), err => err.code === 401);
  });

  assert.equal(matchApiBase('https://www.educoder.net/api/homework_commons/20.json'), 'https://www.educoder.net/api');
  assert.equal(matchApiBase('https://www.educoder.net/api/buckets/get_attachment_token.json'), 'https://www.educoder.net/api');
});

test('commonHomeworkStrategy handles reference answer, AI generation, OSS fallback, must_file, and JobSession logging', async () => {
  const prevLoc = Object.getOwnPropertyDescriptor(globalThis, 'location');
  Object.defineProperty(globalThis, 'location', {
    value: { origin: 'https://www.educoder.net' },
    configurable: true,
    writable: true,
  });

  try {
    // 1. Reference answer + attachment upload + retry on transient -2 submit error via createSolver / JobSession
    const logs = [];
    let submitCalls = 0;
    let submittedPayload = null;
    const solver = createSolver({
      api: {
        async commonHomework() {
          return {
            homework_id: 88,
            homework_name: '实验一：需求分析',
            course_id: 3001,
            reference_answer: '<p>这是参考答案正文</p>',
            must_file: true,
          };
        },
        async attachmentToken() {
          return encryptStsPayload({
            access_key_id: 'ak',
            access_key_secret: 'sk',
            security_token: 'st',
            bucket: 'bkt',
            end_point: 'oss-cn-hangzhou.aliyuncs.com',
          });
        },
        async submitWork(_id, payload) {
          submitCalls += 1;
          submittedPayload = payload;
          if (submitCalls === 1) {
            const err = new Error('平台评测繁忙');
            err.code = -2;
            throw err;
          }
          return { status: 0 };
        },
      },
      session: { zzud: () => 'u-login' },
      request: async () => ({ status: 200, responseText: JSON.stringify({ id: 'att-ok' }) }),
    });

    const outcome = await solver.solve(
      { gameId: '', common: true, homeworkId: 88, courseId: 'c1', title: '实验一' },
      { log: (m, l) => logs.push([m, l]) },
    );
    assert.deepEqual(outcome, { status: 'passed', title: '实验一：需求分析', submitted: true });
    assert.equal(submitCalls, 2);
    assert.equal(submittedPayload.coursesId, '3001');
    assert.equal(submittedPayload.description, '<p>这是参考答案正文</p>');
    assert.deepEqual(submittedPayload.attachmentIds, ['att-ok']);
    assert.equal(logs.filter(([m]) => m.startsWith('→ ')).length, 1);

    // 2. Empty reference_answer falls back to AI, degrades gracefully when attachment is optional
    const prefs = createPrefs();
    prefs.data = { ...prefs.defaults, aiFallback: true };
    let aiSysPromptUsed = '';
    let aiPromptUsed = '';
    const aiRes = await commonHomeworkStrategy.solve(
      {
        key: { gameId: '', homeworkId: 89, courseId: 'c2' },
        model: { title: 'AI 图文关', common: true, paths: [], env: {} },
        detail: null,
        log: () => {},
        signal: null,
      },
      {
        session: { job: { courseId: 'c2' } },
        deps: {
          prefs,
          aiSettings: { ready: () => true, load: () => ({ key: 'k', base: 'https://api.example.com/v1', model: 'm' }) },
          aiClient: {
            async request(_cfg, sys, prompt) {
              aiSysPromptUsed = sys;
              aiPromptUsed = prompt;
              return { content: '1. 步骤一\n2. 步骤二' };
            },
          },
          api: {
            async commonHomework() {
              return {
                homework_id: 89,
                homework_name: 'AI 图文关',
                description: '<p>请说明系统部署流程</p>',
                reference_answer: '<p><br></p>',
                must_file: false,
              };
            },
            async attachmentToken() { throw new Error('token unavailable'); },
            async submitWork(_id, payload) {
              submittedPayload = payload;
              return { status: 0 };
            },
          },
        },
      },
    );
    assert.deepEqual(aiRes, { status: 'passed', title: 'AI 图文关', submitted: true });
    assert.ok(aiSysPromptUsed.includes('在校学生'));
    assert.ok(aiPromptUsed.includes('请说明系统部署流程'));
    assert.ok(aiPromptUsed.includes('学生第一人称'));
    assert.ok(aiPromptUsed.includes('示例产品'));
    assert.equal(aiPromptUsed.includes('包含操作步骤、工具或平台说明、关键参数与结果总结'), false);
    assert.deepEqual(submittedPayload.attachmentIds, []);

    // 3. must_file: true fails explicitly when attachment upload fails (does not submit empty attachments)
    const mustFileRes = await commonHomeworkStrategy.solve(
      {
        key: { gameId: '', homeworkId: 90, courseId: 'c3' },
        model: { title: '必传附件关', common: true, paths: [], env: {} },
        detail: null,
        log: () => {},
        signal: null,
      },
      {
        session: { job: { courseId: 'c3' } },
        deps: {
          api: {
            async commonHomework() {
              return { homework_name: '必传附件关', course_id: 55, reference_answer: '答案', must_file: true };
            },
            async attachmentToken() { throw new Error('OSS 故障'); },
            async submitWork() { throw new Error('must not submit without required attachment'); },
          },
        },
      },
    );
    assert.equal(mustFileRes.status, 'failed');
    assert.match(mustFileRes.reason, /附件上传失败：OSS 故障/);

    // 4. Skips when no reference answer and AI fallback disabled or non-retryable AI error
    prefs.data.aiFallback = false;
    const disabledAiRes = await commonHomeworkStrategy.solve(
      {
        key: { gameId: '', homeworkId: 91, courseId: 'c4' },
        model: { title: '关闭AI关', common: true, paths: [], env: {} },
        detail: null,
        log: () => {},
        signal: null,
      },
      {
        session: { job: { courseId: 'c4' } },
        deps: {
          prefs,
          api: { async commonHomework() { return { homework_name: '关闭AI关', reference_answer: '' }; } },
        },
      },
    );
    assert.equal(disabledAiRes.status, 'skipped');
    assert.match(disabledAiRes.reason, /AI 编程兜底/);

    prefs.data.aiFallback = true;
    let aiAttempts = 0;
    const fatalAiRes = await commonHomeworkStrategy.solve(
      {
        key: { gameId: '', homeworkId: 92, courseId: 'c5' },
        model: { title: 'AI失败关', common: true, paths: [], env: {} },
        detail: null,
        log: () => {},
        signal: null,
      },
      {
        session: { job: { courseId: 'c5' } },
        deps: {
          prefs,
          aiSettings: { ready: () => true, load: () => ({ key: 'k' }) },
          aiClient: {
            async request() {
              aiAttempts += 1;
              throw new AiRequestError('Key 无效', false);
            },
          },
          api: { async commonHomework() { return { homework_name: 'AI失败关', reference_answer: '' }; } },
        },
      },
    );
    assert.equal(aiAttempts, 1);
    assert.equal(fatalAiRes.status, 'skipped');
    assert.match(fatalAiRes.reason, /AI 生成失败/);

    assert.deepEqual(
      classifyChallenge({ common: true }),
      { kind: CHALLENGE_TYPE.COMMON, steps: [CHALLENGE_TYPE.COMMON] },
    );

    // 5. Developer overrides: devScanCompleted, devRedoCompleted, devForceAi, devSkipCommonAttachment, devVerboseLog
    const devPrefs = createPrefs();
    devPrefs.data = {
      ...devPrefs.defaults,
      aiFallback: true,
      devScanCompleted: true,
      devRedoCompleted: true,
      devForceAi: true,
      devSkipCommonAttachment: true,
      devVerboseLog: true,
    };
    const devScanner = createScanner({
      route: Route,
      prefs: devPrefs,
      api: {
        async homeworks() {
          return [
            { homework_id: 1, name: '已完成实训', kind: 'shixun', challenge_count: 2, finished_challenge_count: 2, shixun_identifier: 's1' },
            { homework_id: 2, name: '已交图文', kind: 'common', un_commit_work: false, work_status: ['查看作品'] },
          ];
        },
        async entryGame() { return 'g1'; },
        async detail(gameId) {
          return gameId === 'g1'
            ? { prev_game: null, next_game: 'g2', game: { status: 2 } }
            : { prev_game: 'g1', next_game: null, game: { status: 0 } };
        },
      },
    });
    await withGlobals({
      location: { origin: 'https://www.educoder.net', pathname: '/classrooms/c1', search: '', href: 'https://www.educoder.net/classrooms/c1' },
    }, async () => {
      const works = await devScanner.homeworkList('c1');
      assert.deepEqual(works.map(w => w.homework_id), [1, 2]);
      const chain = await devScanner.chain(works[0], 'c1');
      assert.deepEqual(chain.map(c => c.gameId), ['g1', 'g2']);
    });

    const devLogs = [];
    let devTokenCalled = false;
    let devSubmittedPayload = null;
    const devRes = await commonHomeworkStrategy.solve(
      {
        key: { gameId: '', homeworkId: 99, courseId: 'c6' },
        model: { title: '开发者重做图文', common: true, paths: [], env: {} },
        detail: null,
        log: (m, l) => devLogs.push([m, l]),
        signal: null,
      },
      {
        session: { job: { courseId: 'c6' } },
        deps: {
          prefs: devPrefs,
          aiSettings: { ready: () => true, load: () => ({ key: 'k' }) },
          aiClient: { async request() { return { content: 'AI 强制重写内容' }; } },
          api: {
            async commonHomework() {
              return {
                homework_name: '开发者重做图文',
                course_id: 66,
                un_commit_work: false,
                work_status: ['查看作品'],
                reference_answer: '已有参考答案',
                must_file: true,
              };
            },
            async attachmentToken() { devTokenCalled = true; return ''; },
            async submitWork(_id, payload) { devSubmittedPayload = payload; return { status: 0 }; },
          },
        },
      },
    );
    assert.deepEqual(devRes, { status: 'passed', title: '开发者重做图文', submitted: true });
    assert.equal(devTokenCalled, false);
    assert.equal(devSubmittedPayload.description, 'AI 强制重写内容');
    assert.deepEqual(devSubmittedPayload.attachmentIds, []);
    assert.ok(devLogs.some(([m]) => m.includes('[DEV] 强制使用 AI 生成正文')));
    assert.ok(devLogs.some(([m]) => m.includes('[DEV] 已跳过 OSS 附件上传')));
    assert.ok(devLogs.some(([m]) => m.includes('[DEV] mode=create course=66')));

    // 6. Editable common work (`修改作品` + student_work_id) re-uploads OSS attachment and updates work via updateWorkDescription,
    // while read-only (`查看作品`) short-circuits as alreadyPassed
    let updatedWorkArgs = null;
    let createWorkCalled = false;
    let uploadTokenCalled = false;
    const updateRes = await commonHomeworkStrategy.solve(
      {
        key: { gameId: '', homeworkId: 100, courseId: '' },
        model: { title: '修改图文关', common: true, paths: [], env: {} },
        detail: null,
        log: () => {},
        signal: null,
      },
      {
        session: { job: {} },
        deps: {
          session: { zzud: () => 'u-login' },
          request: async () => ({ status: 200, responseText: JSON.stringify({ id: 'att-updated' }) }),
          api: {
            async commonHomework() {
              return {
                homework_name: '修改图文关',
                student_work_id: 501,
                work_status: ['修改作品'],
                reference_answer: '新的参考正文',
                must_file: true,
              };
            },
            async attachmentToken() {
              uploadTokenCalled = true;
              return encryptStsPayload({
                access_key_id: 'ak',
                access_key_secret: 'sk',
                security_token: 'st',
                bucket: 'bkt',
                end_point: 'oss-cn-hangzhou.aliyuncs.com',
              });
            },
            async submitWork() { createWorkCalled = true; return { status: 0 }; },
            async updateWorkDescription(workId, description, attachmentIds) {
              updatedWorkArgs = { workId, description, attachmentIds };
              return { status: 0 };
            },
          },
        },
      },
    );
    assert.deepEqual(updateRes, { status: 'passed', title: '修改图文关', submitted: true });
    assert.equal(uploadTokenCalled, true);
    assert.equal(createWorkCalled, false);
    assert.deepEqual(updatedWorkArgs, {
      workId: 501,
      description: '新的参考正文',
      attachmentIds: ['att-updated'],
    });

    const updateFallbackLogs = [];
    let updateFallbackArgs = null;
    const updateFallbackRes = await commonHomeworkStrategy.solve(
      {
        key: { gameId: '', homeworkId: 102, courseId: '' },
        model: { title: '修改可选附件关', common: true, paths: [], env: {} },
        detail: null,
        log: (m, l) => updateFallbackLogs.push([m, l]),
        signal: null,
      },
      {
        session: { job: {} },
        deps: {
          api: {
            async commonHomework() {
              return {
                homework_name: '修改可选附件关',
                student_work_id: 503,
                work_status: ['修改作品'],
                reference_answer: '仅更新正文内容',
                must_file: false,
              };
            },
            async attachmentToken() { throw new Error('token unavailable'); },
            async updateWorkDescription(workId, description, attachmentIds) {
              updateFallbackArgs = { workId, description, attachmentIds };
              return { status: 0 };
            },
          },
        },
      },
    );
    assert.deepEqual(updateFallbackRes, { status: 'passed', title: '修改可选附件关', submitted: true });
    assert.deepEqual(updateFallbackArgs, {
      workId: 503,
      description: '仅更新正文内容',
      attachmentIds: [],
    });
    assert.ok(updateFallbackLogs.some(([m]) => m.includes('附件上传失败，尝试仅更新正文')));

    const readOnlyRes = await commonHomeworkStrategy.solve(
      {
        key: { gameId: '', homeworkId: 101, courseId: 'c1' },
        model: { title: '只读图文关', common: true, paths: [], env: {} },
        detail: null,
        log: () => {},
        signal: null,
      },
      {
        session: { job: {} },
        deps: {
          api: {
            async commonHomework() {
              return {
                homework_name: '只读图文关',
                student_work_id: 502,
                un_commit_work: false,
                work_status: ['查看作品'],
              };
            },
          },
        },
      },
    );
    assert.deepEqual(readOnlyRes, { status: 'passed', title: '只读图文关', alreadyPassed: true });
  } finally {
    if (prevLoc) Object.defineProperty(globalThis, 'location', prevLoc);
    else delete globalThis.location;
  }
});

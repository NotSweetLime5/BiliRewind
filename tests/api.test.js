// node --test tests/api.test.js
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');

function worker(fetchImpl = fetch) {
  const state = { granted: true };
  const chrome = {
    permissions: { contains: async () => state.granted },
    storage: { local: {
      get: async () => ({ ai: state.ai, noImagesAt: state.noImagesAt }),
      set: async values => Object.assign(state, values),
      onChanged: { addListener() {} }
    } },
    action: { onClicked: { addListener() {} } },
    runtime: { id: 'test', onMessage: { addListener(fn) { state.handle = fn; } } }
  };
  const context = vm.createContext({ chrome, URL, AbortSignal, fetch: fetchImpl, importScripts: load });
  function load(name) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../BiliRewind', name), 'utf8'), context);
  }
  load('background.js');
  const sender = { id: 'test', tab: { id: 2 }, frameId: 0, url: 'https://live.bilibili.com/123?from=abc' };
  state.send = (message = {}, overrides = {}) => new Promise(resolve => {
    const async = state.handle({ type: 'peak', lines: ['太精彩', '残血反杀'], createdAt: 10, ...message },
      { ...sender, ...overrides }, resolve);
    if (!async) resolve(undefined);
  });
  state.endpoint = context.endpointFor;
  return state;
}

const config = { base: 'https://example.org/v1', model: 'strata', key: 'test-key-only', enabledAt: 5 };

test('规范化兼容地址，拒绝公网明文和带凭据的地址', () => {
  const { endpoint } = worker();
  for (const suffix of ['', '/', '/v1/', '/v1/chat/completions']) {
    const endpointInfo = endpoint('http://192.168.0.10:8080' + suffix);
    assert.equal(endpointInfo.base, 'http://192.168.0.10:8080/v1');
    assert.equal(endpointInfo.origin, 'http://192.168.0.10/*');
  }
  assert.equal(endpoint('https://example.org/api/v2/').base, 'https://example.org/api/v2');
  for (const bad of ['https://*', 'http://example.org', 'file:///tmp', 'https://u:p@example.org', 'https://example.org?key=x']) {
    assert.throws(() => endpoint(bad));
  }
});

test('未配置、配置前的弹幕、域名或正文无效、权限撤回时没有网络请求', async () => {
  let calls = 0;
  const w = worker(() => { calls++; });
  assert.equal(await w.send(), null);
  w.ai = config;
  assert.equal(await w.send({ createdAt: 3 }), null);
  assert.equal(await w.send({}, { frameId: 1 }), undefined);
  assert.equal(await w.send({}, { url: 'https://live.bilibili.com.example.org/123' }), undefined);
  assert.equal(await w.send({ lines: Array(33).fill('a') }), undefined);
  assert.equal(await w.send({ lines: ['a', 'b'.repeat(81)] }), undefined);
  w.granted = false;
  assert.equal((await w.send()).failed, true);
  assert.equal(calls, 0);
});

test('本机模拟 Strata，检查真实 POST 路径、认证、正文和结果', async t => {
  let request;
  const server = http.createServer(async (req, res) => {
    let text = '';
    req.setEncoding('utf8');
    for await (const chunk of req) text += chunk;
    request = { method: req.method, path: req.url, auth: req.headers.authorization, body: JSON.parse(text) };
    res.end(JSON.stringify({ choices: [{ message: { reasoning_content: '不显示', content:
      JSON.stringify({ highlight: true, title: '高光时刻', summary: '观众热议反杀。' }) } }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const w = worker();
  w.ai = { ...config, base: 'http://127.0.0.1:' + server.address().port + '/v1', model: 'qwen3.8-test' };
  const result = await w.send({ url: 'https://example.org', key: 'ignored' });
  assert.equal(request.method, 'POST');
  assert.equal(request.path, '/v1/chat/completions');
  assert.equal(request.auth, 'Bearer ' + config.key);
  assert.equal(request.body.model, w.ai.model);
  assert.equal(request.body.reasoning_effort, 'none');
  assert.equal(request.body.response_format.type, 'json_object');
  assert.deepEqual(JSON.parse(request.body.messages[1].content), ['太精彩', '残血反杀']);
  assert.deepEqual({ ...result }, { title: '高光时刻', summary: '观众热议反杀。' });
});

test('接口错误、超时、不合规的输出只向页面返回失败标记', async () => {
  for (const response of [
    () => new Response(config.key, { status: 401 }),
    () => new Response('限流', { status: 429 }),
    () => { throw new DOMException('timeout', 'TimeoutError'); },
    () => Response.json({ choices: [] }),
    () => Response.json({ choices: [{ message: { content: JSON.stringify({ highlight: true, title: config.key, summary: 'text' }) } }] })
  ]) {
    const w = worker(response);
    w.ai = config;
    assert.deepEqual({ ...await w.send() }, { failed: true });
  }
});

test('普通兼容模型不带 Strata 参数，关闭时丢弃未完成的结果', async () => {
  let options;
  const w = worker((url, opts) => {
    options = opts;
    w.ai = undefined;
    return Response.json({ choices: [{ message: { content: '{"highlight":true,"title":"测试","summary":"不应显示"}' } }] });
  });
  w.ai = { ...config, model: 'other' };
  assert.equal(await w.send(), null);
  assert.equal(options.redirect, 'error');
  assert.equal(options.credentials, 'omit');
  assert.equal('reasoning_effort' in JSON.parse(options.body), false);
});

const imagePeak = { visionVersion: 5, image: 'data:image/jpeg;base64,/9j/2Q==' };
const answer = extra => Response.json({ choices: [{ message: {
  content: JSON.stringify({ highlight: true, title: '极限反杀', summary: '观众热议反杀。', ...extra })
} }] });

test('开启时同一条消息包含弹幕和一个内嵌图片，保留模型返回的细节用于识别图文总结', async () => {
  const contents = [];
  const w = worker((url, opts) => {
    contents.push(JSON.parse(opts.body).messages[1].content);
    return answer({ view: 'seen', evidence: '红方基地被摧毁' });
  });
  w.ai = config;
  assert.equal(await w.send({ type: 'vision' }), 0);
  await w.send(imagePeak);
  w.ai = { ...config, vision: true };
  assert.equal(await w.send({ type: 'vision' }), 5);
  await w.send({ ...imagePeak, visionVersion: 4 });
  await w.send({ ...imagePeak, image: 'https://example.org/pic.jpg' });
  await w.send({ ...imagePeak, image: imagePeak.image + 'a'.repeat(640000) });
  assert.ok(contents.every(content => typeof content === 'string'));
  const result = await w.send(imagePeak);
  assert.equal(result.evidence, '红方基地被摧毁');
  const [text, photo] = contents.at(-1);
  assert.deepEqual(JSON.parse(text.text), ['太精彩', '残血反杀']);
  assert.deepEqual(photo, { type: 'image_url', image_url: { url: imagePeak.image } });
});

test('明确拒图时仅补发一次纯弹幕，记住降级，配置更新后可再次尝试', async () => {
  const modes = [];
  const w = worker((url, opts) => {
    const visual = Array.isArray(JSON.parse(opts.body).messages[1].content);
    modes.push(visual);
    return visual ? new Response('This model does not support image inputs', { status: 400 }) : answer();
  });
  w.ai = { ...config, vision: true };
  assert.equal((await w.send(imagePeak)).title, '极限反杀');
  assert.equal(await w.send({ type: 'vision' }), 0);
  await w.send(imagePeak);
  assert.deepEqual(modes, [true, false, false]);
  w.ai = { ...w.ai, enabledAt: 8 };
  assert.equal(await w.send({ type: 'vision' }), 8);
});

test('模型自述未收到图片时复用弹幕摘要，模糊画面不会永久禁用图片', async () => {
  for (const view of ['missing', 'unclear', 'seen']) {
    let calls = 0;
    const w = worker(() => { calls++; return answer({ view }); });
    w.ai = { ...config, vision: true };
    const result = await w.send(imagePeak);
    assert.equal(result.evidence, undefined);
    assert.equal(result.summary, '观众热议反杀。');
    assert.equal(calls, 1);
    assert.equal(await w.send({ type: 'vision' }), view === 'missing' ? 0 : 5);
  }
});

test('模型只报告无法读图时补发纯文字，接口拒图后若用户停用则不补发', async () => {
  for (const disabled of [false, true]) {
    let calls = 0;
    const w = worker(() => {
      calls++;
      if (disabled) w.ai = undefined;
      return calls === 1 ? Response.json({ choices: [{ message: { content: '{"view":"missing"}' } }] }) : answer();
    });
    w.ai = { ...config, vision: true };
    const result = await w.send(imagePeak);
    assert.equal(calls, disabled ? 1 : 2);
    if (disabled) assert.equal(result, null);
    else assert.equal(result.title, '极限反杀');
  }
});

test('限流、认证失败、超时和无关请求错误不重试，不误判模型能力', async () => {
  for (const status of [400, 401, 403, 429, 503, 0]) {
    let calls = 0;
    const w = worker(() => {
      calls++;
      if (!status) throw new DOMException('timeout', 'TimeoutError');
      return new Response('invalid model', { status });
    });
    w.ai = { ...config, vision: true };
    assert.equal((await w.send(imagePeak)).failed, true);
    assert.equal(calls, 1);
    assert.equal(await w.send({ type: 'vision' }), 5);
  }
});

test('模型可明确否决看点，不要求提供标题，缺失或非布尔判断按协议错误处理', async () => {
  for (const highlight of [false, 'false', undefined]) {
    const w = worker((url, opts) => {
      assert.match(JSON.parse(opts.body).messages[0].content, /highlight/);
      return answer({ highlight, title: highlight === false ? '' : '标题' });
    });
    w.ai = config;
    assert.deepEqual({ ...await w.send() }, highlight === false ? { highlight: false } : { failed: true });
  }
});

test('纯画面仅允许有效授权图像，必须看清事件，拒图不会补发空文字请求', async () => {
  for (const view of ['seen', 'unclear', 'missing', 'rejected']) {
    let calls = 0;
    const w = worker((url, opts) => {
      calls++;
      assert.ok(Array.isArray(JSON.parse(opts.body).messages[1].content));
      return view === 'rejected' ? new Response('unsupported image', { status: 400 }) : answer({ view, evidence: '胜利标志' });
    });
    const peak = { ...imagePeak, lines: [], visualOnly: true };
    w.ai = config;
    assert.ok(!await w.send(peak));
    w.ai = { ...config, vision: true };
    assert.ok(!await w.send({ ...peak, visionVersion: 4 }));
    assert.ok(!await w.send({ ...peak, image: '' }));
    assert.equal(calls, 0);
    const result = await w.send(peak);
    assert.equal(result?.title, view === 'seen' ? '极限反杀' : undefined);
    assert.equal(calls, 1);
    assert.equal(await w.send({ type: 'vision' }), ['missing', 'rejected'].includes(view) ? 0 : 5);
  }
});

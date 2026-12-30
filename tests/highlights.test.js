// 用可控的媒体时间和缩略图运行真实内容脚本，不访问直播间或模型。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const script = new vm.Script(fs.readFileSync(path.join(__dirname, '../BiliRewind/highlights.js'), 'utf8'));
const chat = (name, n) => Array.from({ length: n }, (_, i) => name + i);
const accept = { title: '逆转', summary: '比分翻转', evidence: '比分变化' };

async function room({ vision = false, judge = () => accept, pixels = () => 0 } = {}) {
  let init, tick, receive, dispose;
  const cards = [], requests = [], heat = [];
  const live = { currentTime: 0, videoWidth: 1280, videoHeight: 720, readyState: 4 };
  const slider = { min: 0, addEventListener() {} };
  const host = {
    matches: () => true, closest: () => true, isConnected: true,
    shadowRoot: { querySelector: () => slider }, parentElement: { querySelector: () => live },
    addEventListener(type, fn) { if (type === 'rewind-dispose') dispose = fn; },
    dispatchEvent({ type, detail }) {
      if (type === 'rewind-peak') cards.push(JSON.parse(detail));
      if (type === 'rewind-heat') heat.push(JSON.parse(detail));
    }
  };
  const document = {
    addEventListener(type, fn) { init = fn; },
    querySelector: () => ({ isConnected: true }),
    createElement: () => ({
      getContext: () => ({
        drawImage() {}, fillText() {}, fillRect() {},
        getImageData(x, y, width, height) {
          const data = new Uint8ClampedArray(width * height * 4);
          for (let i = 0; i < width * height; i++) {
            const p = pixels(live.currentTime, (i % width) / width, Math.floor(i / width) / height);
            data.set([p, p, p, 255], i * 4);
          }
          return { data };
        }
      }),
      toDataURL: () => 'data:image/jpeg;base64,/9j/2Q=='
    })
  };
  const runtime = { id: 'fixture', async sendMessage(message) {
    if (message.type === 'vision') return vision ? 1 : 0;
    requests.push(message);
    return judge(message);
  } };
  script.runInNewContext({
    location: { pathname: '/123' }, document, chrome: { runtime }, CustomEvent,
    MutationObserver: class { constructor(fn) { receive = fn; } observe() {} disconnect() {} },
    setInterval(fn) { tick = fn; }, clearInterval() {}
  });
  init({ target: host });
  await new Promise(setImmediate);
  function at(time, lines = []) {
    live.currentTime = time;
    tick();
    if (lines.length) receive([{ addedNodes: lines.map(text => ({ matches: () => true, getAttribute: () => text })) }]);
  }
  return { cards, requests, heat, slider, at, dispose, flush: () => new Promise(setImmediate) };
}

test('同一波弹幕跨越任意固定分桶边界仍只触发一次', async () => {
  let triggered = 0;
  for (let i = 0; i < 50; i++) {
    const r = await room();
    for (let j = 0; j < 6; j++) r.at(60 + i / 10 + j / 2, ['精彩' + j]);
    for (let t = 68; t <= 100; t++) r.at(t);
    await r.flush();
    if (r.requests.length === 1 && r.cards.length === 1) triggered++;
  }
  assert.equal(triggered, 50);
});

test('不同高峰独立审核，卡顿被否决，热力图不受影响', async () => {
  const r = await room({ judge: m => m.lines[0].includes('卡顿') ? { highlight: false } : accept });
  r.at(61, chat('反杀', 6));
  r.at(76, chat('卡顿', 7));
  r.at(105);
  await r.flush();
  assert.equal(r.requests.length, 2);
  assert.equal(r.cards.length, 1);
  assert.equal(r.cards[0].time, 61);
  assert.equal(r.heat.at(-1).count, 7);
});

test('未配置和接口失败时保留本地摘要，刷屏不触发', async () => {
  for (const result of [null, { failed: true }]) {
    const r = await room({ judge: () => result });
    r.at(1, Array(18).fill('刷屏'));
    r.at(61, chat('极限反杀', 6));
    r.at(95);
    await r.flush();
    assert.equal(r.cards.length, 1);
    assert.match(r.cards[0].title, /反杀/);
  }
});

const score = (time, x, y) => time >= 12 && x > 0.35 && x < 0.65 && y < 0.15 ? 220 : 40;
test('零弹幕持续出现比分区域变化，图片通过后才发布看点', async () => {
  let approve;
  const r = await room({ vision: true, pixels: score, judge: () => new Promise(resolve => { approve = resolve; }) });
  for (let i = 1; i <= 45; i++) r.at(i);
  assert.equal(r.requests.length, 1);
  assert.equal(r.requests[0].lines.length, 0);
  assert.match(r.requests[0].image, /^data:image\/jpeg/);
  assert.equal(r.cards.length, 0);
  approve(accept);
  await r.flush();
  assert.equal(r.cards.length, 1);
  assert.equal(r.cards[0].ai.title, '逆转');
  assert.equal(r.cards[0].count, 0);
});

test('关闭画面、静止、单帧闪烁、全屏切色和连续变化不会单独送审', async () => {
  for (const pixels of [null, () => 0, (t, x, y) => score(t < 14 ? t : 0, x, y),
    t => t < 12 ? 20 : 230, t => Math.floor(t / 2) % 2 * 130]) {
    const r = await room({ vision: !!pixels, pixels: pixels || score });
    for (let i = 1; i <= 40; i++) r.at(i);
    assert.equal(r.requests.length, 0);
  }
});

test('相近的画面和弹幕合并送审，过期、卸载或否决后不出卡片', async () => {
  for (const action of ['accept', 'expire', 'dispose', 'decline']) {
    let finish;
    const r = await room({ vision: true, pixels: score, judge: () => new Promise(resolve => { finish = resolve; }) });
    for (let t = 1; t <= 45; t++) r.at(t, t === 17 ? chat('精彩反杀', 8) : []);
    assert.equal(r.requests.length, 1);
    assert.ok(r.requests[0].image && r.requests[0].lines.length === 8);
    if (action === 'expire') r.slider.min = 30;
    if (action === 'dispose') r.dispose();
    finish(action === 'decline' ? { highlight: false } : accept);
    await r.flush();
    assert.equal(r.cards.length, action === 'accept' ? 1 : 0);
  }
});

test('长时间递增的弹幕热潮不会无限推迟审核或反复调用', async () => {
  const r = await room();
  for (let t = 60; t <= 90; t++) r.at(t, chat('逆转', 6 + t - 60));
  await r.flush();
  assert.equal(r.requests.length, 1);
  assert.ok(r.requests[0].lines.length <= 32);
  r.at(130);
  await r.flush();
  assert.equal(r.cards.length, 1);
});

test('纯画面遇到服务失败或没有可确认的视觉内容时不生成本地假看点', async () => {
  for (const result of [null, { failed: true }, { title: '猜测', summary: '看不清' }]) {
    const r = await room({ vision: true, pixels: score, judge: () => result });
    for (let t = 1; t <= 40; t++) r.at(t, t === 13 ? ['有人吗'] : []);
    await r.flush();
    assert.equal(r.requests.length, 1);
    assert.equal(r.requests[0].lines[0], '有人吗');
    assert.equal(r.cards.length, 0);
  }
});

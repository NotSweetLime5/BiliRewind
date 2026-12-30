'use strict';

const $ = selector => document.querySelector(selector);
const form = $('form'), fields = $('fieldset'), base = $('#base'), model = $('#model'), key = $('#key');
const test = $('#test'), clear = $('#clear'), statusLine = $('#status');
const vision = $('#vision');
let saved;

function show(text, error = false) {
  statusLine.textContent = text;
  statusLine.classList.toggle('error', error);
}
function setForm(ai, noImagesAt) {
  saved = ai;
  form.reset();
  if (ai) {
    base.value = ai.base;
    model.value = ai.model;
  }
  key.placeholder = ai ? '密钥已保存，留空沿用' : '粘贴自己的密钥，无需 Bearer 前缀';
  vision.checked = ai?.vision === true;
  const fallback = vision.checked && noImagesAt === ai.enabledAt;
  $('#fallback').hidden = !fallback;
  $('#mode').textContent = !ai ? '本地提取' : vision.checked && !fallback ? '图文优先' : '弹幕总结';
  clear.hidden = test.disabled = !ai;
  $('#http').hidden = !/^http:/i.test(base.value);
  fields.disabled = false;
}
async function init() {
  await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
  const { ai, noImagesAt } = await chrome.storage.local.get(['ai', 'noImagesAt']);
  setForm(ai, noImagesAt);
}
init().catch(() => show('无法访问扩展存储，请重新加载扩展。', true));

form.oninput = event => {
  if (event.target === base || event.target === model) vision.checked = false;
  $('#http').hidden = !/^http:/i.test(base.value);
  test.disabled = true;
  show('尚未保存。');
};

form.onsubmit = async event => {
  event.preventDefault();
  try {
    const endpoint = endpointFor(base.value);
    const apiKey = key.value.trim() || (saved?.base === endpoint.base && saved.key);
    if (!apiKey || !/^[!-~]+$/.test(apiKey)) throw new Error('请填写此接口的 API Key，去掉 Bearer 前缀和空格。');
    if (!model.value.trim()) throw new Error('请填写模型 ID。');
    const next = { base: endpoint.base, model: model.value.trim(), key: apiKey, vision: vision.checked };
    fields.disabled = true;
    const granted = await chrome.permissions.request({ origins: [endpoint.origin] });
    if (!granted) throw new Error('未获得接口访问权限，原设置保持不变。');
    const previous = saved && endpointFor(saved.base).origin;
    next.enabledAt = Date.now();
    await chrome.storage.local.set({ ai: next });
    setForm(next);
    if (previous && previous !== endpoint.origin) await chrome.permissions.remove({ origins: [previous] });
    show('已启用自动筛选。模型通过后显示看点，接口失败时保留本地弹幕看点。');
  } catch (error) {
    show(error.message, true);
  } finally {
    fields.disabled = false;
  }
};
test.onclick = async () => {
  fields.disabled = true;
  show('正在测试…');
  try {
    const result = await generateHighlight(saved, ['这波反杀太精彩了', '残血反杀！', '好极限']);
    show(result.highlight === false ? '测试成功 · 模型判定示例不构成看点。' : '测试成功 · ' + result.title + '　' + result.summary);
  } catch (error) {
    show(error.message, true);
  } finally {
    fields.disabled = false;
  }
};
clear.onclick = async () => {
  fields.disabled = true;
  try {
    const { origin } = endpointFor(saved.base);
    await chrome.storage.local.remove(['ai', 'noImagesAt']);
    setForm(null);
    await chrome.permissions.remove({ origins: [origin] });
    show('密钥已删除，后续看点仅使用本地提取。');
  } catch {
    show('操作未完全成功，请检查扩展设置和网站权限。', true);
  } finally {
    fields.disabled = false;
  }
};

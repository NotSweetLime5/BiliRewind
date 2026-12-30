'use strict';
importScripts('api.js');

chrome.action.onClicked.addListener(() => chrome.runtime.openOptionsPage());

// 与当前保存的配置绑定。再次保存（包括换模型或地址）后，允许重新尝试。
async function getConfig() {
  const { ai, noImagesAt } = await chrome.storage.local.get(['ai', 'noImagesAt']);
  if (!ai?.key) return null;
  return { ...ai, visual: ai.vision === true && ai.enabledAt !== noImagesAt };
}

// 只通知本扩展已加载的内容脚本重新读取开关，不下发密钥或地址。
chrome.storage.local.onChanged.addListener(async changes => {
  if (!changes.ai && !changes.noImagesAt) return;
  for (const tab of await chrome.tabs.query({})) {
    if (tab.id != null) chrome.tabs.sendMessage(tab.id, { type: 'vision-changed' }).catch(() => {});
  }
});

async function summarizePeak({ lines, createdAt, image, visionVersion, visualOnly }) {
  const ai = await getConfig();
  if (!ai || createdAt < ai.enabledAt) return null;
  // 发送前再次检查当前配置。只接受当前版本采集的、大小受限的内嵌 JPEG。
  const visual = ai.visual && ai.enabledAt === visionVersion &&
    typeof image === 'string' && image.length <= 640000 && /^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]+=*$/.test(image);
  if (visualOnly && !visual) return null;
  let result;
  try {
    result = await generateHighlight(ai, lines, visual ? image : undefined, visualOnly);
  } catch (error) {
    if (!(error instanceof ImageRejected)) throw error;
    // 纯文本接口可能在模型收到请求之前就拒绝整个请求。
    if ((await getConfig())?.enabledAt !== ai.enabledAt) return null;
    await chrome.storage.local.set({ noImagesAt: ai.enabledAt });
    if (visualOnly) return null;
    result = await generateHighlight(ai, lines);
  }
  const { ai: current } = await chrome.storage.local.get('ai');
  if (current?.enabledAt !== ai.enabledAt) return null;
  // 模型自行给出了纯弹幕摘要时直接复用，无需第二次请求。
  if (result.missing) await chrome.storage.local.set({ noImagesAt: ai.enabledAt });
  return result;
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id || !sender.tab || sender.frameId !== 0 ||
      !/^https:\/\/live\.bilibili\.com\/(?:blanc\/)?\d+\/?(?:[?#]|$)/.test(sender.url)) return;
  if (message?.type === 'options') {
    chrome.runtime.openOptionsPage();
    return;
  }
  if (message?.type === 'vision') {
    getConfig().then(ai => reply(ai?.visual ? ai.enabledAt : 0), () => reply(0));
    return true;
  }
  const lines = message?.lines;
  if (message?.type !== 'peak' || !Number.isFinite(message.createdAt) ||
      !Array.isArray(lines) || (lines.length < 2 && message.visualOnly !== true) || lines.length > 32 ||
      lines.some(line => typeof line !== 'string' || !line.trim() || line.length > 80)) return;
  summarizePeak(message).then(reply, () => reply({ failed: true }));
  return true;
});

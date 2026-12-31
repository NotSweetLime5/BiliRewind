// 页面只派发一个任务，复用工作线程。负载改变时只传状态，原片 Blob 不重复发送。
export function background(compact, bundle) {
  let worker, idle, disabled = false;
  function release() {
    worker?.terminate();
    worker = null;
    clearTimeout(idle);
  }
  window.addEventListener('pagehide', () => { if (idle) release(); });

  return async (init, parts, cancelled, options) => {
    if (!options?.paused || disabled) return compact(init, parts, cancelled, options);
    clearTimeout(idle);
    idle = null;
    if (!worker) {
      const url = URL.createObjectURL(new Blob(['(', bundle.toString(), ')()'], { type: 'text/javascript' }));
      try {
        worker = new Worker(url, { name: 'BiliRewind' });
      } catch {
        disabled = true;
        return compact(init, parts, cancelled, options);
      } finally {
        URL.revokeObjectURL(url);
      }
    }
    const { paused, slow, pacing, ...settings } = options;
    const state = () => ({ paused: paused(), slow: slow(), pacing: pacing() });
    const result = await new Promise((resolve, reject) => {
      let last = state();
      const poll = setInterval(() => {
        if (cancelled()) {
          release();
          finish({});
          return;
        }
        const next = state();
        if (next.slow !== last.slow || next.paused !== last.paused || next.pacing !== last.pacing) {
          worker.postMessage({ state: next });
          last = next;
        }
      }, 60);
      const timeout = setTimeout(() => {
        release();
        finish({ error: '编码超时' });
      }, 45000);
      function finish(message) {
        clearInterval(poll);
        clearTimeout(timeout);
        if (worker) {
          worker.onmessage = worker.onerror = worker.onmessageerror = null;
          idle = setTimeout(release, 20000);
        }
        if (message.error) reject(new Error(message.error));
        else resolve(message);
      }
      worker.onmessage = event => finish(event.data);
      worker.onerror = worker.onmessageerror = () => finish({ unavailable: true });
      try {
        worker.postMessage({ init, parts, settings, state: last });
      } catch {
        finish({ unavailable: true });
      }
    });
    if (result.unavailable) {
      // 页面策略禁止 Blob Worker 或线程内没有 WebCodecs 时，沿用可暂停的本地路径。
      disabled = true;
      release();
      if (!cancelled()) return compact(init, parts, cancelled, options);
    }
    return result.clip;
  };
}

export function listen(compact) {
  let state;
  self.onmessage = async ({ data }) => {
    state = data.state;
    if (!data.init) return;
    if (!self.VideoEncoder || !self.VideoDecoder || !self.OffscreenCanvas) {
      self.postMessage({ unavailable: true });
      return;
    }
    try {
      const clip = await compact(data.init, data.parts, () => false, {
        ...data.settings, paused: () => state.paused, slow: () => state.slow, pacing: () => state.pacing
      });
      self.postMessage({ clip });
    } catch {
      self.postMessage({ error: '编码失败' });
    }
  };
}

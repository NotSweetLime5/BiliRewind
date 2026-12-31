(() => {
  'use strict';
  if (!/^\/(?:blanc\/)?\d+\/?$/.test(location.pathname)) return;

  // 对每个高峰最多 32 条不同的弹幕做 TextRank。相似度使用相邻两字的重合度，
  // 选中心句和一条有补充信息的发言，不推断画面里发生了什么。
  function summarize(lines) {
    const messages = [...lines];
    const words = messages.map(text => {
      const chars = [...text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')];
      return new Set(chars.slice(1).map((c, i) => chars[i] + c));
    });
    const links = words.map((a, i) => words.map((b, j) => {
      if (i === j || !a.size || !b.size) return 0;
      let same = 0;
      for (const w of a) if (b.has(w)) same++;
      return same / Math.sqrt(a.size * b.size);
    }));
    const sums = links.map(row => row.reduce((a, b) => a + b, 0) || 1);
    let scores = words.map(() => 1);
    for (let i = 0; i < 10; i++) {
      scores = links.map(row => 0.15 + 0.85 * row.reduce((s, w, j) => s + w * scores[j] / sums[j], 0));
    }
    const ranked = messages.map((_, i) => i).sort((a, b) => scores[b] - scores[a] || words[b].size - words[a].size);
    const first = ranked[0];
    const other = ranked.find(i => i !== first && links[first][i] < 0.8);
    // 从中心句提取多条发言共同提到的短语，优先使用较完整的词组。
    let topic = '', best = 0;
    for (const token of messages[first].match(/[\p{L}\p{N}]+/gu) || []) {
      for (let i = 0; i < token.length - 1; i++) {
        for (let n = 2; n <= 8 && i + n <= token.length; n++) {
          const phrase = token.slice(i, i + n);
          const count = messages.filter(line => line.includes(phrase)).length;
          if (count < 2) break;
          const score = count * Math.sqrt(n);
          if (score > best) { best = score; topic = phrase; }
        }
      }
    }
    return topic
      ? { title: '热议「' + topic + '」', quote: messages[first] }
      : { title: messages[first], quote: messages[other] };
  }

  // 比较变化前后各两帧。寻找从稳定状态切换到另一稳定状态的局部区域，
  // 如比分牌或结算提示。只负责提名，不在本地猜测画面含义。
  function visualChange(frames) {
    if (frames.length < 4) return false;
    const recent = frames.slice(-4);
    if (recent.some(f => !f.pixels) || recent[3].time - recent[0].time > 9) return false;
    const [a, b, c, d] = recent.map(f => f.pixels);
    const delta = (x, y, i) => Math.abs(x[i] - y[i]) +
      Math.abs(x[i + 1] - y[i + 1]) + Math.abs(x[i + 2] - y[i + 2]);
    // 48×27 缩略图按 6×3 分区，限制散点噪声和全屏切换。
    const regions = new Uint8Array(8 * 9);
    let changed = 0, stable = 0;
    for (let i = 0; i < b.length; i += 4) {
      if (delta(b, c, i) < 144) continue;
      changed++;
      if (delta(a, b, i) > 60 || delta(c, d, i) > 60) continue;
      const cell = Math.floor(i / 4 / 144) * 8 + Math.floor((i / 4 % 48) / 6);
      regions[cell]++;
      stable++;
    }
    return changed < 48 * 27 * 0.65 && stable >= 12 && regions.some(n => n >= 7);
  }

  // 只采样原播放器的已解码画面。短暂保留最近 8 帧，避免回看或请求延迟导致图文错位。
  function frameSampler(live) {
    const width = 576, height = 324;
    const frames = [];
    const probe = document.createElement('canvas');
    probe.width = 48;
    probe.height = 27;
    const ctx = probe.getContext('2d', { willReadFrequently: true });
    let lastVisual = -Infinity;
    function sample(time) {
      if (live.paused || live.seeking || live.readyState < 2 || !live.videoWidth || !live.videoHeight) return;
      if (frames.length && time - frames.at(-1).time < 2) return;
      const canvas = frames.length === 8 ? frames.shift().canvas : document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const scale = Math.min(width / live.videoWidth, height / live.videoHeight);
      const w = live.videoWidth * scale, h = live.videoHeight * scale;
      try {
        canvas.getContext('2d').drawImage(live, (width - w) / 2, (height - h) / 2, w, h);
        const frame = { time, canvas, createdAt: Date.now() };
        frames.push(frame);
        ctx.drawImage(canvas, 0, 0, probe.width, probe.height);
        frame.pixels = ctx.getImageData(0, 0, probe.width, probe.height).data;
        if (time - lastVisual >= 20 && visualChange(frames)) {
          lastVisual = time;
          const event = frames.at(-2);
          return { time: event.time, createdAt: event.createdAt, visualOnly: true };
        }
      } catch { /* 当前帧不可读时跳过。 */ }
    }
    function collage(time, visualOnly) {
      const selected = [];
      for (const offset of visualOnly ? [-4, -2, 0, 2] : [-8, -4, 0, 4]) {
        const target = time + offset;
        const nearest = frames.reduce((best, frame) =>
          Math.abs(frame.time - target) < Math.abs(best.time - target) ? frame : best, { time: Infinity });
        if (Math.abs(nearest.time - target) <= 1.8) selected.push(nearest);
      }
      if (!selected.length) return;
      const canvas = document.createElement('canvas');
      canvas.width = width * Math.min(2, selected.length);
      canvas.height = height * Math.ceil(selected.length / 2);
      try {
        const ctx = canvas.getContext('2d');
        selected.forEach((frame, i) => {
          const x = i % 2 * width, y = Math.floor(i / 2) * height;
          ctx.drawImage(frame.canvas, x, y);
          ctx.fillStyle = '#000b';
          ctx.fillRect(x, y, 76, 26);
          ctx.fillStyle = '#fff';
          ctx.font = '16px monospace';
          const delta = Math.round(frame.time - time);
          ctx.fillText('T' + (delta >= 0 ? '+' : '') + delta + 's', x + 8, y + 19);
        });
        const jpeg = canvas.toDataURL('image/jpeg', 0.78);
        if (jpeg.length <= 640000 && jpeg.startsWith('data:image/jpeg;base64,')) return jpeg;
      } catch { /* 跨域或受保护的画面无法导出，保留纯弹幕路径。 */ }
    }
    return { sample, collage };
  }

  // 热力图仍按固定 5 秒绘制。看点单独使用每秒移动的 5 秒窗口。
  function monitorChat(live, host) {
    const step = 5;
    const seconds = [];
    const slider = host.shadowRoot.querySelector('input[type=range]');
    const emit = (type, data) => host.dispatchEvent(new CustomEvent(type, { detail: JSON.stringify(data) }));
    let pending, sampler, visionVersion = 0, disposed = false;
    const runtime = globalThis.chrome?.runtime;
    async function loadVision() {
      if (!runtime?.id) return;
      const version = await runtime.sendMessage({ type: 'vision' }).catch(() => 0);
      if (version === visionVersion || disposed) return;
      visionVersion = version;
      sampler = version ? frameSampler(live) : null;
      if (pending?.visualOnly) pending = null;
      else if (pending) delete pending.image;
    }
    function onSetting(message) {
      if (message.type === 'vision-changed') loadVision();
    }
    runtime?.onMessage?.addListener(onSetting);
    loadVision();

    const expired = time => disposed || !host.isConnected || time < Number(slider.min);
    const linesOf = group => [...new Set(group.flatMap(s => [...s.lines]))].slice(0, 32);
    const countOf = group => group.reduce((n, s) => n + s.count, 0);
    async function review(peak) {
      const { time, createdAt, image, visualOnly = false } = peak;
      if (expired(time) || (visualOnly && !image)) return;
      // 画面事件也带上附近少量的弹幕，允许完全没有发言。
      const nearby = visualOnly && seconds.filter(s => s.second >= Math.floor(time) - 2 &&
        s.second <= Math.floor(time) + 2 && s.createdAt >= visionVersion);
      const lines = visualOnly ? linesOf(nearby) : peak.lines;
      const count = visualOnly ? countOf(nearby) : peak.count;
      let ai;
      try {
        if (runtime?.id) ai = await runtime.sendMessage({ type: 'peak', lines, createdAt, image, visionVersion, visualOnly });
      } catch { ai = { failed: true }; }
      if (expired(time) || ai?.highlight === false || (visualOnly && !ai?.evidence)) return;
      // 审核通过才上时间轴。无配置或服务故障时仅弹幕高峰可回退到本地。
      const local = visualOnly ? {} : summarize(lines);
      emit('rewind-peak', { time, count, ...local, ai, visualOnly });
    }
    function nominate(candidate) {
      if (expired(candidate.time)) return;
      if (pending) {
        const close = Math.abs(candidate.time - pending.time) <= (candidate.visualOnly || pending.visualOnly ? 8 : 6);
        if (!close) review(pending);
        else if (candidate.visualOnly || (!pending.visualOnly && pending.count >= candidate.count)) return;
      }
      pending = candidate;
    }
    function sample(now) {
      const event = sampler?.sample(now);
      if (event) nominate(event);
    }

    let container, heat, lastCheck = 0, lastHot = -Infinity, hotStart;
    const seen = new WeakSet();
    function finishSecond(now) {
      const last = seconds.at(-1);
      if (!last || last.done || last.second >= Math.floor(now)) return;
      last.done = true;
      const start = last.second - step + 1;
      const recent = seconds.filter(s => s.second >= start);
      const count = countOf(recent);
      if (count < 5) return;
      const average = countOf(seconds.filter(s => s.second >= start - 60 && s.second < start)) / 12;
      if (count < average + Math.max(3, 2 * Math.sqrt(average))) return;
      const lines = linesOf(recent);
      if (lines.length < 2) return;
      // 同一波只在开头 6 秒内挑更强的窗口，避免热度持续增长时一直等不到审核。
      if (last.second - lastHot >= step) hotStart = last.second;
      lastHot = last.second;
      if (last.second - hotStart > 6) return;
      const strongest = recent.reduce((a, b) => a.count >= b.count ? a : b);
      nominate({ time: strongest.time, createdAt: recent[0].createdAt, count, lines });
    }
    const observer = new MutationObserver(records => {
      const now = live.currentTime + Number(host.dataset?.base || 0);
      if (now <= 0 || live.seeking || live.paused) return;
      finishSecond(now);
      const second = Math.floor(now);
      let current = seconds.at(-1);
      for (const record of records) for (const node of record.addedNodes) {
        if (!node.matches?.('.chat-item.danmaku-item') || seen.has(node)) continue;
        seen.add(node);
        const text = (node.getAttribute('data-danmaku') || node.querySelector('.danmaku-item-right')?.textContent || '')
          .trim().replace(/\s+/g, ' ').slice(0, 80);
        if (!text) continue;
        if (current?.second !== second) {
          sample(now);
          current = { second, time: now, createdAt: Date.now(), count: 0, lines: new Set() };
          seconds.push(current);
        }
        current.count++;
        if (current.lines.size < 32) current.lines.add(text);
        const start = Math.floor(second / step) * step;
        if (heat?.start !== start) heat = { start, time: now, count: 0 };
        heat.count++;
      }
      if (heat) emit('rewind-heat', { time: heat.time, count: heat.count });
    });
    function sync() {
      if (!host.isConnected) return disconnect();
      const edge = live.currentTime + Number(host.dataset?.base || 0);
      const begin = Number(slider.min);
      finishSecond(edge);
      sample(edge);
      if (!container?.isConnected && Date.now() - lastCheck > 1000) {
        lastCheck = Date.now();
        observer.disconnect();
        container = document.querySelector('.chat-items');
        if (container) observer.observe(container, { childList: true });
      }
      if (pending && pending.time < begin) pending = null;
      if (sampler && pending && pending.createdAt >= visionVersion && edge >= pending.time + 4 && !('image' in pending)) {
        pending.image = sampler.collage(pending.time, pending.visualOnly);
      }
      if (pending && edge >= pending.time + 10) {
        review(pending);
        pending = null;
      }
      while (seconds.length && seconds[0].time < Math.max(begin, edge - 65)) seconds.shift();
    }
    const timer = setInterval(sync, 250);
    function disconnect() {
      disposed = true;
      observer.disconnect();
      runtime?.onMessage?.removeListener(onSetting);
      sampler = pending = null;
      clearInterval(timer);
    }
    sync();
    host.addEventListener('rewind-dispose', disconnect, { once: true });
  }

  // 在隔离环境直接观察聊天。页面只能接收热度和看点，不能指定模型请求。
  const watched = new WeakSet();
  document.addEventListener('rewind-ready', event => {
    const host = event.target;
    if (!host.matches?.('bili-rewind') || watched.has(host) || !host.closest('#live-player, #live-player-ctnr')) return;
    const live = host.parentElement.querySelector('video');
    const settings = host.shadowRoot?.querySelector('#aiSettings');
    if (!live || !settings) return;
    watched.add(host);
    if (globalThis.chrome?.runtime?.id) {
      settings.hidden = false;
      settings.addEventListener('click', e => {
        if (e.isTrusted) chrome.runtime.sendMessage({ type: 'options' }).catch(() => {});
      });
    }
    monitorChat(live, host);
  });
})();

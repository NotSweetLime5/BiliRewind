(() => {
  'use strict';
  const archive = globalThis.__biliRewindArchive;
  delete globalThis.__biliRewindArchive;
  if (!/^\/(?:blanc\/)?\d+\/?$/.test(location.pathname) || !window.MediaSource) return;

  const MINUTES_KEY = 'bili-rewind.cacheMinutes';
  const SMART_MINUTES_KEY = 'bili-rewind.smartMinutes';
  const SIZE_KEY = 'bili-rewind.cacheMB';
  const MB = 1_000_000;
  const DEFAULT_MB = 4000;
  const MAX_MB = 100000;
  const DEFAULT_MINUTES = 120;
  const MAX_MINUTES = 1440;
  const validMinutes = n => Number.isInteger(n) && n >= 1 && n <= MAX_MINUTES;
  let rollingMinutes = DEFAULT_MINUTES;
  let smartMinutes = null;
  let maxMB = DEFAULT_MB;
  let whole = false;
  const RAW_TARGET = (navigator.deviceMemory <= 4 ? 48 : 96) * MB;
  try {
    const saved = Number(localStorage.getItem(MINUTES_KEY));
    if (validMinutes(saved)) rollingMinutes = saved;
    const limit = Number(localStorage.getItem(SMART_MINUTES_KEY));
    if (validMinutes(limit)) smartMinutes = limit;
    const size = Number(localStorage.getItem(SIZE_KEY));
    if (Number.isInteger(size) && size >= 1 && size <= MAX_MB) maxMB = size;
  } catch { /* 禁用网站存储时仍可在当前页调整时长。 */ }
  const PREROLL = 10; // 解码需要从目标帧之前的关键帧开始。
  const createURL = URL.createObjectURL.bind(URL);
  const clamp = (n, min, max) => Math.max(min, Math.min(n, max));
  function clock(seconds) {
    const fields = [Math.floor(seconds / 60) % 60, Math.floor(seconds % 60)];
    if (seconds >= 3600) fields.unshift(Math.floor(seconds / 3600));
    return fields.map(n => String(n).padStart(2, '0')).join(':');
  }
  function formatSize(bytes) {
    if (bytes >= 1000 * MB) return (bytes / (1000 * MB)).toFixed(2) + ' GB';
    return (bytes / MB).toFixed(1) + ' MB';
  }

  const cacheBytes = tracks => tracks.reduce((n, t) => n + t.bytes + (t.init?.size || 0), 0);
  const durationLimit = tracks => tracks.some(t => t.canCompact) ? smartMinutes : rollingMinutes;

  // 每条流单独持锁。异常关页时数据库可能留下，下次启用时只清理未被占用的本扩展缓存。
  class TempClips {
    constructor() {
      this.name = 'bili-rewind-temp-' + crypto.randomUUID();
      this.ready = new Promise((resolve, reject) => {
        navigator.locks.request(this.name, async () => {
          if (this.closed) return reject(new Error('缓存已关闭'));
          const held = new Promise(done => { this.release = done; });
          const request = indexedDB.open(this.name, 1);
          request.onupgradeneeded = () => request.result.createObjectStore('clips');
          request.onerror = () => { reject(request.error); this.close(); };
          request.onsuccess = () => {
            this.db = request.result;
            this.db.onversionchange = () => this.close();
            if (this.closed) {
              this.db.close();
              indexedDB.deleteDatabase(this.name);
              reject(new Error('缓存已关闭'));
            } else resolve();
          };
          return held;
        }).catch(reject);
      });
      this.ready.then(async () => {
        for (const { name } of await indexedDB.databases()) {
          if (name === this.name || !/^bili-rewind-temp-[0-9a-f-]{36}$/.test(name)) continue;
          await navigator.locks.request(name, { ifAvailable: true }, lock => {
            if (lock) indexedDB.deleteDatabase(name);
          });
        }
      }).catch(() => {});
    }

    async run(method, ...args) {
      await this.ready;
      return new Promise((resolve, reject) => {
        const tx = this.db.transaction('clips', method === 'get' ? 'readonly' : 'readwrite');
        const request = tx.objectStore('clips')[method](...args);
        tx.oncomplete = () => resolve(request.result);
        tx.onabort = () => reject(tx.error);
      });
    }

    close() {
      if (this.closed) return;
      this.closed = true;
      this.db?.close();
      if (this.db) indexedDB.deleteDatabase(this.name);
      this.release?.();
    }
  }

  // 音视频可能分轨。按媒体时间淘汰最早的分片，共享同一个空间上限。
  function trimCache(tracks) {
    if (whole) return;
    let excess = cacheBytes(tracks) - maxMB * MB;
    const minutes = durationLimit(tracks);
    for (const track of tracks) {
      const cutoff = minutes == null ? -Infinity : track.end - minutes * 60 - PREROLL;
      while (track.first?.end < cutoff) excess -= track.drop();
    }
    while (excess > 0) {
      let oldest;
      for (const track of tracks) {
        if (track.first?.end < (oldest?.first.end ?? Infinity)) oldest = track;
      }
      if (!oldest) break;
      excess -= oldest.drop();
    }
    for (const track of tracks) {
      if (track.deleteThrough != null) {
        const store = track.store;
        store.run('delete', IDBKeyRange.upperBound(track.deleteThrough)).catch(() => {
          if (store === track.store) track.storeError = true;
        });
        track.deleteThrough = null;
      }
      if (track.head >= 512) {
        track.parts.splice(0, track.head);
        track.head = 0;
      }
    }
  }

  // B 站可能将 ftyp、moov、moof、mdat 分别交给 appendBuffer。
  // 单独保留初始化段，后续只按媒体时间保存可滚动淘汰的分片。
  class Track {
    constructor(buffer, type, tracks) {
      this.type = type;
      this.canCompact = !!(archive && /^video\/mp4/i.test(type) && /avc[13]/i.test(type) &&
        window.VideoEncoder && window.VideoDecoder && window.OffscreenCanvas && window.SourceBuffer?.prototype.changeType);
      this.next = 0;
      this.reset();
      const append = buffer.appendBuffer;
      buffer.appendBuffer = data => {
        const result = append.call(buffer, data);
        if (tracks.includes(this)) this.collect(data, buffer.timestampOffset);
        return result;
      };
      buffer.addEventListener('updateend', () => {
        if (!this.pending.length) return;
        const ranges = buffer.buffered;
        if (!ranges.length) return;
        const end = ranges.end(ranges.length - 1);
        if (end <= this.end) return;
        const blob = this.pending.length === 1 ? this.pending[0] : new Blob(this.pending);
        this.bytes += blob.size;
        this.parts.push({
          id: this.next++, start: this.end || ranges.start(0), end,
          offset: this.offset, blob, size: blob.size
        });
        this.pending = [];
        this.pendingBytes = 0;
        this.end = end;
        trimCache(tracks);
      });
    }

    reset() {
      this.store?.close();
      this.store = null;
      this.deleteThrough = null;
      this.storeError = false;
      this.parts = [];
      this.pending = [];
      this.init = null;
      this.cursor = this.next;
      this.head = this.bytes = this.saved = this.compactBytes = this.tempBytes = 0;
      this.pendingBytes = this.end = 0;
    }

    get first() {
      return this.parts[this.head];
    }

    async moveToTemp(clip) {
      let store = this.store;
      try {
        if (!store) store = this.store = new TempClips();
        await store.run('put', clip.blob, clip.id);
        if (store !== this.store) return;
        if (whole || !this.first || clip.id < this.first.id) {
          await store.run('delete', clip.id);
          return;
        }
        // 事务提交前一直可以用原来的 Blob 播放。
        clip.temp = true;
        clip.blob = null;
        this.tempBytes += clip.size;
      } catch {
        if (store === this.store) this.storeError = true;
      }
    }

    drop() {
      const { id, size, span = 1, saved = 0, temp } = this.first;
      if (temp) {
        this.tempBytes -= size;
        this.deleteThrough = id;
      }
      if (saved) this.compactBytes -= size;
      this.bytes -= size;
      this.saved -= saved;
      // 立即释放引用，批量整理空槽，避免每次更新都移动数万条记录。
      this.parts[this.head] = null;
      this.head += span;
      return size;
    }

    collect(data, offset) {
      const view = ArrayBuffer.isView(data)
        ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
        : new Uint8Array(data);
      const boxes = new DataView(view.buffer, view.byteOffset, view.byteLength);
      for (let i = 0; i + 8 <= view.length;) {
        const size = boxes.getUint32(i);
        if (size < 8 || i + size > view.length) break;
        const name = String.fromCharCode(...view.subarray(i + 4, i + 8));
        if (name === 'ftyp') this.header = view.slice(i, i + size);
        if (name === 'moov') {
          this.reset();
          this.init = new Blob([this.header || new Uint8Array(), view.subarray(i, i + size)]);
          i += size;
          if (i === view.length) return;
          this.enqueue(view.subarray(i), offset);
          return;
        }
        if (name === 'moof' || name === 'mdat') break;
        i += size;
      }
      if (this.init) this.enqueue(view, offset);
    }

    enqueue(view, offset) {
      // 直播源重复推送但时间轴不推进时，不无限积攒尚未确认的分片。
      if (this.pendingBytes + view.byteLength > 16 * MB || this.pending.length >= 256) {
        this.pending = [];
        this.pendingBytes = 0;
      }
      this.offset = offset;
      this.pending.push(new Blob([view]));
      this.pendingBytes += view.byteLength;
    }
  }

  // 回看用独立的 MediaSource。只送入播放点附近的一小段，避免让浏览器
  // 的解码缓冲区承担整场缓存，也不会改变直播播放器自己的播放位置。
  function replay(video, tracks, target, onReady, onFailed) {
    const source = new MediaSource();
    const url = createURL(source);
    let stopped = false;
    let started = false;
    const feeds = [];
    const fail = () => { if (!stopped) onFailed(); };
    const timeout = setTimeout(fail, 10000);

    function checkReady() {
      if (started || stopped) return;
      const ranges = video.buffered;
      for (let i = 0; i < ranges.length; i++) {
        if (ranges.end(i) <= target + 0.1) continue;
        started = true;
        video.currentTime = Math.max(target, ranges.start(i));
        video.play().then(() => {
          if (stopped) return;
          clearTimeout(timeout);
          onReady();
        }, fail);
        return;
      }
    }

    function feed(track) {
      const buffer = source.addSourceBuffer(track.type);
      let activeType = track.type;
      let compact = false;
      let next = track.parts.find(part => part && part.end >= target - PREROLL).id;
      let busy = false;
      let trimmed = 0;
      async function pump() {
        if (busy || stopped || buffer.updating) return;
        busy = true;
        try {
          const now = started ? video.currentTime : target;
          if (now - trimmed > 15 && buffer.buffered.length && buffer.buffered.start(0) < now - 12) {
            trimmed = now - 8;
            buffer.remove(0, trimmed);
            return;
          }
          if (!track.first || next < track.first.id) return fail();
          const first = track.head + next - track.first.id;
          const part = track.parts[first];
          const ahead = now + clamp(3 * video.playbackRate, 3, 8);
          if (!part || part.start > ahead) return;
          const batch = [];
          // 精简段自带初始化信息。切回原画时恢复原始解码配置，音频分轨不受影响。
          const type = part.type || track.type;
          if (type !== activeType) {
            buffer.changeType(type);
            activeType = type;
          }
          if (compact && !part.type) batch.push(track.init);
          compact = !!part.type;
          let count = 0, bytes = 0;
          for (let i = first; i < track.parts.length; i++) {
            const item = track.parts[i];
            if (i !== first && (compact || item.type)) break;
            if (item.offset !== part.offset || item.start > ahead || (count && bytes + item.size > MB)) break;
            batch.push(item.temp ? await track.store.run('get', item.id) : item.blob);
            bytes += item.size;
            count += item.span || 1;
            if (compact) break;
          }
          if (stopped) return;
          const data = await (batch.length === 1 ? batch[0] : new Blob(batch)).arrayBuffer();
          if (stopped) return;
          if (buffer.timestampOffset !== part.offset) buffer.timestampOffset = part.offset;
          buffer.appendBuffer(data);
          next += count;
        } catch {
          fail();
        } finally {
          busy = false;
        }
      }
      buffer.addEventListener('updateend', () => {
        checkReady();
        pump();
      });
      buffer.addEventListener('error', fail);
      track.init.arrayBuffer().then(data => {
        if (stopped) return;
        buffer.appendBuffer(data);
        feeds.push(pump);
      }).catch(fail);
    }

    source.addEventListener('sourceopen', () => {
      if (stopped) return;
      try { tracks.forEach(feed); } catch { fail(); }
    }, { once: true });
    video.addEventListener('error', fail);
    video.src = url;
    const timer = setInterval(() => feeds.forEach(pump => pump()), 350);
    return () => {
      stopped = true;
      clearInterval(timer);
      clearTimeout(timeout);
      video.removeEventListener('error', fail);
      video.pause();
      video.removeAttribute('src');
      video.load();
      URL.revokeObjectURL(url);
    };
  }

  function mount(live, tracks) {
    const player = live.parentElement;
    const host = document.createElement('bili-rewind');
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <style>
        :host { position:absolute; inset:0; pointer-events:none; z-index:12; container-type:inline-size;
          color:white; font:13px/1.2 "Microsoft YaHei",sans-serif; }
        :host([replay]) { z-index:100 }
        [hidden] { display:none !important }
        video { position:absolute; inset:0; width:100%; height:100%; background:#000;
          object-fit:contain; pointer-events:auto }
        section { position:absolute; bottom:48px; left:14px; right:14px; display:flex;
          border-radius:8px; padding:4px 8px 4px 12px; gap:12px; align-items:center;
          background:rgba(14,17,24,.84); font-variant-numeric:tabular-nums;
          opacity:0; transition:opacity .15s; white-space:nowrap }
        section.visible, section:has(:focus-visible, form:not([hidden]), aside:not([hidden])), section:hover {
          opacity:1; pointer-events:auto }
        :host([replay]) section { bottom:12px; }
        button { display:flex; align-items:center; justify-content:center; gap:6px;
          background:none; border:0; padding:0 6px; color:white; font:inherit;
          border-radius:5px; height:26px; cursor:pointer }
        button:enabled:hover { background-color:#ffffff30 }
        button:disabled { cursor:default }
        #back:enabled { background:#d73970; padding:0 10px }
        #back:enabled:hover { background:#f35088 }
        #back:disabled:before { content:""; height:7px; width:7px; border-radius:50%; background:#ff6699 }
        label { display:flex; align-items:center }
        #timeline { flex:1; position:relative; min-width:36px; display:flex; flex-direction:column }
        canvas { display:block; width:100%; height:19px; cursor:pointer; margin-bottom:-4px }
        input[type=range] { appearance:none; height:22px; margin:0; width:100%; background:transparent;
          border:0; cursor:pointer; touch-action:none }
        input::-webkit-slider-runnable-track { height:4px; border-radius:2px;
          background:linear-gradient(to right,#fb7299 var(--pct),#ffffff56 var(--pct)) }
        input::-webkit-slider-thumb { appearance:none; width:12px; height:12px; margin-top:-4px;
          border-radius:50%; background:white; box-shadow:0 0 3px #0005 }
        output { position:absolute; bottom:calc(100% + 7px); transform:translateX(-50%);
          padding:5px 8px; border-radius:4px; background:#10141ae6; pointer-events:none }
        #rate { color:white; background:#303544; border:0; border-radius:4px;
          font:inherit; padding:4px 2px; cursor:pointer }
        form, aside { position:absolute; bottom:calc(100% + 6px); right:0; background:#191d26;
          border-radius:10px; padding:14px; box-shadow:0 4px 16px #0005; white-space:normal;
          width:min(270px, 100%); box-sizing:border-box; max-height:var(--panel-height); overflow:auto }
        #moments { color:#ffd6a1; padding:0 4px }
        #moments b { font-weight:normal; font-size:12px }
        #moments b:empty { display:none }
        aside { width:min(326px, 100%); padding:0 10px 10px; overscroll-behavior:contain }
        aside header { position:sticky; top:0; display:flex; justify-content:space-between; align-items:center;
          background:#191d26; font-size:14px; padding:8px 3px 4px }
        #aiSettings { color:#ffacc7; margin-left:auto; font-size:12px }
        aside small { color:#b7bfce; line-height:1.6; display:block; margin:0 3px 8px }
        #cards button { background:#262c39; padding:9px 11px; margin-top:5px; text-align:left;
          width:100%; display:block; height:auto; line-height:1.5; overflow-wrap:anywhere }
        #cards button:hover { background:#353d4e }
        #cards time { display:block; font-size:12px; color:#ffb67a; margin-bottom:3px }
        #cards q { display:block; color:#c3cde0; font-size:12px; margin-top:3px }
        #cards p { color:#d1daeb; font-size:12px; margin:4px 0 }
        #cards:empty:before { content:"等待精彩时刻…"; display:block; text-align:center; padding:18px; color:#ffbdcf }
        form label { gap:6px; margin-bottom:8px }
        form input[type=number] { width:75px; background:#303544; color:white; border:1px solid #686e7a;
          border-radius:4px; padding:5px; margin-left:auto; font:inherit }
        form input:focus { outline:1px solid #fb7299 }
        form input:disabled { opacity:.5 }
        input[type=checkbox] { margin:0; accent-color:#fb7299 }
        #usage { color:#ffacc7; display:block; margin-bottom:10px }
        meter { display:block; width:100%; height:8px; margin-top:3px }
        form small { display:block; color:#c7cbd5; font-size:12px; line-height:1.6 }
        form footer { display:flex; justify-content:flex-end; margin-top:10px; gap:10px }
        form button[type=submit] { background:#d73970; padding:0 14px }
        #settings { padding:0 3px; color:#ffacc7 }
        @container (max-width:580px) { section { gap:5px; left:4px; right:4px } }
        @container (max-width:480px) { #limit, #moments b { display:none } section { padding:4px; gap:3px; font-size:12px } }
        @container (max-width:390px) { #status { display:none } button { padding:0 3px } }
      </style>
      <video hidden playsinline></video>
      <section aria-label="直播回看">
        <button id="pause" hidden>暂停</button>
        <select id="rate" hidden aria-label="回放倍速">
          <option value="1">1×</option><option value="1.5">1.5×</option>
          <option value="2">2×</option><option value="3">3×</option>
        </select>
        <span id="status"></span>
        <div id="timeline">
          <canvas hidden aria-label="弹幕热力图，金色标记为看点"></canvas>
          <input type="range" min="0" max="1" step="0.1" value="1" aria-label="回看进度">
          <output hidden></output>
        </div>
        <button id="moments" aria-expanded="false" aria-controls="highlights" aria-label="AI 看点">看点<b></b></button>
        <aside id="highlights" hidden>
          <header>AI 看点<button id="aiSettings" hidden>API 设置</button><button id="closeMoments" aria-label="收起看点">✕</button></header>
          <small>点击从看点前 15 秒开始回看。AI 分析可能有误，请以直播内容为准。</small>
          <div id="cards"></div>
        </aside>
        <button id="settings" aria-label="缓存设置" aria-expanded="false" aria-controls="cache">
          <svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">
            <circle cx="10" cy="10" r="8"/><path d="M10 5v5l4 2"/>
          </svg><span id="limit"></span>
        </button>
        <form id="cache" hidden>
          <div id="usage"><span id="used"></span><meter min="0" aria-label="缓存空间用量"></meter>
            <small id="earliest"></small><small id="economy"></small></div>
          <label><input id="whole" type="checkbox">整场保留 · 仅本页</label>
          <label>缓存时长<input id="minutes" type="number" required min="1" max="${MAX_MINUTES}" step="1">分钟</label>
          <label>空间上限<input id="size" type="number" required min="1" max="${MAX_MB}" step="1">MB</label>
          <small id="policy"></small>
          <footer><button type="button">取消</button><button type="submit">保存</button></footer>
        </form>
        <button id="back" disabled>直播中</button>
      </section>`;
    const $ = selector => root.querySelector(selector);
    const video = $('video'), bar = $('section'), slider = $('input[type=range]'), hint = $('output');
    const label = $('#status'), back = $('#back'), pause = $('#pause');
    const settings = $('#settings'), form = $('#cache'), field = $('#minutes');
    const rate = $('#rate'), size = $('#size'), meter = $('meter');
    const entire = $('#whole'), earliest = $('#earliest');
    const track = tracks.find(t => t.canCompact);
    const supported = !!track;
    let smart = supported && !whole;
    const temporary = !!(window.IDBFactory && navigator.locks && crypto.randomUUID);
    if (supported) {
      field.required = false;
      field.placeholder = '不限';
    }
    const heat = $('canvas'), moments = $('#moments'), panel = $('aside'), cards = $('#cards');
    const chat = { bins: [], peaks: [] };
    host.addEventListener('rewind-heat', event => {
      const bin = JSON.parse(event.detail);
      if (chat.bins.at(-1)?.time === bin.time) chat.bins.pop();
      chat.bins.push(bin);
    });
    host.addEventListener('rewind-peak', event => {
      const peak = JSON.parse(event.detail);
      // 审核结果可能乱序到达，过期清理和卡片都按事件时间排列。
      const next = chat.peaks.findIndex(item => item.time > peak.time);
      if (next < 0) chat.peaks.push(peak);
      else chat.peaks.splice(next, 0, peak);
      peaksChanged = true;
    });
    let stop, loading, muted, notice, dragging = false, hideTimer, noticeTimer;
    let begin = 0, edge = 0, origin;
    let encoding = false, compressionError = false, protectedFrom = -Infinity;
    let slowUntil = 0, pauseUntil = 0, nextJob = 0, lastTick = 0;
    let observed, quality;
    // 采样当前正在看的播放器，避免把切换源、后台计时器节流误判为设备卡顿。
    function observeLoad(now) {
      const player = stop ? video : live;
      const delay = lastTick && !document.hidden ? now - lastTick - 250 : 0;
      lastTick = now;
      let dropped = 0;
      const current = player.getVideoPlaybackQuality?.();
      if (player !== observed || !quality || document.hidden) {
        observed = player;
        quality = current;
      } else if (current) {
        const frames = current.totalVideoFrames - quality.totalVideoFrames;
        if (frames >= 20 || frames < 0) {
          if (frames > 0) dropped = (current.droppedVideoFrames - quality.droppedVideoFrames) / frames;
          quality = current;
        }
      }
      const stalled = !player.paused && player.readyState < 3;
      if (delay > 300 || dropped >= 0.12 || stalled) pauseUntil = now + 2500;
      if (delay > 80 || dropped >= 0.04 || stalled) slowUntil = now + 8000;
    }
    function qualityAt(time) {
      if (!track || (!smart && !track.saved)) return '';
      return track.parts.find(p => p && p.end > time)?.type ? '精简' : '原画';
    }

    // 回看的解码区间、接下来可能观看的原画以及已确认看点前后不改写。
    function protect(start, end, tight) {
      if (stop) {
        const now = loading ?? video.currentTime;
        if (start < now + (tight ? 30 : 1800) && end > now - PREROLL - 2) return true;
      }
      return chat.peaks.some(peak => start < peak.time + 20 && end > peak.time - 20);
    }

    async function compressNext(used) {
      if (!smart || !track.first || !track.init) return;
      const now = performance.now();
      observeLoad(now);
      if (encoding || loading != null || now < pauseUntil || now < nextJob) return;
      // 先控制原画体积，时长和空间都宽裕时保留半小时。给模型判断留出时间。
      const tight = used >= maxMB * MB * 0.72;
      const large = track.bytes - track.compactBytes > RAW_TARGET;
      const cutoff = edge - (tight || large ? 65 : 1800);
      if (stop && Math.abs((loading ?? video.currentTime) - protectedFrom) >= 30) {
        // 重新检查上一个播放窗口内曾跳过的原片。
        protectedFrom = loading ?? video.currentTime;
        track.cursor = 0;
      }
      let index = track.head + Math.max(0, track.cursor - track.first.id);
      while (index < track.parts.length) {
        const item = track.parts[index];
        if (item.end > cutoff) return;
        if (!item.type && !item.checked && item.key !== false && item.size <= archive.maxInputBytes &&
            !protect(item.start, item.end, tight)) break;
        index += item.span || 1;
        track.cursor = item.id + (item.span || 1);
      }
      const first = track.parts[index];
      if (!first || first.start + 12 > cutoff) return;
      const init = track.init;
      const cancelled = () => !smart || !host.isConnected || track.init !== init || dragging ||
        loading != null || performance.now() < pauseUntil ||
        !track.first || track.first.id > first.id;
      encoding = true;
      try {
        // 只在两个关键帧之间替换，避免后面的原画依赖已被压缩的帧。
        const group = [first];
        let last = first, size = first.size;
        let boundary = false;
        for (let i = index + 1; i < Math.min(track.parts.length, index + 201); i++) {
          const next = track.parts[i];
          if (!next || cancelled()) return;
          if (next.type || (next.key ??= await archive.startsWithKey(init, next.blob))) { boundary = true; break; }
          if (track.parts[index] !== first) return;
          if (next.offset !== first.offset || next.end - first.start > 12 || next.end > cutoff) break;
          group.push(next);
          last = next;
          size += next.size;
          if (size > archive.maxInputBytes) break;
        }
        if (cancelled()) return;
        if (!boundary || size > archive.maxInputBytes) { first.checked = true; return; }
        if (protect(first.start, last.end, tight)) { track.cursor = last.id + 1; return; }
        const start = performance.now();
        const result = await archive.compact(init, group.map(p => p.blob), cancelled, {
          slow: () => performance.now() < slowUntil,
          tight
        });
        if (cancelled() || protect(first.start, last.end, tight)) return;
        const elapsed = performance.now() - start;
        if (elapsed > (last.end - first.start) * 800) slowUntil = performance.now() + 8000;
        nextJob = performance.now() + Math.min(1200, elapsed * (slowUntil > performance.now() ? 1 : 0.2));
        if (!result) { first.checked = true; return; }
        // 编码期间前面的分片可能已被清理。重新定位，整组一次写回。
        index = track.head + first.id - track.first.id;
        if (track.parts[index] !== first || track.parts[index + group.length - 1] !== last) return;
        const saved = size - result.blob.size;
        const clip = { ...first, ...result, size: result.blob.size, end: last.end, span: group.length, saved };
        track.parts[index] = clip;
        track.parts.fill(null, index + 1, index + group.length);
        track.bytes -= saved;
        track.saved += saved;
        track.compactBytes += clip.size;
        track.cursor = last.id + 1;
        compressionError = false;
        if (temporary && !track.storeError) await track.moveToTemp(clip);
      } catch {
        if (!cancelled()) {
          first.checked = true;
          compressionError = true;
        }
      } finally {
        encoding = false;
      }
    }
    function wallTime(time) {
      const d = new Date(origin + time * 1000);
      return [d.getHours(), d.getMinutes(), d.getSeconds()].map(n => String(n).padStart(2, '0')).join(':');
    }
    function toggleMoments(open) {
      if (open) {
        if (!form.hidden) toggleSettings(false);
        bar.style.setProperty('--panel-height', Math.max(100, bar.offsetTop - 12) + 'px');
        panel.scrollTop = 0;
      }
      panel.hidden = !open;
      moments.setAttribute('aria-expanded', String(open));
      show();
    }
    function playPeak(peak) {
      toggleMoments(false);
      seek(Math.max(begin, peak.time - 15));
    }
    moments.onclick = () => toggleMoments(panel.hidden);
    $('#closeMoments').onclick = () => toggleMoments(false);
    bar.onkeydown = e => {
      if (e.key === 'Escape' && !panel.hidden) toggleMoments(false);
    };
    function renderCards() {
      $('#moments b').textContent = chat.peaks.length > 40 ? '40+' : chat.peaks.length || '';
      cards.replaceChildren();
      for (const peak of chat.peaks.slice(-40).reverse()) {
        const button = document.createElement('button');
        const time = document.createElement('time');
        let source = '本地';
        if (peak.ai?.failed) source = '接口失败 · 本地';
        else if (peak.visualOnly) source = 'AI 看点 · 画面';
        else if (peak.ai?.evidence) source = '图文总结';
        else if (peak.ai) source = 'AI 总结 · 弹幕';
        const stats = peak.count ? peak.count + ' 条弹幕 / 5 秒 · ' : '';
        time.textContent = '▶  ' + wallTime(peak.time) + '   ·   ' + stats + source;
        button.append(time, peak.ai?.title || peak.title);
        if (peak.ai?.summary) {
          const summary = document.createElement('p');
          summary.textContent = peak.ai.summary;
          button.append(summary);
        }
        if (peak.quote) {
          const quote = document.createElement('q');
          quote.textContent = peak.quote;
          button.append(quote);
        }
        button.onclick = () => playPeak(peak);
        cards.append(button);
      }
    }
    let lastDraw = -1, peaksChanged = false;
    function updateChat() {
      const cutoff = edge <= begin ? Infinity : begin;
      while (chat.bins.length && chat.bins[0].time < cutoff) chat.bins.shift();
      while (chat.peaks.length && chat.peaks[0].time < cutoff) {
        chat.peaks.shift();
        peaksChanged = true;
      }
      const changed = peaksChanged;
      if (changed) renderCards();
      peaksChanged = false;
      heat.hidden = !chat.bins.length && !chat.peaks.length;
      if (heat.hidden || (!changed && lastDraw === Math.floor(edge))) return;
      lastDraw = Math.floor(edge);
      const width = heat.clientWidth;
      heat.width = width * 2;
      heat.height = 38;
      const ctx = heat.getContext('2d');
      ctx.scale(2, 2);
      const x = t => Math.round((t - begin) / (edge - begin) * (width - 3));
      // 长时间轴上一个像素可能对应多个时间段，保留其中的最高热度。
      const columns = new Map();
      let max = 5;
      for (const bin of chat.bins) {
        const left = Math.floor(x(bin.time) / 4) * 4;
        columns.set(left, Math.max(columns.get(left) || 0, bin.count));
        max = Math.max(max, bin.count);
      }
      for (const [left, count] of columns) {
        const intensity = Math.sqrt(count / max);
        const height = Math.round(2 + 16 * intensity);
        ctx.fillStyle = intensity > 0.7 ? '#ff789f' : '#b5c2dd';
        ctx.fillRect(left, 19 - height, 3, height);
      }
      ctx.fillStyle = '#ffbd72';
      for (const peak of chat.peaks) ctx.fillRect(x(peak.time), 0, 3, 19);
    }
    function show() {
      bar.classList.add('visible');
      clearTimeout(hideTimer);
      hideTimer = setTimeout(() => bar.classList.remove('visible'), 2700);
    }
    function update() {
      if (!tracks.length || dragging) return;
      const used = cacheBytes(tracks);
      const usage = '已用 ' + formatSize(used) + (whole ? ' · 整场保留' : ' / ' + formatSize(maxMB * MB));
      settings.title = '缓存设置 · ' + usage;
      if (!form.hidden) {
        $('#used').textContent = usage;
        meter.hidden = whole;
        meter.max = maxMB * MB;
        meter.value = used;
        $('#economy').textContent = !supported ? '当前视频或浏览器不支持智能保留' :
          smart || track.saved ? '已节省 ' + formatSize(track.saved) +
            (track.tempBytes ? ' · 临时缓存 ' + formatSize(track.tempBytes) : '') +
            (track.storeError ? ' · 临时缓存不可用，保留页内副本' : '') +
            (smart && performance.now() < pauseUntil ? ' · 暂缓压缩' :
              smart && performance.now() < slowUntil ? ' · 降速压缩' : encoding ? ' · 压缩中' :
              compressionError ? ' · 编码失败，保留原片' : '') : '';
      }
      edge = Math.min(live.currentTime, ...tracks.map(t => t.end));
      compressNext(used);
      const empty = tracks.some(t => !t.first);
      // 调长时不把留给解码器的预滚画面误当成可回看片段。
      const minutes = durationLimit(tracks);
      begin = empty ? edge : Math.max(edge < begin ? 0 : begin, whole || minutes == null ? 0 : edge - minutes * 60,
        ...tracks.map(t => t.first.start));
      if (edge <= begin) {
        if (stop) goLive();
        slider.disabled = true;
        label.textContent = !whole && empty && edge > 0 ? '请调高容量' : '等待缓存';
        label.title = earliest.textContent = '';
        updateChat();
        return;
      }
      if (origin == null) origin = Date.now() - edge * 1000;
      const firstTime = '最早可回看至约 ' + wallTime(begin);
      label.title = firstTime;
      if (!form.hidden) earliest.textContent = firstTime;
      updateChat();
      slider.min = begin;
      slider.max = edge;
      slider.disabled = edge - begin < 1;
      const time = loading ?? (stop ? video.currentTime : edge);
      slider.value = time;
      slider.style.setProperty('--pct', 100 * clamp((time - begin) / (edge - begin), 0, 1) + '%');
      label.textContent = notice || (loading != null ? '载入中…' :
        stop ? (qualityAt(time) || '回看') + ' −' + clock(Math.max(0, edge - time)) : '已缓存 ' + clock(edge - begin));
      slider.setAttribute('aria-valuetext', stop ? label.textContent : '正在直播');
      if (stop && loading == null && (time < begin - 1 || time >= edge - 0.35)) goLive();
    }
    function goLive() {
      if (!stop) return;
      protectedFrom = -Infinity;
      if (smart && track) track.cursor = 0;
      stop();
      stop = null;
      loading = null;
      video.hidden = pause.hidden = rate.hidden = back.disabled = true;
      rate.value = '1';
      live.muted = muted;
      host.removeAttribute('replay');
      back.textContent = '直播中';
      update();
      show();
    }
    function seek(time) {
      if (time >= edge - 0.5) return goLive();
      notice = '';
      if (stop) stop();
      else muted = live.muted;
      loading = time;
      video.volume = live.volume;
      video.muted = muted;
      // 重建回放源时浏览器会先恢复默认速率，首帧前就保留用户选择。
      video.defaultPlaybackRate = Number(rate.value);
      back.disabled = false;
      back.textContent = '回到直播';
      stop = replay(video, tracks, time, () => {
        live.muted = true;
        video.hidden = pause.hidden = rate.hidden = false;
        video.playbackRate = Number(rate.value);
        host.setAttribute('replay', '');
        pause.textContent = '暂停';
        loading = null;
        update();
      }, () => {
        notice = '回看失败，请重试';
        clearTimeout(noticeTimer);
        noticeTimer = setTimeout(() => { notice = ''; }, 3000);
        goLive();
      });
      update();
      show();
    }
    function toggle() {
      if (video.paused) video.play().catch(goLive);
      else video.pause();
      pause.textContent = video.paused ? '播放' : '暂停';
    }
    pause.onclick = video.onclick = toggle;
    rate.onchange = () => { video.playbackRate = Number(rate.value); };
    back.onclick = goLive;
    function updateLimit() {
      const minutes = durationLimit(tracks);
      $('#limit').textContent = whole ? '整场' : minutes == null ? '智能' : minutes % 60 === 0 ? minutes / 60 + '小时' : minutes + '分钟';
    }
    function displayPolicy() {
      field.disabled = size.disabled = entire.checked;
      $('#policy').textContent = entire.checked
        ? '本页不设时长和空间上限。4 Mbps 每小时约占 1.8 GB。仅保留已收到的内容，刷新或切流会清空。'
        : supported
        ? '智能保留 · 时长留空只按容量清理。旧画面会自动压缩，压缩不可逆。' +
          (temporary && !track.storeError ? '精简片段使用浏览器临时缓存，可能写入磁盘，共用空间上限。' : '临时缓存不可用，精简片段保留在页内。')
        : '达到任一上限就移除最早的片段。缩小范围会立即清理，已清理的内容无法恢复。';
    }
    entire.onchange = displayPolicy;
    function toggleSettings(open) {
      form.hidden = !open;
      settings.setAttribute('aria-expanded', String(open));
      if (open) {
        if (!panel.hidden) toggleMoments(false);
        bar.style.setProperty('--panel-height', Math.max(100, bar.offsetTop - 12) + 'px');
        field.value = durationLimit(tracks) ?? '';
        size.value = maxMB;
        entire.checked = whole;
        displayPolicy();
        update();
        if (whole) entire.focus();
        else if (smart) size.select();
        else field.select();
      }
      show();
    }
    updateLimit();
    settings.onclick = () => toggleSettings(form.hidden);
    $('form button[type=button]').onclick = () => toggleSettings(false);
    form.onkeydown = e => {
      if (e.key === 'Escape') toggleSettings(false);
    };
    form.onfocusout = e => {
      if (!form.contains(e.relatedTarget) && e.relatedTarget !== settings) toggleSettings(false);
    };
    form.onsubmit = e => {
      e.preventDefault();
      whole = entire.checked;
      smart = supported && !whole;
      if (smart) track.cursor = 0;
      if (!whole) {
        if (smart) smartMinutes = field.value === '' ? null : field.valueAsNumber;
        else rollingMinutes = field.valueAsNumber;
        maxMB = size.valueAsNumber;
      }
      try {
        if (smart && smartMinutes == null) localStorage.removeItem(SMART_MINUTES_KEY);
        else if (smart) localStorage.setItem(SMART_MINUTES_KEY, String(smartMinutes));
        else if (!whole) localStorage.setItem(MINUTES_KEY, String(rollingMinutes));
        localStorage.setItem(SIZE_KEY, String(maxMB));
      } catch {
        notice = '仅本页生效';
        clearTimeout(noticeTimer);
        noticeTimer = setTimeout(() => { notice = ''; }, 3000);
      }
      trimCache(tracks);
      updateLimit();
      toggleSettings(false);
      update();
    };
    slider.onpointerdown = () => {
      if (!panel.hidden) toggleMoments(false);
      dragging = true;
    };
    function atPointer(event) {
      const box = slider.getBoundingClientRect();
      const ratio = clamp((event.clientX - box.left) / box.width, 0, 1);
      const time = begin + ratio * (edge - begin);
      let peak, distance = (edge - begin) * 6 / box.width;
      if (event.currentTarget === heat) {
        for (const item of chat.peaks) {
          const delta = Math.abs(item.time - time);
          if (delta < distance) { peak = item; distance = delta; }
        }
      }
      return { time, ratio, peak };
    }
    heat.onclick = event => {
      const { time, peak } = atPointer(event);
      hint.hidden = true;
      if (peak) playPeak(peak);
      else seek(time);
    };
    slider.onpointermove = heat.onpointermove = event => {
      if (slider.disabled || !panel.hidden || !form.hidden) return;
      const { time, ratio, peak } = atPointer(event);
      hint.hidden = false;
      hint.style.left = (100 * ratio) + '%';
      const quality = qualityAt(peak?.time ?? time);
      hint.textContent = (peak ? wallTime(peak.time) + ' · ' + (peak.visualOnly ? '画面看点' : peak.count + ' 条弹幕')
        : wallTime(time) + ' · −' + clock(edge - time)) + (quality ? ' · ' + quality : '');
    };
    slider.onpointerleave = heat.onpointerleave = () => { hint.hidden = true; };
    slider.oninput = () => {
      const ratio = (slider.valueAsNumber - begin) / (edge - begin);
      slider.style.setProperty('--pct', ratio * 100 + '%');
    };
    slider.onchange = () => {
      dragging = false;
      hint.hidden = true;
      seek(slider.valueAsNumber);
    };
    slider.onlostpointercapture = slider.onpointercancel = () => {
      dragging = false;
      hint.hidden = true;
    };
    for (const event of ['click', 'dblclick', 'pointerdown', 'mousedown', 'keydown', 'keyup']) {
      root.addEventListener(event, e => e.stopPropagation());
    }
    player.append(host);
    host.dispatchEvent(new Event('rewind-ready', { bubbles: true }));
    player.addEventListener('pointermove', show);
    const timer = setInterval(update, 250);
    const closeCache = event => {
      if (!event.persisted) track?.store?.close();
    };
    window.addEventListener('pagehide', closeCache);
    update();
    show();
    return () => {
      goLive();
      host.dispatchEvent(new Event('rewind-dispose'));
      host.remove();
      window.removeEventListener('pagehide', closeCache);
      player.removeEventListener('pointermove', show);
      clearTimeout(hideTimer);
      clearTimeout(noticeTimer);
      clearInterval(timer);
    };
  }

  // 只监视网页播放器自己建立的 MediaSource。回看播放器使用原始 createURL。
  URL.createObjectURL = function (object) {
    const url = createURL(object);
    if (!(object instanceof MediaSource)) return url;
    const tracks = [];
    const add = object.addSourceBuffer;
    let unmount;
    object.addSourceBuffer = function (type) {
      const buffer = add.call(this, type);
      if (/^(video|audio)\/mp4/i.test(type)) tracks.push(new Track(buffer, type, tracks));
      return buffer;
    };
    // 播放器可能先在文档外开始缓冲，稍后才挂到直播间。
    const poll = setInterval(() => {
      if (!tracks.length || tracks.some(t => !t.end)) return;
      const live = [...document.querySelectorAll('#live-player video, #live-player-ctnr video')]
        .find(v => v.currentSrc === url || v.src === url);
      if (!live) return;
      clearInterval(poll);
      unmount = mount(live, tracks);
    }, 300);
    object.addEventListener('sourceclose', () => {
      clearInterval(poll);
      unmount?.();
      for (const track of tracks) track.reset();
      tracks.length = 0;
    }, { once: true });
    return url;
  };
})();

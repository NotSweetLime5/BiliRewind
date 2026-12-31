(() => {
  'use strict';
  const archive = globalThis.__biliRewindArchive;
  delete globalThis.__biliRewindArchive;
  const roomId = () => location.pathname.match(/^\/(?:blanc\/)?(\d+)\/?$/)?.[1];
  if (!roomId() || !window.MediaSource) return;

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
  const RAW_TARGET = (navigator.deviceMemory <= 4 ? 32 : 64) * MB;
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
  function formatEstimate(seconds) {
    if (seconds < 60) return Math.floor(seconds) + ' 秒';
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return minutes + ' 分钟';
    return Math.floor(minutes / 60) + ' 小时' + (minutes % 60 ? ' ' + minutes % 60 + ' 分钟' : '');
  }

  const cacheBytes = tracks => tracks.reduce((n, t) => n + t.bytes, 0);
  const allTracks = () => room.streams.flatMap(s => s.tracks);
  const through = tracks => Math.min(...tracks.map(t => t.end));
  const TOLERANCE = 0.12;
  const durationLimit = tracks => room.smartCapable || tracks.some(t => t.canCompact) ? smartMinutes : rollingMinutes;

  // 同一房间的所有轨道共用一个库和锁。异常关页后只回收未被占用的本扩展缓存。
  let trackId = 0;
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

    // 同一段的分轨数据一起提交，任一写入失败就完整保留页内副本。
    async run(method, entries) {
      await this.ready;
      return new Promise((resolve, reject) => {
        const tx = this.db.transaction('clips', method === 'get' ? 'readonly' : 'readwrite');
        const store = tx.objectStore('clips');
        tx.onabort = () => reject(tx.error);
        try {
          const requests = entries.map(entry => method === 'put'
            ? store.put(entry.part.blob, entry.key) : store[method](entry));
          tx.oncomplete = () => resolve(method === 'get' ? requests.map(r => r.result) : undefined);
        } catch (error) {
          tx.abort();
          reject(error);
        }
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
  function trimCache(stream) {
    if (whole) return;
    const tracks = stream.attached ? allTracks() : stream.tracks;
    const latest = through(stream.tracks);
    let excess = cacheBytes(tracks) - maxMB * MB;
    const minutes = durationLimit(tracks);
    for (const track of tracks) {
      const cutoff = minutes == null ? -Infinity : latest - minutes * 60 - PREROLL;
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
        store.run('delete', [IDBKeyRange.bound([track.id, 0], [track.id, track.deleteThrough])]).catch(() => {
          if (store === track.store) track.storeError = true;
        });
        track.deleteThrough = null;
      }
      if (track.head >= 512) {
        track.parts.splice(0, track.head);
        track.head = 0;
      }
    }
    if (stream.attached) {
      room.streams = room.streams.filter(s => {
        if (s === active || !s.closed || s.tracks.every(t => t.first)) return true;
        for (const t of s.tracks) t.reset();
        return false;
      });
    }
  }

  // B 站可能将 ftyp、moov、moof、mdat 分别交给 appendBuffer。
  // 单独保留初始化段，后续只按媒体时间保存可滚动淘汰的分片。
  const compactable = mime => /^video\/mp4/i.test(mime) && /avc[13]|av01|hvc1|hev1/i.test(mime);
  class Track {
    constructor(buffer, type, stream) {
      this.id = ++trackId;
      this.type = type;
      this.canCompact = !!(archive && compactable(type) &&
        window.VideoEncoder && window.VideoDecoder && window.OffscreenCanvas && window.SourceBuffer?.prototype.changeType);
      this.next = 0;
      this.reset();
      const change = buffer.changeType;
      if (change) buffer.changeType = mime => {
        change.call(buffer, mime);
        this.type = mime;
      };
      const append = buffer.appendBuffer;
      buffer.appendBuffer = data => {
        const result = append.call(buffer, data);
        if (!stream.closed) this.collect(data, buffer.timestampOffset);
        return result;
      };
      buffer.addEventListener('updateend', () => {
        if (stream.closed) return;
        const ranges = buffer.buffered;
        if (!ranges.length) {
          this.emptyBuffer = true;
          return;
        }
        if (!this.pending.length) return;
        const raw = ranges.start(ranges.length - 1);
        const end = ranges.end(ranges.length - 1);
        // 单独收到 moof 时旧缓冲的尾点不动，等 mdat 确认后才能推进时间。
        if (this.emptyBuffer && end + this.base <= this.end) {
          this.base = this.end - raw;
        }
        this.emptyBuffer = false;
        if (end + this.base <= this.end) return;
        const start = Math.max(this.end, raw + this.base);
        const blob = this.pending.length === 1 ? this.pending[0] : new Blob(this.pending);
        if (this.parts.at(-1)?.init !== this.init) this.bytes += this.init.size;
        this.bytes += blob.size;
        const time = performance.now();
        this.arrival ??= { time, start, duration: end + this.base - start };
        this.lastReceived = time;
        this.end = end + this.base;
        // 按媒体时长加权估算最近约 12 秒的来流速度，和分片大小、网络突发无关。
        const duration = this.end - start;
        const decay = Math.max(0, 1 - duration / 12);
        this.recentBytes = this.recentBytes * decay + blob.size;
        this.recentSeconds = this.recentSeconds * decay + duration;
        // 以新到的媒体时长衰减过去约一分钟的压缩结果。停编或跟不上来流时，
        // 未处理的输入也计入分母，不能假定每一段都能按成功样本的比例压缩。
        const stats = this.compression;
        if (stats) {
          const keep = Math.exp(-duration / 60);
          stats.incoming = stats.incoming * keep + blob.size;
          stats.processed *= keep;
          stats.saved *= keep;
        }
        this.parts.push({
          id: this.next++, start, end: this.end, init: this.init, mime: this.type,
          offset: this.offset + this.base, blob, size: blob.size
        });
        const last = this.ranges.at(-1);
        if (last && start <= last.end + TOLERANCE) last.end = this.end;
        else this.ranges.push({ start, end: this.end });
        this.pending = [];
        this.pendingBytes = 0;
        trimCache(stream);
      });
    }

    // 所有轨道共用偏移量，保留原有的音画时间差。
    shift(delta) {
      this.base += delta;
      this.end += delta;
      for (const range of this.ranges) {
        range.start += delta;
        range.end += delta;
      }
      for (const part of this.parts) {
        if (!part) continue;
        part.start += delta;
        part.end += delta;
        part.offset += delta;
      }
    }

    reset() {
      if (this.tempBytes && this.store && !this.store.closed) {
        this.store.run('delete', [IDBKeyRange.bound([this.id, 0], [this.id, this.next])]).catch(() => {});
      }
      this.store = null;
      this.deleteThrough = null;
      this.storeError = false;
      this.pins = new Map();
      this.ranges = [];
      this.base = 0;
      this.parts = [];
      this.pending = [];
      this.init = null;
      this.cursor = this.next;
      this.compression = null;
      this.recentBytes = this.recentSeconds = 0;
      this.head = this.bytes = this.saved = this.compactBytes = this.tempBytes = 0;
      this.pendingBytes = this.end = 0;
    }

    get first() {
      return this.parts[this.head];
    }

    // 精简组只在起点留一条记录。二分时回到组头，避免长直播每次拖动都从头查找。
    partAt(time) {
      let lo = this.head, hi = this.parts.length;
      while (lo < hi) {
        let mid = (lo + hi) >>> 1;
        while (mid > lo && !this.parts[mid]) mid--;
        const part = this.parts[mid];
        if (part.end <= time) lo = mid + (part.span || 1);
        else hi = mid;
      }
      return this.parts[lo];
    }

    // 独立音轨没有视频压缩留下的空槽。用分片中点匹配精简段，避免音画边界
    // 略微错开时反复写入同一份 AAC，也不需要重新编码音频。
    audioFor(clip) {
      const midpoint = p => (p.start + p.end) / 2;
      let lo = this.head, hi = this.parts.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (midpoint(this.parts[mid]) < clip.start) lo = mid + 1;
        else hi = mid;
      }
      const result = [];
      for (let i = lo; i < this.parts.length && midpoint(this.parts[i]) < clip.end; i++) {
        const part = this.parts[i];
        if (!part.temp && /^audio\/mp4/i.test(part.mime)) {
          result.push({ track: this, part, key: [this.id, part.id] });
        }
      }
      return result;
    }

    async moveToTemp(clip, audio) {
      let store = this.store;
      try {
        if (!store) {
          room.store ??= new TempClips();
          store = this.store = room.store;
        }
        const records = [{ track: this, part: clip, key: [this.id, clip.id] }];
        if (audio) records.push(...audio.audioFor(clip));
        await store.run('put', records);
        if (store.closed) return;
        const expired = [];
        for (const { track, part, key } of records) {
          if (whole || !track.first || part.id < track.first.id) {
            expired.push(key);
            continue;
          }
          track.store = store;
          part.temp = true;
          part.blob = null;
          track.tempBytes += part.size;
        }
        if (expired.length) await store.run('delete', expired);
      } catch {
        if (store === this.store) this.storeError = true;
      }
    }

    drop() {
      const { id, size, span = 1, saved = 0, temp, init, end } = this.first;
      const released = size + (this.parts[this.head + span]?.init === init ? 0 : init.size);
      if (end >= this.ranges[0].end) this.ranges.shift();
      this.pins.delete(id);
      if (temp) {
        this.tempBytes -= size;
        this.deleteThrough = id;
      }
      if (saved) this.compactBytes -= size;
      this.bytes -= released;
      this.saved -= saved;
      // 立即释放引用，批量整理空槽，避免每次更新都移动数万条记录。
      this.parts[this.head] = null;
      this.head += span;
      if (this.first) this.ranges[0].start = this.first.start;
      return released;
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
          this.pending = [];
          this.pendingBytes = 0;
          this.compression = null;
          this.recentBytes = this.recentSeconds = 0;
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

  // 只允许跳到音视频都收到的区间。重连即使没有缺口也保留独立的解码边界。
  function playable(stream) {
    let ranges = stream.tracks[0].ranges;
    for (const track of stream.tracks.slice(1)) {
      const common = [];
      let i = 0;
      for (const a of ranges) {
        while (track.ranges[i]?.end <= a.start) i++;
        for (let j = i; track.ranges[j]?.start < a.end; j++) {
          const b = track.ranges[j];
          common.push({ start: Math.max(a.start, b.start), end: Math.min(a.end, b.end) });
        }
      }
      ranges = common;
    }
    return ranges.map(r => ({ ...r, stream }));
  }

  // 回看用独立的 MediaSource。只送入播放点附近的一小段，避免让浏览器
  // 的解码缓冲区承担整场缓存，也不会改变直播播放器自己的播放位置。
  function replay(video, range, target, paused, onReady, onFailed) {
    const { tracks } = range.stream;
    const source = new MediaSource();
    const url = createURL(source);
    let stopped = false;
    let started = false;
    const feeds = [];
    const fail = () => { if (!stopped) onFailed(); };
    const timeout = setTimeout(fail, 10000);
    function ready() {
      if (stopped) return;
      clearTimeout(timeout);
      onReady();
    }

    function checkReady() {
      // 分轨时视频可能先就绪。元数据到达前定位会被浏览器重置为零。
      if (started || stopped || video.readyState === 0) return;
      const ranges = video.buffered;
      for (let i = 0; i < ranges.length; i++) {
        if (ranges.end(i) <= target + 0.1) continue;
        started = true;
        if (paused) video.addEventListener('seeked', ready, { once: true });
        video.currentTime = Math.max(target, ranges.start(i));
        if (!paused) video.play().then(ready, fail);
        return;
      }
    }

    function feed(track) {
      const hit = track.partAt(target);
      // 精简片段从关键帧开始，可以跳过前面无关的临时缓存读取。
      const preroll = /^audio\/mp4/i.test(track.type) && /mp4a/i.test(track.type) ? 0.25 : PREROLL;
      const start = hit?.type || hit?.key ? hit : track.partAt(Math.max(range.start, target - preroll));
      let activeType = start.type || start.mime, activeInit;
      const buffer = source.addSourceBuffer(activeType);
      let next = start.id, through = start.start;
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
          if (!part || part.start > ahead || part.start > through + TOLERANCE) return;
          const batch = [], keys = [], slots = [];
          // 精简段自带初始化信息。切回原画时恢复原始解码配置，音频分轨不受影响。
          const type = part.type || part.mime;
          if (type !== activeType) {
            buffer.changeType(type);
            activeType = type;
          }
          if (!part.type && activeInit !== part.init) batch.push(part.init);
          activeInit = part.type ? null : part.init;
          const compact = !!part.type;
          let count = 0, bytes = 0;
          for (let i = first; i < track.parts.length; i++) {
            const item = track.parts[i];
            if (i !== first && (compact || item.type || item.init !== part.init || item.start > through + TOLERANCE)) break;
            if (item.offset !== part.offset || item.start > ahead || (count && bytes + item.size > MB)) break;
            if (item.temp) {
              keys.push([track.id, item.id]);
              slots.push(batch.length);
            }
            batch.push(item.blob);
            through = item.end;
            bytes += item.size;
            count += item.span || 1;
            if (compact) break;
          }
          if (keys.length) {
            const blobs = await track.store.run('get', keys);
            for (let i = 0; i < blobs.length; i++) {
              if (!blobs[i]) return fail();
              batch[slots[i]] = blobs[i];
            }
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
      feeds.push(pump);
      pump();
    }

    source.addEventListener('sourceopen', () => {
      if (stopped) return;
      try { tracks.forEach(feed); } catch { fail(); }
    }, { once: true });
    video.addEventListener('loadedmetadata', checkReady);
    video.addEventListener('error', fail);
    video.src = url;
    const timer = setInterval(() => feeds.forEach(pump => pump()), 350);
    return () => {
      stopped = true;
      clearInterval(timer);
      clearTimeout(timeout);
      video.removeEventListener('seeked', ready);
      video.removeEventListener('loadedmetadata', checkReady);
      video.removeEventListener('error', fail);
      video.pause();
      video.removeAttribute('src');
      video.load();
      URL.revokeObjectURL(url);
    };
  }

  function mount(live, stream) {
    const { tracks } = stream;
    const clockTrack = tracks.find(t => /^video/i.test(t.type)) || tracks[0];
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
        #rewind10 { padding:0 1px }
        #back:enabled { background:#d73970; padding:0 10px }
        #back:enabled:hover { background:#f35088 }
        #back:disabled:before { content:""; height:7px; width:7px; border-radius:50%; background:#ff6699 }
        label { display:flex; align-items:center }
        #timeline { flex:1; position:relative; min-width:36px; display:flex; flex-direction:column }
        canvas { display:block; width:100%; height:19px; cursor:pointer; margin-bottom:-4px }
        input[type=range] { appearance:none; height:22px; margin:0; width:100%; background:transparent;
          border:0; cursor:pointer; touch-action:none }
        input::-webkit-slider-runnable-track { height:4px; border-radius:2px;
          background:var(--gaps,none),linear-gradient(to right,#fb7299 var(--pct),#ffffff56 var(--pct)) }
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
        @container (max-width:480px) { #rewind10, #limit, #moments b { display:none } section { padding:4px; gap:3px; font-size:12px } }
        @container (max-width:390px) { #status { display:none } button { padding:0 3px } }
      </style>
      <video hidden playsinline></video>
      <section aria-label="直播回看">
        <button id="rewind10" title="后退 10 秒" aria-label="后退 10 秒">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path d="M5 8a9 9 0 1 1-1.6 8M5 3v5h5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>
            <text x="12" y="16.5" text-anchor="middle" fill="currentColor" font-size="10" font-weight="bold">10</text>
          </svg>
        </button>
        <button id="pause" hidden>暂停</button>
        <select id="rate" hidden aria-label="回放倍速">
          <option value="1">1×</option><option value="1.5">1.5×</option>
          <option value="2">2×</option><option value="3">3×</option>
        </select>
        <span id="status"></span>
        <div id="timeline">
          <canvas hidden aria-label="弹幕热力图，金色标记为看点"></canvas>
          <input type="range" min="0" max="1" step="0.1" value="1" aria-label="回看进度，左右键跳转 5 秒，按住 Shift 跳转 30 秒">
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
            <small id="earliest"></small><small id="forecast"></small><small id="economy"></small></div>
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
    const label = $('#status'), back = $('#back'), pause = $('#pause'), rewind10 = $('#rewind10');
    const settings = $('#settings'), form = $('#cache'), field = $('#minutes');
    const rate = $('#rate'), size = $('#size'), meter = $('meter');
    const entire = $('#whole'), earliest = $('#earliest');
    const supported = room.smartCapable;
    let smart = supported && !whole;
    const temporary = !!(window.IDBFactory && navigator.locks && crypto.randomUUID);
    if (supported) {
      field.required = false;
      field.placeholder = '不限';
    }
    const heat = $('canvas'), moments = $('#moments'), panel = $('aside'), cards = $('#cards');
    const { chat } = room;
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
    let stop, loading, pauseOnLoad, muted, notice, dragging = false, hideTimer, noticeTimer;
    let { begin, origin } = room;
    let edge = 0, ranges = [], playing;
    let pressure = false, compressionError = false, protectedFrom = -Infinity;
    let slowUntil = 0, pauseUntil = 0, nextJob = 0, lastTick = 0;
    let pauses = 0, pauseStart = 0, backoff = 0;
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
      if (delay > 300 || dropped >= 0.12 || stalled) {
        if (now >= pauseUntil) {
          pauseStart = now;
          pauses++;
        }
        pauseUntil = now + 2500;
      }
      if (delay > 80 || dropped >= 0.04 || stalled) slowUntil = now + 8000;
    }
    function qualityAt(time) {
      const range = ranges.find(r => r.start <= time && time < r.end);
      if (!range) return time < edge ? '断流 · 跳至下一段' : '';
      const picture = range.stream.tracks.find(t => t.canCompact);
      if (!picture || (!smart && !picture.saved)) return '';
      const part = picture.partAt(time);
      return part?.type ? (part.height ? '精简 ' + part.height + 'p' : '精简') : '原画';
    }

    // 以可独立解码的一整组为单位计费。相邻看点共享同一组，较高优先级可以替换旧保留。
    function reserve(track, first, size, score) {
      const budget = Math.min(maxMB * MB * 0.2, RAW_TARGET / 2);
      if (size > budget) return false;
      const pins = allTracks().flatMap(t => [...t.pins.values()]);
      let total = pins.reduce((sum, p) => sum + p.size, size);
      if (total > budget) {
        pins.sort((a, b) => a.score - b.score || a.id - b.id);
        let count = 0;
        while (total > budget) {
          const pin = pins[count++];
          if (!pin || pin.score >= score) return false;
          total -= pin.size;
        }
        for (const pin of pins.slice(0, count)) {
          pin.track.pins.delete(pin.id);
          pin.track.cursor = Math.min(pin.track.cursor, pin.id);
        }
      }
      track.pins.set(first.id, { id: first.id, track, size, score });
      return true;
    }

    function tier(track, first, last, size) {
      let nearby = false, score = 0;
      for (const peak of chat.peaks) {
        if (peak.time > last.end + 22) break;
        const distance = Math.max(0, first.start - peak.time, peak.time - last.end);
        if (distance > 22) continue;
        nearby = true;
        const confirmed = peak.ai && !peak.ai.failed;
        if (distance > (confirmed || peak.played ? 8 : 3)) continue;
        const priority = peak.played ? 4 : confirmed ? 3 : 1;
        score = Math.max(score, priority * 10 - distance + Math.min(1, (peak.count || 0) / 100));
      }
      if (score && reserve(track, first, size, score)) return 'original';
      return nearby ? 'highlight' : 'ordinary';
    }

    function watching(start, end) {
      if (!stop) return false;
      const now = loading ?? video.currentTime;
      return start < now + (pressure ? 15 : 30) && end > now - PREROLL - 2;
    }

    function candidate(videos, cutoff) {
      for (const track of videos) {
        if (!track.first) continue;
        let index = track.head + Math.max(0, track.cursor - track.first.id);
        while (index < track.parts.length) {
          const item = track.parts[index];
          if (item.end > cutoff) break;
          if (!item.type && !item.checked && item.key !== false && compactable(item.mime) && item.size <= archive.maxInputBytes &&
              !track.pins.has(item.id) && !watching(item.start, item.end)) return { track, index };
          index += item.span || 1;
          track.cursor = item.id + (item.span || 1);
        }
      }
    }

    function retention(used, minutes, available, saved) {
      const capacity = maxMB * MB;
      const free = Math.max(0, capacity - used);
      let rate = 0, retained = 0;
      for (const track of tracks) {
        const input = track.recentBytes / Math.max(track.recentSeconds, 0.01);
        rate += input;
        const stats = track.compression;
        // 至少积累约 12 秒才完全采用实测节省率。独立音轨按原码率计入。
        const ratio = stats ? stats.saved / Math.max(stats.processed, stats.incoming, input * 12, 1) : 0;
        retained += input * (1 - ratio);
      }
      const spaceLeft = free / Math.max(1, retained);
      const timeLeft = minutes == null ? Infinity : Math.max(0, minutes * 60 - (edge - begin));
      if (!form.hidden) {
        // 清理积压时短时间内压完的可能比新收到的更多。画质调节仍看近期吞吐，
        // 展示的收益则不能超过现存全部片段（包括原画和音轨）的实际节省比例。
        const measuredRate = rate * used / Math.max(1, used + saved);
        const measuredLeft = free / Math.max(1, measuredRate);
        $('#forecast').textContent = !smart || stream.closed ? '' :
          tracks.some(t => t.recentSeconds < 3) ? '正在估算可保留时长…' :
          '按近期码率预计可保留约 ' + formatEstimate(available + Math.min(spaceLeft, measuredLeft, timeLeft));
      }
      // 时长留空时以再容纳 5 分钟作为调节余量，不限制历史长度。
      // 按目标缺口逐步降低码率，同时在接近硬上限时为原画写入留余量。
      const goal = minutes == null ? 300 : timeLeft;
      const spaceLoad = used / capacity;
      const economy = clamp(Math.max((spaceLoad - 0.72) / 0.18,
        (1.1 - spaceLeft / Math.max(1, goal)) / 0.6), 0, 1);
      return { rate, spaceLoad, economy, rawSeconds: free / Math.max(1, rate) };
    }

    async function compressNext(used, videos, { rate, spaceLoad, economy, rawSeconds }) {
      if (!smart) return;
      const now = performance.now();
      observeLoad(now);
      if (encoding || loading != null || now < pauseUntil || now < nextJob) return;
      const raw = videos.reduce((n, t) => n + t.bytes - t.compactBytes, 0);
      // 触发后多处理一些积压，避免刚压缩一段就停下来。优先保留近期原画。
      const load = Math.max(spaceLoad / 0.72, raw / RAW_TARGET, 30 / Math.max(1, rawSeconds));
      pressure = load >= (pressure ? 0.75 : 1);
      // 容量小或码率高时，固定保留 65 秒可能让最老的分片在压缩前就被清掉。
      // 已精简的历史也占用总容量。至少留 12 秒供看点审核和近期回看。
      const budget = Math.min(RAW_TARGET, maxMB * MB - (used - raw));
      const recent = clamp(budget / Math.max(1, rate) * 0.5, 12, load >= 1.8 ? 35 : 65);
      const cutoff = edge - (pressure ? recent : 1800);
      if (stop && Math.abs(video.currentTime - protectedFrom) >= 20) {
        protectedFrom = video.currentTime;
        for (const videoTrack of videos) videoTrack.cursor = 0;
      }
      const job = candidate(videos, cutoff);
      if (!job) return;
      const { track } = job;
      let { index } = job;
      const first = track.parts[index];
      const init = first.init;
      const group = [first];
      let joined = false;
      const measure = (size, saved) => {
        if (track.closed || track.init !== init) return;
        const stats = track.compression ??= { incoming: 0, processed: 0, saved: 0 };
        stats.processed += size;
        stats.saved += saved;
      };
      const rejectGroup = () => {
        if (joined) {
          // 部分直播源的分片单独有效，拼接后时间戳却不连续。退回逐组处理。
          for (const part of group) part.single = true;
          track.cursor = Math.min(track.cursor, first.id);
        } else {
          first.checked = true;
          measure(group.reduce((n, item) => n + item.size, 0), 0);
        }
      };
      // 短时掉帧只挂起当前任务。持续过载才放弃这组，不能一恢复就从同一帧重启。
      const initialPauses = pauses;
      const paused = () => performance.now() < pauseUntil;
      let interrupted = false, overloaded = false, started = false;
      const cancelled = () => {
        if (interrupted) return true;
        overloaded = pauses - initialPauses >= 3 || (paused() && performance.now() - pauseStart >= 9000);
        return interrupted = overloaded || !smart || !host.isConnected || dragging ||
          loading != null || !track.first || track.first.id > first.id;
      };
      function interrupt() {
        if (!started || !track.first || track.first.id > first.id) return;
        if (overloaded) {
          backoff = Math.min(60000, backoff ? backoff * 2 : 5000);
          nextJob = performance.now() + backoff;
          slowUntil = nextJob + 8000;
        } else if (!first.retried) {
          first.retried = true;
          track.cursor = Math.min(track.cursor, first.id);
          return;
        }
        for (const part of group) part.checked = true;
        measure(group.reduce((n, p) => n + p.size, 0), 0);
      }
      encoding = true;
      try {
        // 短分片各自编码会反复写入关键帧和初始化信息。只合并连续的普通画面，
        // 看点与正在看的位置仍按原关键帧边界处理，避免扩大原画保护区。
        const until = first.start + 6;
        const join = !first.single && !first.retried && !watching(first.start, until) &&
          !chat.peaks.some(p => p.time > first.start - 22 && p.time < until + 22);
        let bytes = first.size, boundary = 0;
        for (let i = index + 1; i < Math.min(track.parts.length, index + 201); i++) {
          const next = track.parts[i];
          if (!next || cancelled()) return;
          if (next.init !== init || next.start > group.at(-1).end + TOLERANCE || next.type) {
            boundary = group.length;
            break;
          }
          if (next.key ??= await archive.startsWithKey(init, next.blob)) {
            boundary = group.length;
            if (!join || next.checked || next.single || next.retried || track.pins.has(next.id)) break;
          }
          if (track.parts[index] !== first) return;
          if (next.offset !== first.offset || next.end - first.start > 12) break;
          if (boundary && (next.end > until + 0.001 || next.end > cutoff || bytes + next.size > 4 * MB)) break;
          if (next.end > cutoff) return;
          if (bytes + next.size > archive.maxInputBytes) break;
          group.push(next);
          bytes += next.size;
        }
        if (cancelled()) return;
        if (group.at(-1) === track.parts.at(-1)) {
          if (track.closed) boundary = group.length;
          else if (!boundary) return;
        }
        if (!boundary) { first.checked = true; return; }
        group.length = boundary;
        const last = group.at(-1);
        const size = group.reduce((n, item) => n + item.size, 0);
        joined = group.some((item, i) => i > 0 && item.key);
        track.cursor = last.id + 1;
        if (watching(first.start, last.end)) return;
        const level = tier(track, first, last, size);
        if (level === 'original') return measure(size, 0);
        const start = performance.now();
        started = true;
        const result = await archive.compact(init, group.map(p => p.blob), cancelled, {
          slow: () => performance.now() < slowUntil,
          paused,
          pacing: () => !document.hidden && !(stop ? video : live).paused,
          economy,
          joined,
          ordinary: level === 'ordinary'
        });
        if (cancelled() || watching(first.start, last.end)) return interrupt();
        const elapsed = performance.now() - start;
        if (start >= slowUntil && elapsed > (last.end - first.start) * 900) slowUntil = performance.now() + 8000;
        nextJob = performance.now() + Math.min(1200, elapsed * (slowUntil > performance.now() ? 1 : 0.2));
        if (!result || (joined && Math.abs(result.duration - (last.end - first.start)) > TOLERANCE)) {
          rejectGroup();
          return;
        }
        // 编码期间前面的分片可能已被清理。重新定位，整组一次写回。
        index = track.head + first.id - track.first.id;
        if (track.parts[index] !== first || track.parts[index + group.length - 1] !== last) return;
        const saved = size - result.blob.size;
        const clip = { ...first, blob: result.blob, type: result.type, height: result.height,
          size: result.blob.size, end: last.end, span: group.length, saved };
        track.parts[index] = clip;
        track.parts.fill(null, index + 1, index + group.length);
        track.bytes -= saved;
        track.saved += saved;
        track.compactBytes += clip.size;
        measure(size, saved);
        backoff = 0;
        compressionError = false;
        if (temporary && !track.storeError) {
          const owner = room.streams.find(s => s.tracks.includes(track));
          const audio = owner?.tracks.find(t => /^audio\/mp4/i.test(t.type) && !t.canCompact);
          await track.moveToTemp(clip, audio);
        }
      } catch {
        if (cancelled()) {
          interrupt();
        } else {
          rejectGroup();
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
      peak.played = true;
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
    let lastDraw = -1, peaksChanged = !!chat.peaks.length;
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
      if (stream.closed && !host.isConnected) return detach(stream);
      if (!tracks.length || dragging) return;
      const pooled = allTracks();
      const videos = pooled.filter(t => t.canCompact);
      const used = cacheBytes(pooled);
      const saved = videos.reduce((n, t) => n + t.saved, 0);
      const usage = '已用 ' + formatSize(used) + (whole ? ' · 整场保留' : ' / ' + formatSize(maxMB * MB));
      settings.title = '缓存设置 · ' + usage;
      if (!form.hidden) {
        $('#used').textContent = usage;
        meter.hidden = whole;
        meter.max = maxMB * MB;
        meter.value = used;
        const temp = pooled.reduce((n, t) => n + t.tempBytes, 0);
        const pinned = videos.reduce((n, t) => n + [...t.pins.values()].reduce((s, p) => s + p.size, 0), 0);
        $('#economy').textContent = !supported ? '当前视频或浏览器不支持智能保留' :
          smart || saved ? '已节省 ' + formatSize(saved) +
            ' · 页内媒体 ' + formatSize(used - temp) +
            (smart && !tracks.some(t => t.canCompact) ? ' · 当前画质暂不支持压缩' : '') +
            (pinned ? ' · 看点原画 ' + formatSize(pinned) : '') +
            (temp ? ' · 临时缓存 ' + formatSize(temp) : '') +
            (pooled.some(t => t.storeError) ? ' · 临时缓存不可用，保留页内副本' : '') +
            (smart && (performance.now() < pauseUntil || (backoff && performance.now() < nextJob)) ? ' · 暂缓压缩' :
              smart && performance.now() < slowUntil ? ' · 降速压缩' : encoding ? ' · 压缩中' :
              compressionError ? ' · 编码失败，保留原片' : '') : '';
      }
      host.dataset.base = clockTrack.base;
      const liveEdge = stream.closed ? through(tracks) : Math.min(live.currentTime + clockTrack.base, through(tracks));
      if (stream.closed) back.textContent = stop ? '退出回看' : '等待重连';
      const spans = room.streams.flatMap(playable);
      edge = Math.max(0, liveEdge, spans.findLast(r => r.stream !== stream)?.end ?? 0);
      const empty = !spans.length;
      const minutes = durationLimit(tracks);
      const cutoff = Math.max(begin, whole || minutes == null ? 0 : edge - minutes * 60);
      ranges = spans.filter(r => r.end > cutoff && r.start < edge);
      begin = empty ? edge : Math.max(cutoff, ranges[0]?.start ?? edge);
      if (edge <= begin) {
        if (stop) goLive();
        rewind10.disabled = slider.disabled = true;
        label.textContent = !whole && empty && edge > 0 ? '请调高容量' : '等待缓存';
        label.title = earliest.textContent = $('#forecast').textContent = '';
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
      const available = ranges.reduce((sum, r) => sum + Math.min(r.end, edge) - Math.max(r.start, begin), 0);
      const plan = retention(used, minutes, available, saved);
      if (smart) compressNext(used, videos, plan);
      rewind10.disabled = slider.disabled = available < 1;
      const gaps = [];
      const percent = t => 100 * (t - begin) / (edge - begin) + '%';
      for (let i = 1; i < ranges.length; i++) {
        const a = ranges[i - 1].end, b = ranges[i].start;
        if (b > a + TOLERANCE) {
          gaps.push('linear-gradient(to right, transparent ' + percent(a) + ', #181922 ' +
            percent(a) + ' ' + percent(b) + ', transparent ' + percent(b) + ')');
        }
      }
      slider.style.setProperty('--gaps', gaps.join(',') || 'none');
      const time = loading ?? (stop ? video.currentTime : edge);
      slider.value = time;
      slider.style.setProperty('--pct', 100 * clamp((time - begin) / (edge - begin), 0, 1) + '%');
      label.textContent = notice || (loading != null ? '载入中…' :
        stop ? (qualityAt(time) || '回看') + ' −' + clock(Math.max(0, edge - time)) : '已缓存 ' + clock(available));
      slider.setAttribute('aria-valuetext', stop ? label.textContent : back.textContent);
      if (stop && loading == null) {
        if (time < begin - 1 || time >= edge - 0.35) return goLive();
        const i = ranges.findIndex(r => r.stream === playing.stream && r.start <= time + TOLERANCE &&
          r.end >= time - TOLERANCE);
        if (i >= 0 && !video.paused && ranges[i + 1] && time >= ranges[i].end - 0.2) seek(ranges[i + 1].start);
      }
    }
    function goLive() {
      if (!stop) return;
      protectedFrom = -Infinity;
      if (smart) for (const track of allTracks()) track.cursor = 0;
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
    function seek(time, paused = false) {
      const range = ranges.find(r => r.end > time + 0.1);
      if (!range) return goLive();
      time = Math.max(time, begin, range.start);
      if (time >= edge - 0.5) return goLive();
      notice = '';
      if (stop && loading == null && playing.stream === range.stream && !video.error) {
        const buffered = video.buffered;
        for (let i = 0; i < buffered.length; i++) {
          if (buffered.start(i) > time || buffered.end(i) < time + 0.1) continue;
          video.currentTime = time;
          if (paused) video.pause();
          else if (video.paused) video.play().catch(goLive);
          pause.textContent = paused ? '播放' : '暂停';
          update();
          show();
          return;
        }
      }
      playing = range;
      if (stop) stop();
      else muted = live.muted;
      pauseOnLoad = paused;
      loading = time;
      video.volume = live.volume;
      video.muted = muted;
      // 重建回放源时浏览器会先恢复默认速率，首帧前就保留用户选择。
      video.defaultPlaybackRate = Number(rate.value);
      back.disabled = false;
      back.textContent = '回到直播';
      stop = replay(video, range, time, paused, () => {
        live.muted = true;
        video.hidden = pause.hidden = rate.hidden = false;
        video.playbackRate = Number(rate.value);
        host.setAttribute('replay', '');
        pause.textContent = paused ? '播放' : '暂停';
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
      if (loading != null) return;
      if (video.paused) video.play().catch(goLive);
      else video.pause();
      pause.textContent = video.paused ? '播放' : '暂停';
    }
    pause.onclick = video.onclick = toggle;
    rate.onchange = () => { video.playbackRate = Number(rate.value); };
    back.onclick = goLive;
    const isPaused = () => !!stop && (loading == null ? video.paused : pauseOnLoad);
    // 按实际能播放的秒数移动。遇到断流时，剩余的秒数从下一段接着算。
    function skip(seconds) {
      if (slider.disabled) return;
      const time = loading ?? (stop ? video.currentTime : edge);
      const forward = seconds > 0;
      let left = Math.abs(seconds);
      for (let n = 0; n < ranges.length; n++) {
        const range = ranges[forward ? n : ranges.length - n - 1];
        const start = Math.max(range.start, forward ? time : begin);
        const end = Math.min(range.end, forward ? edge : time);
        if (end <= start) continue;
        if (left <= end - start) return seek(forward ? start + left : end - left, isPaused());
        left -= end - start;
      }
      seek(forward ? edge : begin, isPaused());
    }
    rewind10.onclick = () => skip(-10);
    slider.onkeydown = event => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      skip((event.key === 'ArrowLeft' ? -1 : 1) * (event.shiftKey ? 30 : 5));
    };
    function updateLimit() {
      const minutes = durationLimit(tracks);
      $('#limit').textContent = whole ? '整场' : minutes == null ? '智能' : minutes % 60 === 0 ? minutes / 60 + '小时' : minutes + '分钟';
    }
    function displayPolicy() {
      field.disabled = size.disabled = entire.checked;
      $('#policy').textContent = entire.checked
        ? '本页不设时长和空间上限。4 Mbps 每小时约占 1.8 GB。仅保留已收到的内容，刷新、换房或关页会清空。'
        : supported
        ? '智能保留 · 时长留空只按容量清理。普通历史最高精简至 540p，看点附近最高 720p，重点片段按预算保留原画。压缩不可逆。' +
          (temporary && !allTracks().some(t => t.storeError) ? '精简画面和对应音频使用浏览器临时缓存，可能写入磁盘，共用空间上限。' : '临时缓存不可用，精简片段保留在页内。')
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
      if (smart) for (const track of allTracks()) {
        track.pins.clear();
        track.cursor = 0;
      }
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
      trimCache(stream);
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
      seek(slider.valueAsNumber, isPaused());
    };
    slider.onlostpointercapture = slider.onpointercancel = () => {
      dragging = false;
      hint.hidden = true;
    };
    for (const event of ['click', 'dblclick', 'pointerdown', 'mousedown', 'keydown', 'keyup']) {
      root.addEventListener(event, e => e.stopPropagation());
    }
    player.append(host);
    const timer = setInterval(update, 250);
    update();
    host.dispatchEvent(new Event('rewind-ready', { bubbles: true }));
    player.addEventListener('pointermove', show);
    const resume = room.resume;
    room.resume = null;
    if (resume && resume.time >= begin && resume.time < edge - 0.5) {
      rate.value = resume.rate;
      seek(resume.time, resume.paused);
    }
    show();
    return offline => {
      host.dispatchEvent(new Event('rewind-dispose'));
      if (offline) return;
      room.begin = begin;
      room.origin = origin;
      if (stop) {
        room.resume = { time: loading ?? video.currentTime, rate: rate.value, paused: isPaused() };
        stop();
        live.muted = muted;
      }
      host.remove();
      player.removeEventListener('pointermove', show);
      clearTimeout(hideTimer);
      clearTimeout(noticeTimer);
      clearInterval(timer);
    };
  }

  // 历史归同一页的同一房间所有。已结束的流只留下片段和时间索引。
  let room, active, unmount, encoding = false;
  function detach(stream, offline = false) {
    if (stream.closed && active !== stream) return;
    stream.closed = true;
    if (active === stream) {
      unmount?.(offline);
      if (!offline) unmount = active = null;
    }
    for (const track of stream.tracks) {
      track.pending = [];
      track.pendingBytes = 0;
      track.closed = true;
      track.header = null;
      if (!stream.attached) track.reset();
    }
  }

  function changeRoom(id) {
    if (room?.id === id) return;
    if (active) detach(active);
    if (room) {
      room.store?.close();
      for (const track of allTracks()) track.reset();
    }
    room = { id, streams: [], begin: 0, chat: { bins: [], peaks: [] } };
  }
  changeRoom(roomId());
  setInterval(() => changeRoom(roomId()), 500);
  window.addEventListener('pagehide', e => {
    if (!e.persisted) changeRoom(null);
  });

  function attach(live, stream) {
    if (active) detach(active);
    const prev = room.streams.at(-1);
    const tracks = stream.tracks;
    // 切到无法压缩的画质时，沿用原来的时长设置，避免误删超过两小时的历史。
    room.smartCapable ||= tracks.some(t => t.canCompact);
    if (prev) {
      const first = tracks.find(t => /^video/i.test(t.type)) || tracks[0];
      const last = Math.max(...prev.tracks.map(t => t.lastReceived));
      const gap = (first.arrival.time - last) / 1000 - first.arrival.duration;
      const offset = through(prev.tracks) + (gap > 1 ? gap : 0) - Math.max(...tracks.map(t => t.arrival.start));
      for (const track of tracks) track.shift(offset);
    }
    room.streams.push(stream);
    stream.attached = true;
    active = stream;
    trimCache(stream);
    unmount = mount(live, stream);
  }

  // 只监视网页播放器自己建立的 MediaSource。回看播放器使用原始 createURL。
  URL.createObjectURL = function (object) {
    const url = createURL(object);
    if (!(object instanceof MediaSource)) return url;
    changeRoom(roomId());
    const stream = { tracks: [], roomId: room.id };
    const { tracks } = stream;
    const add = object.addSourceBuffer;
    object.addSourceBuffer = function (type) {
      const buffer = add.call(this, type);
      if (/^(video|audio)\/mp4/i.test(type)) tracks.push(new Track(buffer, type, stream));
      return buffer;
    };
    // 播放器可能先在文档外开始缓冲，稍后才挂到直播间。
    const poll = setInterval(() => {
      if (!stream.roomId || stream.roomId !== roomId()) {
        clearInterval(poll);
        detach(stream);
        return;
      }
      if (!tracks.length || tracks.some(t => !t.end)) return;
      const live = [...document.querySelectorAll('#live-player video, #live-player-ctnr video')]
        .find(v => v.currentSrc === url || v.src === url);
      if (!live) return;
      clearInterval(poll);
      attach(live, stream);
    }, 300);
    object.addEventListener('sourceclose', () => {
      clearInterval(poll);
      // 断流时容器还在就允许继续回看，直到新播放器接管。
      detach(stream, stream.roomId === roomId());
    }, { once: true });
    return url;
  };
})();

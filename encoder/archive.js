// 只操作已经收到的 fMP4，所有时间戳都是原分片的媒体时间（不含 SourceBuffer 偏移）。
import {
  Input, BlobSource, MP4, EncodedPacketSink, VideoSampleSink, VideoSample,
  Output, BufferTarget, Mp4OutputFormat, VideoSampleSource, EncodedAudioPacketSource, Quality
} from 'mediabunny';
import { background, listen } from './worker.js';

const open = blob => new Input({ source: new BlobSource(blob), formats: [MP4] });
const first = track => new EncodedPacketSink(track).getFirstPacket({ verifyKeyPackets: true });
const maxInputBytes = 8000000;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function resume(paused, cancelled) {
  while (paused()) {
    if (cancelled()) throw new Error('已取消');
    await sleep(60);
  }
}

async function startsWithKey(init, part) {
  const input = open(new Blob([init, part]));
  try {
    const video = await input.getPrimaryVideoTrack();
    return video && (await first(video))?.type === 'key';
  } finally {
    input.dispose();
  }
}

// 同一次缩略图读回同时检测小字和运动范围。相邻的高对比变化可单独触发刷新，
// 但稀疏的压缩噪点不应让整段画面进入高帧率。
const probeWidth = 160, probeHeight = 90;
function motion(a, b) {
  let count = 0, detail = false;
  const diff = i => Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
  for (let i = 0; i < a.length; i += 4) {
    const delta = diff(i);
    if (delta <= 60) continue;
    if (++count >= 0.06 * probeWidth * probeHeight) return 3;
    if (!detail && delta > 120) {
      detail = (i % (probeWidth * 4) > 0 && diff(i - 4) > 90) ||
        (i >= probeWidth * 4 && diff(i - probeWidth * 4) > 90);
    }
  }
  if (count >= 0.0035 * probeWidth * probeHeight) return 2;
  return detail || count >= 10 ? 1 : 0;
}

async function encodeVideo(track, source, end, cancelled, ordinary, control) {
  const { slow, paused, pacing } = control;
  const width = await track.getDisplayWidth(), height = await track.getDisplayHeight();
  const scale = Math.min(1, (ordinary ? 960 : 1280) / width, (ordinary ? 540 : 720) / height);
  const canvas = new OffscreenCanvas(2 * Math.round(width * scale / 2), 2 * Math.round(height * scale / 2));
  const context = canvas.getContext('2d', { alpha: false, willReadFrequently: !!control.decoder });
  if (scale < 1) context.imageSmoothingQuality = 'high';
  const probe = new OffscreenCanvas(probeWidth, probeHeight).getContext('2d', { willReadFrequently: true });
  probe.imageSmoothingQuality = 'medium';
  let kept, previous, detail, scene = 0, nextProbe = -Infinity, nextFrame = -Infinity;
  let slice = performance.now(), due = slice, lastTime;
  async function emit(until) {
    kept.setDuration(until - kept.timestamp);
    const options = control.quantizer && !detail ? { avc: { quantizer: control.quantizer } } : undefined;
    await source.add(kept, options);
    kept.close();
    kept = null;
  }
  try {
    for await (const sample of new VideoSampleSink(track, control.decoder).samples()) {
      try {
        if (paused()) await resume(paused, cancelled);
        if (cancelled()) throw new Error('已取消');
        const time = sample.timestamp;
        // 按解码时间轴限速，包括丢弃的帧。恢复后不突发追赶暂停期间的进度。
        if (pacing() && lastTime != null) {
          const now = performance.now();
          due = Math.max(now - 25, due + Math.min(0.1, time - lastTime) * (slow() ? 1500 : 700));
          if (due - now > 7) await sleep(due - now);
          if (paused()) await resume(paused, cancelled);
          if (cancelled()) throw new Error('已取消');
        }
        lastTime = time;
        const since = kept ? time - kept.timestamp : Infinity;
        if (time < nextFrame - 0.001) continue;
        // 只定期读回缩略图。检测到运动后直接编码接下来的帧，避免逐帧同步读取像素。
        let refresh = false;
        if (time >= nextProbe) {
          sample.draw(probe, 0, 0, probeWidth, probeHeight);
          const pixels = probe.getImageData(0, 0, probeWidth, probeHeight).data;
          scene = previous ? motion(previous, pixels) : 0;
          if (!previous || scene) previous = pixels;
          refresh = scene === 1;
          nextProbe = time + (scene >= 2 ? (ordinary ? 0.18 : 0.15) : (ordinary ? 0.12 : 0.085));
        }
        if (!refresh && scene < 2 && since < (ordinary ? 0.9 : 0.5)) continue;
        const fps = scene === 2 ? control.localFps : control.fastFps;
        const interval = 1 / (slow() ? Math.min(fps, ordinary ? 8 : 12) : fps);
        // 沿目标时间点累加，避免 30 fps 输入按相邻帧取整后目标 20 fps 只剩 15 fps。
        nextFrame = (time - nextFrame >= interval ? time : nextFrame) + interval;
        if (kept) await emit(time);
        detail = refresh;
        sample.draw(context, 0, 0, canvas.width, canvas.height);
        kept = new VideoSample(canvas, { timestamp: time });
      } finally {
        sample.close();
        // 被跳过的帧也有解码开销。释放帧后再让出主线程。
        if (performance.now() - slice >= 8 && !cancelled()) {
          if (slow() && !pacing()) await sleep(10);
          else if (globalThis.scheduler?.yield) await scheduler.yield();
          else await sleep(0);
          slice = performance.now();
        }
      }
    }
    if (!kept || end <= kept.timestamp) throw new Error('视频时间不连续');
    await emit(end);
    source.close();
  } finally {
    kept?.close();
    canvas.width = probe.canvas.width = 0;
  }
}

async function copyAudio(track, source, cancelled, paused) {
  const decoderConfig = await track.getDecoderConfig();
  for await (const packet of new EncodedPacketSink(track).packets()) {
    if (paused()) await resume(paused, cancelled);
    if (cancelled()) throw new Error('已取消');
    // 部分 B 站合轨流把可独立解码的 AAC 包标成 delta。只纠正标记，保留数据和时间戳。
    const audio = packet.type === 'delta' && await track.determinePacketType(packet) === 'key'
      ? packet.clone({ type: 'key' }) : packet;
    await source.add(audio, { decoderConfig });
  }
  source.close();
}

async function compact(init, parts, cancelled, {
  slow = () => false, paused = () => false, pacing = () => false, economy = 0, ordinary = false, joined = false
} = {}) {
  const size = parts.reduce((n, part) => n + part.size, 0);
  if (size > maxInputBytes || cancelled()) return;
  const input = open(new Blob([init, ...parts]));
  let output;
  try {
    const video = await input.getPrimaryVideoTrack();
    const audio = await input.getPrimaryAudioTrack();
    if (!video || !['avc', 'av1', 'hevc'].includes(await video.getCodec()) ||
        !await video.canDecode() || (await first(video))?.type !== 'key' ||
        (audio && await audio.getCodec() !== 'aac')) return;
    const start = await video.getFirstTimestamp();
    const end = await video.computeDuration();
    if (start < 0 || end <= start || end - start > 12.1 || cancelled()) return;
    const target = new BufferTarget();
    output = new Output({ format: new Mp4OutputFormat({ fastStart: 'fragmented' }), target });
    // 普通历史的单段和合并段使用同一套参数，避免单段在高速运动时码率突增。
    const saving = slow() ? 1 : economy;
    const ceiling = ordinary ? 440000 - saving * 80000 : 640000 - saving * 140000;
    const bitrate = Math.round(Math.max(320000, Math.min(ceiling, size * 4 / (end - start))));
    // 量化模式下给首帧和小范围文字更新多留一些细节。设备回退至码率模式时不传量化参数。
    const quality = ordinary ? new Quality({ quantizer: 38 + Math.round(saving), bitrate }) : bitrate;
    const control = {
      slow, paused, pacing,
      quantizer: null,
      localFps: Math.round(12 - economy * 3),
      fastFps: Math.round(20 - economy * (ordinary ? 5 : 4))
    };
    // 直播优先占用硬件视频通道。多核设备在后台处理 AVC 时避免反复创建硬解会话。
    if (pacing() && navigator.hardwareConcurrency >= 8 && await video.getCodec() === 'avc') {
      const decoder = { hardwareAcceleration: 'prefer-software' };
      const config = { ...await video.getDecoderConfig(), ...decoder };
      if ((await VideoDecoder.isConfigSupported(config)).supported) control.decoder = decoder;
    }
    const limit = Math.min(size, 3000000, joined ? bitrate * (end - start) / 8 * 1.2 + 32000 : Infinity);
    let written = 0;
    const stop = () => cancelled() || written >= limit;
    const encoded = new VideoSampleSource({
      codec: 'avc', bitrate: quality, keyFrameInterval: 6, latencyMode: 'quality',
      hardwareAcceleration: control.decoder?.hardwareAcceleration,
      onEncoderConfig: config => {
        // 库按顺序尝试配置，最后采用的候选决定每帧能否传入量化参数。
        control.quantizer = config.bitrateMode === 'quantizer' ? 40 + Math.round(saving * 2) : null;
        if (ordinary && !control.quantizer) control.fastFps = Math.round((joined ? 17 : 15) - economy * 5);
      },
      onEncodedPacket: packet => { written += packet.data.byteLength; }
    });
    output.addVideoTrack(encoded);
    const copied = audio && new EncodedAudioPacketSource('aac');
    if (copied) output.addAudioTrack(copied);
    await output.start();
    await Promise.all([encodeVideo(video, encoded, end, stop, ordinary, control), audio && copyAudio(audio, copied, stop, paused)]);
    if (stop()) return;
    await output.finalize();
    if (target.buffer.byteLength >= size || written >= limit || cancelled()) return;
    const blob = new Blob([target.buffer], { type: 'video/mp4' });

    // 写回前重新打开，校验独立解码入口、音轨以及时间轴。异常时原分片仍在。
    const check = open(blob);
    try {
      const v = await check.getPrimaryVideoTrack();
      const a = await check.getPrimaryAudioTrack();
      if (!v || !!audio !== !!a || (await first(v))?.type !== 'key' ||
          Math.abs(await v.getFirstTimestamp() - start) > 0.002 ||
          Math.abs(await v.computeDuration() - end) > 0.002) return;
      if (a && (Math.abs(await a.getFirstTimestamp() - await audio.getFirstTimestamp()) > 0.002 ||
          Math.abs(await a.computeDuration() - await audio.computeDuration()) > 0.002)) return;
      const codecs = [await v.getCodecParameterString()];
      if (a) codecs.push(await a.getCodecParameterString());
      const type = 'video/mp4;codecs="' + codecs.join(',') + '"';
      return { blob, type, height: await v.getDisplayHeight(), duration: end - start };
    } finally {
      check.dispose();
    }
  } finally {
    if (output?.state === 'started') await output.cancel();
    input.dispose();
  }
}

if (typeof document === 'undefined') {
  listen(compact);
} else {
  // loadArchive 由 build.mjs 包裹，只有主页面检查合成后的 MIME 能否用于回放。
  const run = background(compact, loadArchive);
  globalThis.__biliRewindArchive = { startsWithKey, maxInputBytes,
    async compact(...args) {
      const result = await run(...args);
      if (result && MediaSource.isTypeSupported(result.type)) return result;
    }
  };
}

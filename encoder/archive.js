// 只操作已经收到的 fMP4，所有时间戳都是原分片的媒体时间（不含 SourceBuffer 偏移）。
import {
  Input, BlobSource, MP4, EncodedPacketSink, VideoSampleSink, VideoSample,
  Output, BufferTarget, Mp4OutputFormat, VideoSampleSource, EncodedAudioPacketSource
} from 'mediabunny';

const open = blob => new Input({ source: new BlobSource(blob), formats: [MP4] });
const first = track => new EncodedPacketSink(track).getFirstPacket({ verifyKeyPackets: true });
const maxInputBytes = 8000000;

async function startsWithKey(init, part) {
  const input = open(new Blob([init, part]));
  try {
    const video = await input.getPrimaryVideoTrack();
    return video && (await first(video))?.type === 'key';
  } finally {
    input.dispose();
  }
}

// 对照上一次保留的画面。小变化积累后也会刷新，字幕和局部运动不必等全屏变化。
function changed(a, b) {
  let count = 0;
  for (let i = 0; i < a.length; i += 4) {
    const diff = Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
    if (diff > 60 && ++count >= 9) return true;
  }
  return false;
}

async function encodeVideo(track, source, end, cancelled, slow, ordinary) {
  const width = await track.getDisplayWidth(), height = await track.getDisplayHeight();
  const scale = Math.min(1, (ordinary ? 960 : 1280) / width, (ordinary ? 540 : 720) / height);
  const canvas = new OffscreenCanvas(2 * Math.round(width * scale / 2), 2 * Math.round(height * scale / 2));
  const context = canvas.getContext('2d', { alpha: false });
  const probe = new OffscreenCanvas(48, 27).getContext('2d', { willReadFrequently: true });
  let kept, previous, lastProbe = -Infinity;
  let slice = performance.now();
  async function emit(until) {
    kept.setDuration(until - kept.timestamp);
    await source.add(kept);
    kept.close();
    kept = null;
  }
  try {
    for await (const sample of new VideoSampleSink(track).samples()) {
      try {
        if (cancelled()) throw new Error('已取消');
        const time = sample.timestamp;
        if (time - lastProbe < 1 / (slow() ? 12 : ordinary ? 18 : 24) - 0.001) continue;
        lastProbe = time;
        sample.draw(probe, 0, 0, 48, 27);
        const pixels = probe.getImageData(0, 0, 48, 27).data;
        if (kept && time - kept.timestamp < (ordinary ? 0.42 : 0.24) && !changed(previous, pixels)) continue;
        if (kept) await emit(time);
        sample.draw(context, 0, 0, canvas.width, canvas.height);
        kept = new VideoSample(canvas, { timestamp: time });
        previous = pixels;
      } finally {
        sample.close();
        // 被跳过的帧也有解码开销。释放帧后再让出主线程。
        if (performance.now() - slice >= 12 && !cancelled()) {
          if (slow() && !document.hidden) await new Promise(resolve => setTimeout(resolve, 12));
          else if (globalThis.scheduler?.yield) await scheduler.yield();
          else if (!document.hidden) await new Promise(resolve => setTimeout(resolve, 0));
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

async function copyAudio(track, source, cancelled) {
  const decoderConfig = await track.getDecoderConfig();
  for await (const packet of new EncodedPacketSink(track).packets()) {
    if (cancelled()) throw new Error('已取消');
    // 部分 B 站合轨流把可独立解码的 AAC 包标成 delta。只纠正标记，保留数据和时间戳。
    const audio = packet.type === 'delta' && await track.determinePacketType(packet) === 'key'
      ? packet.clone({ type: 'key' }) : packet;
    await source.add(audio, { decoderConfig });
  }
  source.close();
}

async function compact(init, parts, cancelled, { slow = () => false, tight = false, ordinary = false } = {}) {
  const size = parts.reduce((n, part) => n + part.size, 0);
  if (size > maxInputBytes || cancelled()) return;
  const input = open(new Blob([init, ...parts]));
  let output;
  try {
    const video = await input.getPrimaryVideoTrack();
    const audio = await input.getPrimaryAudioTrack();
    if (!video || await video.getCodec() !== 'avc' || (await first(video))?.type !== 'key' ||
        (audio && await audio.getCodec() !== 'aac')) return;
    const start = await video.getFirstTimestamp();
    const end = await video.computeDuration();
    if (start < 0 || end <= start || end - start > 12.1 || cancelled()) return;
    const target = new BufferTarget();
    output = new Output({ format: new Mp4OutputFormat({ fastStart: 'fragmented' }), target });
    // 目标码率不超过原输入平均码率的一半，低码率素材设置画质下限。
    const constrained = tight || slow();
    const ceiling = ordinary ? (constrained ? 400000 : 520000) : (constrained ? 560000 : 800000);
    const bitrate = Math.round(Math.max(320000, Math.min(ceiling, size * 4 / (end - start))));
    let written = 0;
    const stop = () => cancelled() || written >= Math.min(size, 3000000);
    const encoded = new VideoSampleSource({
      codec: 'avc', bitrate, bitrateMode: 'variable', keyFrameInterval: 3, latencyMode: 'quality',
      onEncodedPacket: packet => { written += packet.data.byteLength; }
    });
    output.addVideoTrack(encoded);
    const copied = audio && new EncodedAudioPacketSource('aac');
    if (copied) output.addAudioTrack(copied);
    await output.start();
    await Promise.all([encodeVideo(video, encoded, end, stop, slow, ordinary), audio && copyAudio(audio, copied, stop)]);
    if (stop()) return;
    await output.finalize();
    if (target.buffer.byteLength >= size || cancelled()) return;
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
      if (MediaSource.isTypeSupported(type)) return { blob, type };
    } finally {
      check.dispose();
    }
  } finally {
    if (output?.state === 'started') await output.cancel();
    input.dispose();
  }
}

// 下一个内容脚本接管后清除临时入口，避免向页面暴露缓存。
globalThis.__biliRewindArchive = { startsWithKey, compact, maxInputBytes };

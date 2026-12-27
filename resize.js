// Loaded only after the user chooses to enlarge a lower-resolution Reel.
import {BlobSource, BufferTarget, Conversion, Input, MP4, Mp4OutputFormat, Output}
  from './assets/mediabunny-1.66.8.js';

const maxBytes = 96 * 1024 * 1024;

function openMp4(blob) {
  return new Input({formats: [MP4], source: new BlobSource(blob)});
}

async function inspect(input) {
  const track = await input.getPrimaryVideoTrack();
  if (!track) throw new Error('Missing video track');
  const [width, height, duration, audio] = await Promise.all([
    track.getDisplayWidth(), track.getDisplayHeight(), input.computeDuration(), input.getPrimaryAudioTrack()
  ]);
  if (!(width > 0 && height > 0 && duration > 0 && duration <= 900)) throw new Error('Invalid video');
  return {width, height, duration, audio};
}

export async function enlargeReel(blob, signal, onProgress) {
  signal.throwIfAborted();
  const input = openMp4(blob);
  let conversion;
  const cancel = () => { if (conversion?.state === 'executing') conversion.cancel().catch(() => {}); };
  try {
    const source = await inspect(input);
    const from = Math.min(source.width, source.height);
    if (from >= 1080) throw new Error('Unexpected source dimensions');
    const scale = pixels => 2 * Math.round(pixels * 540 / from);
    const width = scale(source.width), height = scale(source.height);
    if (Math.max(width, height) > 4096) throw new Error('Unsupported aspect ratio');
    const target = new BufferTarget();
    target.on('write', ({end}) => {
      if (end > maxBytes) throw new Error('Output too large');
    });
    const output = new Output({format: new Mp4OutputFormat({fastStart: false}), target});
    const bitrate = Math.min(6_000_000, Math.floor(maxBytes * 7 / source.duration - 160_000));
    conversion = await Conversion.init({
      input, output, tracks: 'primary', showWarnings: false,
      video: {codec: 'avc', width, height, fit: 'contain', bitrate, allowTransformationMetadata: false}
    });
    if (!conversion.isValid || conversion.discardedTracks.length) throw new Error('Unsupported tracks');
    signal.throwIfAborted();
    signal.addEventListener('abort', cancel, {once: true});
    conversion.onProgress = onProgress;
    await conversion.execute();
    signal.throwIfAborted();
    if (!target.buffer || target.buffer.byteLength > maxBytes) throw new Error('Output too large');
    const result = new Blob([target.buffer], {type: 'video/mp4'});
    const check = openMp4(result);
    try {
      const saved = await inspect(check);
      if (saved.width !== width || saved.height !== height || (source.audio && !saved.audio) ||
          Math.abs(saved.duration - source.duration) > 0.5) throw new Error('Incomplete conversion');
    } finally {
      check.dispose();
    }
    return {blob: result, from, width, height};
  } finally {
    signal.removeEventListener('abort', cancel);
    input.dispose();
  }
}

/**
 * Builds the ffmpeg invocation for a planned job.
 *
 * The guiding rule is: never re-encode video. Every video container here is a stream copy, which
 * is both fast and the only way a 4K job fits inside wasm's 32-bit address space. Only the
 * audio-only containers transcode, and even ogg copies when the source is already Opus.
 */

const MIME_BY_CONTAINER = {
  mp4: 'video/mp4',
  mkv: 'video/x-matroska',
  mp3: 'audio/mpeg',
  ogg: 'audio/ogg'
};

const MP4_NATIVE_VIDEO = new Set(['avc1']);
const MP4_NATIVE_AUDIO = new Set(['mp4a']);

function inputName(stream, role) {
  const extension = stream.container === 'webm' ? 'webm' : stream.container === 'mp4' ? 'mp4' : 'bin';
  return `${role}.${extension}`;
}

function metadataArgs(meta, container) {
  const args = [];
  if (meta?.title) args.push('-metadata', `title=${meta.title}`);
  if (meta?.author) {
    args.push('-metadata', `artist=${meta.author}`);
    if (container === 'mp3' || container === 'ogg') args.push('-metadata', `album_artist=${meta.author}`);
  }
  if (meta?.videoId) args.push('-metadata', `comment=https://youtu.be/${meta.videoId}`);
  if (container === 'mp3') args.push('-id3v2_version', '3');
  return args;
}

/**
 * @returns {{args: string[], inputs: {name: string, role: 'video'|'audio'}[], output: string, mime: string}}
 */
export function buildFfmpegJob(plan, meta) {
  const { container, video, audio } = plan;
  const inputs = [];
  // The core prepends "./ffmpeg -nostdin -y" itself, so this list starts at the first real option.
  const args = ['-hide_banner'];

  if (container === 'mp3' || container === 'ogg') {
    const source = audio ?? video;
    const name = inputName(source, 'audio');
    inputs.push({ name, role: 'audio' });
    args.push('-i', name, '-vn', '-map', '0:a:0');

    if (container === 'mp3') {
      args.push('-c:a', 'libmp3lame', '-b:a', '192k');
    } else if (source.codec === 'opus') {
      args.push('-c:a', 'copy', '-f', 'ogg');
    } else {
      args.push('-c:a', 'libvorbis', '-q:a', '5');
    }

    args.push(...metadataArgs(meta, container));
    const output = `out.${container}`;
    args.push(output);
    return { args, inputs, output, mime: MIME_BY_CONTAINER[container] };
  }

  const videoName = inputName(video, 'video');
  inputs.push({ name: videoName, role: 'video' });
  args.push('-i', videoName);

  if (audio) {
    const audioName = inputName(audio, 'audio');
    inputs.push({ name: audioName, role: 'audio' });
    args.push('-i', audioName);
  }

  args.push('-map', '0:v:0');
  if (audio) args.push('-map', '1:a:0');
  args.push('-c', 'copy');

  if (container === 'mp4') {
    const exotic =
      !MP4_NATIVE_VIDEO.has(video.codec) || (audio && !MP4_NATIVE_AUDIO.has(audio.codec));
    if (exotic) args.push('-strict', '-2');
    args.push('-movflags', '+faststart');
  }

  args.push(...metadataArgs(meta, container));
  const output = `out.${container}`;
  args.push(output);
  return { args, inputs, output, mime: MIME_BY_CONTAINER[container] };
}

export function mimeForContainer(container) {
  return MIME_BY_CONTAINER[container] ?? 'application/octet-stream';
}

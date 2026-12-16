import { spawn } from 'child_process';
import os from 'os';

const run = (cmd, args, { timeoutMs = 10 * 60_000, lowPriority = false } = {}) =>
  new Promise((resolve, reject) => {
    // `nice` keeps transcoding from starving the API on a small VPS.
    const [bin, argv] = lowPriority && os.platform() !== 'win32' ? ['nice', ['-n', '15', cmd, ...args]] : [cmd, args];
    const child = spawn(bin, argv, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('timed out')); }, timeoutMs);
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${cmd} exited with ${code}: ${stderr.split('\n').filter(Boolean).slice(-2).join(' | ')}`));
    });
  });

export const makeFfmpeg = ({ ffmpegPath = 'ffmpeg', ffprobePath = 'ffprobe' } = {}) => {
  let available = null;

  const isAvailable = async () => {
    if (available !== null) return available;
    try {
      await run(ffmpegPath, ['-hide_banner', '-version'], { timeoutMs: 15_000 });
      await run(ffprobePath, ['-hide_banner', '-version'], { timeoutMs: 15_000 });
      available = true;
    } catch {
      available = false;
    }
    return available;
  };

  /** { durationSec, width, height, hasVideo } */
  const probe = async (file) => {
    const { stdout } = await run(ffprobePath, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], { timeoutMs: 30_000 });
    const info = JSON.parse(stdout);
    const video = (info.streams ?? []).find((s) => s.codec_type === 'video');
    return {
      durationSec: Number(info.format?.duration) || Number(video?.duration) || 0,
      width: video?.width ?? null,
      height: video?.height ?? null,
      hasVideo: !!video,
    };
  };

  /**
   * 720p-class H.264/AAC MP4 (short side ≤ 720 px), web-optimised (faststart),
   * capped at maxSeconds. CRF 28 keeps a 60 s clip around 5–10 MB.
   */
  const transcode = (input, output, { maxSeconds = 60 } = {}) =>
    run(
      ffmpegPath,
      [
        '-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-i', input,
        '-t', String(maxSeconds),
        '-vf', "scale='if(lt(iw,ih),min(720,iw),-2)':'if(lt(iw,ih),-2,min(720,ih))',fps=fps='min(30,source_fps)'",
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', '-profile:v', 'main', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '96k', '-ac', '2',
        '-movflags', '+faststart', '-threads', '2',
        output,
      ],
      { lowPriority: true }
    );

  const poster = (input, output) =>
    run(ffmpegPath, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-ss', '0.5', '-i', input, '-frames:v', '1', '-vf', "scale='min(720,iw)':-2", output], { timeoutMs: 60_000, lowPriority: true });

  return { isAvailable, probe, transcode, poster };
};

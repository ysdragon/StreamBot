import { setTimeout as sleep } from 'node:timers/promises';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FilePlayback } from './playback.js';

interface Encoding {
    videoCodec: string; width: number; height: number; frameRate: number;
    bitrateVideo: number; bitrateVideoMax: number; h26xPreset: string; hardwareAcceleratedDecoding: boolean;
}

// Use a fixed input name in the subtitle filter. Movie filenames may contain FFmpeg filter syntax.
export async function streamFile(file: string, player: FilePlayback, opts: Encoding, signal: AbortSignal,
    consume: (output: import('node:stream').Readable) => Promise<void>) {
    signal.throwIfAborted();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'streambot-media-'));
    try {
        fs.symlinkSync(path.resolve(file), path.join(dir, 'media'));
        const args = ['-nostdin', '-hide_banner', '-loglevel', 'error'];
        if (opts.hardwareAcceleratedDecoding) args.push('-hwaccel', 'auto');
        args.push('-ss', String(player.offset), '-i', 'media');
        const { video, audio, subtitles } = player.info;
        const sub = subtitles[player.subtitle];
        const scale = `scale=${opts.width}:${opts.height}`;
        if (sub && /^(dvd_subtitle|dvb_subtitle|hdmv_pgs_subtitle|xsub)$/.test(sub.codec_name)) {
            args.push('-filter_complex', `[0:${video.index}][0:${sub.index}]overlay,${scale}[v]`, '-map', '[v]');
        } else {
            let filter = scale;
            if (sub) filter = `setpts=PTS+${player.offset}/TB,subtitles=media:si=${player.subtitle},setpts=PTS-${player.offset}/TB,${scale}`;
            args.push('-map', `0:${video.index}`, '-vf', filter);
        }
        if (audio[player.audio]) args.push('-map', `0:${audio[player.audio].index}`, '-c:a', 'libopus', '-ac', '2', '-ar', '48000', '-b:a', '128k');
        if (opts.videoCodec === 'VP8' || opts.videoCodec === 'VP9') {
            args.push('-c:v', opts.videoCodec === 'VP8' ? 'libvpx' : 'libvpx-vp9', '-deadline', 'realtime');
        } else if (opts.videoCodec === 'AV1') args.push('-c:v', 'libsvtav1');
        else {
            const hevc = opts.videoCodec === 'H265';
            // Send parameter sets inside each keyframe so viewers can join mid-film.
            args.push('-c:v', hevc ? 'libx265' : 'libx264', '-preset', opts.h26xPreset,
                hevc ? '-x265-params' : '-x264-params', 'repeat-headers=1:aud=0');
        }
        args.push('-pix_fmt', 'yuv420p', '-r', String(opts.frameRate), '-bf', '0', '-force_key_frames', 'expr:gte(t,n_forced*1)',
            '-b:v', opts.bitrateVideo + 'k', '-maxrate', opts.bitrateVideoMax + 'k', '-bufsize', opts.bitrateVideoMax * 2 + 'k', '-f', 'nut', 'pipe:1');
        const proc = spawn('ffmpeg', args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
        let errors = '';
        proc.stderr.on('data', data => { errors = (errors + data).slice(-2000); });
        const closed = new Promise<void>((resolve, reject) => {
            proc.on('error', reject);
            proc.on('close', code => code === 0 || signal.aborted ? resolve() : reject(new Error(errors || 'FFmpeg stopped unexpectedly.')));
        });
        const stop = () => { proc.kill('SIGKILL'); };
        signal.addEventListener('abort', stop, { once: true });
        try { await Promise.all([closed, consume(proc.stdout)]); }
        finally {
            signal.removeEventListener('abort', stop);
            stop();
            await closed.catch(() => {});
        }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

// Preserve the encoded packets consumed during format detection. The live player's
// low-latency demuxer discards those packets, which would skip ahead after each seek.
export async function transmitFile(output: import('node:stream').Readable,
    streamer: import('@dank074/discord-video-stream').Streamer, opts: Encoding,
    signal: AbortSignal, progress: (seconds: number) => void) {
    const { Demuxer } = await import('node-av');
    signal.throwIfAborted();
    const input = await Demuxer.open(output, { format: 'nut', signal });
    try {
        const video = input.video();
        const audio = input.audio();
        if (!video) throw new Error('No video frames found.');
        signal.throwIfAborted();
        let cancel: () => void;
        const interrupted = new Promise<never>((_, reject) => { cancel = () => reject(signal.reason); });
        signal.addEventListener('abort', cancel, { once: true });
        const pending = streamer.createStream();
        const connection = streamer.voiceConnection?.streamConnection;
        try {
            const conn = await Promise.race([pending, interrupted]);
            conn.setPacketizer(opts.videoCodec);
            conn.mediaConnection.setSpeaking(!!audio);
            conn.mediaConnection.setVideoAttributes(true, { width: opts.width, height: opts.height, fps: Math.round(opts.frameRate) });
            let firstPts: number | undefined;
            const start = performance.now();
            for await (const packet of input.packets()) {
                if (!packet) break;
                try {
                    signal.throwIfAborted();
                    const isVideo = packet.streamIndex === video.index;
                    const stream = isVideo ? video : audio;
                    if (!stream || !packet.data) continue;
                    const ms = 1000 * stream.timeBase.num / stream.timeBase.den;
                    const pts = Number(packet.pts) * ms;
                    firstPts ??= pts;
                    const elapsed = Math.max(0, pts - firstPts);
                    const delay = start + elapsed - performance.now();
                    if (delay >= 1) await sleep(delay, undefined, { signal });
                    signal.throwIfAborted();
                    const duration = Number(packet.duration) * ms || (isVideo ? 1000 / opts.frameRate : 20);
                    if (isVideo) {
                        conn.sendVideoFrame(Buffer.from(packet.data), duration);
                        progress(elapsed / 1000);
                    } else conn.sendAudioFrame(Buffer.from(packet.data), duration);
                } finally { packet.free(); }
            }
        } finally {
            signal.removeEventListener('abort', cancel);
            // Stop before a replacement broadcast is opened.
            if (streamer.voiceConnection?.streamConnection === connection) {
                connection?.setSpeaking(false);
                connection?.setVideoAttributes(false);
                streamer.stopStream();
            }
        }
    } finally { await input.close(); }
}

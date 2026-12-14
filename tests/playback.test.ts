import { test, expect } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Bookmark, FilePlayback, inspectFile } from '../src/services/playback';
import { streamFile } from '../src/services/file-stream';

const info = { duration: 180, video: { index: 0, codec_type: 'video', codec_name: 'h264' }, audio: [], subtitles: [] };

test('seeking, pause, replay choice and isolated bookmarks survive player recreation', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'bookmarks-'));
    try {
        const mark = new Bookmark('salon-a', 'film', dir);
        const player = new FilePlayback(info, mark);
        const stop = new AbortController();
        let segments = 0;
        const run = player.run(stop.signal, async (signal, ready) => {
            segments++;
            ready(0);
            await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
        });
        player.control('pause', []);
        player.control('seek', ['2:00']);
        player.control('rewind', ['30s']);
        player.control('forward', ['1m']);
        expect(player.control('seek', ['3:01'])).toContain('Invalid position');
        expect(player.control('audio', ['7'])).toContain('unavailable');
        await Promise.resolve();
        expect(player.position()).toBe(150);
        expect(player.paused).toBe(true);
        expect(segments).toBe(1);
        stop.abort();
        await run;
        expect(new Bookmark('salon-b', 'film', dir).read()).toBe(0);
        expect(new Bookmark('salon-a', 'autre', dir).read()).toBe(0);
        const restored = new FilePlayback(info, new Bookmark('salon-a', 'film', dir));
        expect(restored.offset).toBe(150);
        expect(restored.paused).toBe(true);
        const natural = restored.run(new AbortController().signal, async () => { segments++; });
        restored.control('resume', []);
        await natural;
        expect(mark.read()).toBe(0);
        expect(segments).toBe(2);
        mark.write(30);
        const restart = new FilePlayback(info, mark);
        restart.control('restart', []);
        expect(restart.offset).toBe(0);
        expect(restart.paused).toBe(false);
        expect(mark.read()).toBe(0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('FFmpeg switches audio and renders the selected subtitle at the seek timestamp', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'playback-media-'));
    const ffmpeg = (args: string[]) => execFileSync('ffmpeg', ['-v', 'error', ...args]);
    try {
        const file = path.join(dir, "Série [l'été], 1.mkv");
        const sub = path.join(dir, 'track.srt');
        writeFileSync(sub, '1\n00:00:02,000 --> 00:00:03,800\nBonjour !\n');
        ffmpeg(['-f', 'lavfi', '-i', 'color=s=160x120:r=12:d=4', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4',
            '-f', 'lavfi', '-i', 'sine=frequency=880:duration=4', '-i', sub,
            '-map', '0:v', '-map', '1:a', '-map', '2:a', '-map', '3:s', '-metadata:s:a:1', 'language=fra',
            '-c:v', 'mpeg4', '-c:a', 'aac', '-c:s', 'srt', file]);
        const player = new FilePlayback(await inspectFile(file), new Bookmark('salon', file, dir));
        expect(player.control('tracks', [])).toContain('fra');
        const audioTracks = player.control('audio', []);
        expect(audioTracks).toMatch(/^Audio\n1\. .*✓\n2\. fra · aac$/);
        player.control('seek', ['2s']);
        const render = async (name: string) => {
            const dest = path.join(dir, name);
            await streamFile(file, player, { videoCodec: 'H264', width: 160, height: 120, frameRate: 12,
                bitrateVideo: 256, bitrateVideoMax: 512, h26xPreset: 'ultrafast', hardwareAcceleratedDecoding: false },
                new AbortController().signal, async stream => {
                    const data = [];
                    for await (const chunk of stream) data.push(chunk);
                    writeFileSync(dest, Buffer.concat(data));
                });
            return dest;
        };
        const original = await render('original.nut');
        player.control('audio', ['2']);
        expect(player.control('audio', [])).toMatch(/2\. fra · aac ✓$/);
        player.control('subtitles', ['1']);
        const changed = await render('changed.nut');
        const pixels = (source: string) => ffmpeg(['-ss', '0.5', '-i', source, '-frames:v', '1', '-pix_fmt', 'gray', '-f', 'rawvideo', '-']);
        expect(Math.max(...pixels(original))).toBeLessThan(10);
        expect(Math.max(...pixels(changed))).toBeGreaterThan(100);
        const crossings = (source: string) => {
            const pcm = ffmpeg(['-i', source, '-t', '1', '-vn', '-ac', '1', '-ar', '8000', '-f', 's16le', '-']);
            let count = 0;
            for (let i = 2; i < pcm.length; i += 2)
                if (pcm.readInt16LE(i - 2) < 0 && pcm.readInt16LE(i) >= 0) count++;
            return count;
        };
        expect(crossings(original)).toBeCloseTo(440, -1);
        expect(crossings(changed)).toBeCloseTo(880, -1);
        player.control('subtitles', ['off']);
        expect(Math.max(...pixels(await render('off.nut')))).toBeLessThan(10);
    } finally { rmSync(dir, { recursive: true, force: true }); }
}, 30000);

test('playing position is checkpointed from transmitted media timestamps every ten seconds', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'checkpoint-'));
    const stop = new AbortController();
    const bookmark = new Bookmark('voice', 'movie', dir);
    const player = new FilePlayback(info, bookmark);
    const running = player.run(stop.signal, async (signal, progress) => {
        progress(42.4);
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    });
    try {
        expect(bookmark.read()).toBe(0);
        const deadline = Date.now() + 13000;
        while (!bookmark.read() && Date.now() < deadline) await Bun.sleep(100);
        expect(bookmark.read()).toBe(42);
    } finally {
        stop.abort();
        await running;
        rmSync(dir, { recursive: true, force: true });
    }
}, 15000);

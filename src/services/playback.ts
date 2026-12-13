import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

interface Track {
    codec_type: string;
    codec_name: string;
    index: number;
    tags?: { language?: string; title?: string };
    disposition?: { attached_pic?: number; default?: number };
}

export async function inspectFile(file: string) {
    const { stdout } = await promisify(execFile)('ffprobe', [
        '-v', 'error', '-show_entries',
        'format=duration:stream=index,codec_type,codec_name:stream_tags=language,title:stream_disposition=attached_pic,default',
        '-of', 'json', path.resolve(file)
    ], { timeout: 20000 });
    const data = JSON.parse(stdout);
    const streams: Track[] = data.streams;
    const duration = Number(data.format?.duration);
    const video = streams.find(s => s.codec_type === 'video' && !s.disposition?.attached_pic);
    if (!video || !Number.isFinite(duration) || duration <= 0) throw new Error('Video duration or video track unavailable.');
    return { duration, video, audio: streams.filter(s => s.codec_type === 'audio'), subtitles: streams.filter(s => s.codec_type === 'subtitle') };
}

export type FileInfo = Awaited<ReturnType<typeof inspectFile>>;

export function timestamp(seconds: number) {
    const n = Math.floor(seconds);
    return [Math.floor(n / 3600), Math.floor(n / 60) % 60, n % 60]
        .slice(n >= 3600 ? 0 : 1).map((v, i) => i ? String(v).padStart(2, '0') : String(v)).join(':');
}

function parseTime(input: string) {
    const unit = /^(\d+)([smh]?)$/i.exec(input);
    if (unit) return Number(unit[1]) * ({ s: 1, m: 60, h: 3600 }[unit[2].toLowerCase()] ?? 1);
    if (/^\d+:[0-5]\d(:[0-5]\d)?$/.test(input)) return input.split(':').reduce((n, v) => n * 60 + Number(v), 0);
    return NaN;
}

export class Bookmark {
    private file: string;
    constructor(room: string, source: string, dir = process.env.PLAYBACK_DATA_DIR || './playback-data') {
        const key = createHash('sha256').update(JSON.stringify([room, source])).digest('hex');
        this.file = path.join(dir, key + '.json');
    }
    read() {
        try { return Number(fs.readFileSync(this.file, 'utf8')); }
        catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; return 0; }
    }
    write(seconds: number) {
        if (!seconds) { fs.rmSync(this.file, { force: true }); return; }
        fs.mkdirSync(path.dirname(this.file), { recursive: true });
        const temp = this.file + '.tmp';
        fs.writeFileSync(temp, JSON.stringify(seconds));
        fs.renameSync(temp, this.file);
    }
}

export class FilePlayback {
    offset: number;
    paused: boolean;
    audio: number;
    subtitle = -1;
    private elapsed = 0;
    private transmitting = false;
    private segment?: AbortController;
    private wake?: () => void;

    constructor(readonly info: FileInfo, private bookmark: Bookmark) {
        const saved = bookmark.read();
        this.offset = saved > 0 && saved < info.duration ? saved : 0;
        this.paused = this.offset > 0;
        this.audio = Math.max(0, info.audio.findIndex(s => s.disposition?.default));
    }

    position() {
        return Math.min(this.info.duration - 0.001, this.offset + this.elapsed);
    }

    save() { this.bookmark.write(Math.max(0, Math.floor(this.position()))); }

    control(action: string, args: string[]) {
        if (action === 'tracks' || (action === 'audio' && !args.length)) {
            const list = (tracks: Track[], selected: number) => tracks.map((t, i) =>
                `${i + 1}. ${[t.tags?.language, t.tags?.title, t.codec_name].filter(Boolean).join(' · ')}${i === selected ? ' ✓' : ''}`
            ).join('\n') || 'None';
            const audio = `Audio\n${list(this.info.audio, this.audio)}`;
            if (action === 'audio') return audio;
            return `${audio}\nSubtitles\n${list(this.info.subtitles, this.subtitle)}`;
        }
        let position = this.position();
        const arg = args.join(' ');
        switch (action) {
            case 'pause':
                if (this.paused) return 'Playback is already paused.';
                this.paused = true;
                break;
            case 'resume':
                if (!this.paused) return 'Playback is already running.';
                this.paused = false;
                break;
            case 'restart':
                position = 0;
                this.paused = false;
                break;
            case 'seek': case 'forward': case 'rewind': {
                const amount = parseTime(arg);
                position = action === 'seek' ? amount : position + (action === 'forward' ? amount : -amount);
                if (!Number.isFinite(position) || position < 0 || position >= this.info.duration)
                    return `Invalid position. Video duration is ${timestamp(this.info.duration)}.`;
                break;
            }
            case 'audio': case 'subtitles': {
                const audio = action === 'audio';
                const off = !audio && arg.toLowerCase() === 'off';
                const tracks = audio ? this.info.audio : this.info.subtitles;
                const index = Number(arg) - 1;
                if (!off && (!/^\d+$/.test(arg) || !tracks[index])) return 'That track is unavailable.';
                if ((audio && this.audio === index) || (!audio && this.subtitle === (off ? -1 : index)))
                    return 'That setting is already active.';
                if (audio) this.audio = index;
                else this.subtitle = off ? -1 : index;
                break;
            }
            default: return 'Unknown playback command.';
        }
        this.offset = position;
        this.elapsed = 0;
        this.transmitting = false;
        this.segment?.abort();
        this.wake?.();
        this.save();
        return `${this.paused ? 'Paused' : 'Playing'} at ${timestamp(position)}.`;
    }

    async run(signal: AbortSignal, play: (segment: AbortSignal, progress: (seconds: number) => void) => Promise<void>,
        onTrackFailure?: () => Promise<void>) {
        let workingAudio = Math.max(0, this.info.audio.findIndex(s => s.disposition?.default));
        let workingSubtitle = -1;
        const stop = () => { this.segment?.abort(); this.wake?.(); };
        signal.addEventListener('abort', stop);
        const timer = setInterval(() => {
            if (this.transmitting) {
                try { this.save(); } catch (err) { console.error('Unable to save playback progress', err); }
            }
        }, 10000);
        let finished = false;
        try {
            while (!signal.aborted) {
                if (this.paused) {
                    await new Promise<void>(resolve => { this.wake = resolve; });
                    this.wake = undefined;
                    continue;
                }
                const segment = new AbortController();
                this.segment = segment;
                try {
                    await play(segment.signal, seconds => {
                        if (segment.signal.aborted) return;
                        this.transmitting = true;
                        this.elapsed = seconds;
                        workingAudio = this.audio;
                        workingSubtitle = this.subtitle;
                    });
                } catch (err) {
                    if (segment.signal.aborted) continue;
                    segment.abort();
                    if (this.audio === workingAudio && this.subtitle === workingSubtitle) throw err;
                    this.audio = workingAudio;
                    this.subtitle = workingSubtitle;
                    await onTrackFailure?.();
                    continue;
                }
                if (!segment.signal.aborted) { finished = true; break; }
            }
        } finally {
            clearInterval(timer);
            signal.removeEventListener('abort', stop);
            if (finished) this.bookmark.write(0);
            else this.save();
        }
    }
}

import { expect, mock, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

let broadcasts = 0;
let videoFrames = 0;
let stoppedBroadcasts = 0;
mock.module('@dank074/discord-video-stream', () => ({
    Utils: { normalizeVideoCodec: (codec: string) => codec },
    Streamer: class {
        voiceConnection: any = {};
        constructor(public client: unknown) {}
        async joinVoice() {}
        async createStream() {
            broadcasts++;
            const conn = { setPacketizer() {}, mediaConnection: { setSpeaking() {}, setVideoAttributes() {} },
                sendVideoFrame() { videoFrames++; }, sendAudioFrame() {} };
            this.voiceConnection.streamConnection = conn.mediaConnection;
            return conn;
        }
        stopStream() { if (this.voiceConnection.streamConnection) stoppedBroadcasts++; this.voiceConnection.streamConnection = undefined; }
        leaveVoice() {}
    },
    prepareStream() { throw new Error('Unexpected external stream'); },
    playStream() { throw new Error('Unexpected external stream'); }
}));

async function until(predicate: () => boolean) {
    const deadline = Date.now() + 10000;
    while (!predicate()) {
        if (Date.now() > deadline) throw new Error('Playback transition timed out');
        await Bun.sleep(20);
    }
}

test('Discord commands preserve the queue across stop, restart, seek and track changes', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'playback-queue-'));
    const originalDir = process.env.PLAYBACK_DATA_DIR;
    process.env.PLAYBACK_DATA_DIR = dir;
    try {
        const config = (await import('../src/config')).default;
        Object.assign(config, { guildId: 'guild', cmdChannelId: 'commands', videoChannelId: 'voice', prefix: '!!', width: 64, height: 64 });
        const { StreamingService } = await import('../src/services/streaming');
        const { CommandManager } = await import('../src/commands/manager');
        const { handleMessageCreate } = await import('../src/events/messageCreate');
        const file = path.join(dir, 'film.mkv');
        execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=64x64:r=12:d=5', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=5',
            '-f', 'lavfi', '-i', 'sine=frequency=880:duration=5', '-map', '0:v', '-map', '1:a', '-map', '2:a', '-c:v', 'mpeg4', file]);
        const messages: string[] = [];
        const client = { user: { id: 'bot', setActivity() {} } };
        const message: any = { client, author: { id: 'viewer', username: 'viewer' }, guild: { id: 'guild' },
            channel: { id: 'commands', send: async text => messages.push(text) }, react: async () => {},
            reply: async text => messages.push(text.content ?? text) };
        const makeBot = () => {
            const status: any = { playing: false, joined: false, channelInfo: {} };
            return { status, service: new StreamingService(client as any, status) };
        };
        const manager = new CommandManager();
        await until(() => !!manager.getCommand('resume'));
        let bot = makeBot();
        const command = (content: string) => handleMessageCreate({ ...message, content }, [], bot.status, bot.service, manager);
        const enqueue = (title: string) => bot.service.getQueueService().add(file, title, 'viewer', 'local');
        await enqueue('film');
        const first = bot.service.playFromQueue(message);
        await until(() => videoFrames > 0);
        await command('!!pause');
        const pausedFrame = videoFrames;
        await command('!!audio 2');
        await Bun.sleep(150);
        expect(videoFrames).toBe(pausedFrame);
        await command('!!resume');
        await until(() => videoFrames > pausedFrame);
        await command('!!audio 1');
        const switchedFrame = videoFrames;
        await until(() => videoFrames > switchedFrame);
        expect(broadcasts).toBe(1);
        expect(stoppedBroadcasts).toBe(0);
        await command('!!pause');
        await command('!!seek 0:02');
        await command('!!stop');
        await first;
        bot = makeBot();
        await enqueue('film');
        await enqueue('encore');
        const second = bot.service.playFromQueue(message);
        await until(() => messages.some(m => m.includes('Resume at 0:02')));
        expect(broadcasts).toBe(1);
        await command('!!resume');
        await until(() => broadcasts === 2);
        await command('!!rewind 1s');
        expect(broadcasts).toBe(2);
        expect(bot.service.getQueueService().getLength()).toBe(2);
        await command('!!subtitles 99');
        expect(messages.at(-1)).toContain('unavailable');
        await second;
        await until(() => broadcasts === 3);
        expect(bot.service.getQueueService().getLength()).toBe(1);
        expect(messages.filter(m => m.includes('Finished playing')).length).toBe(1);
        await until(() => !bot.status.playing);
        expect(bot.service.getQueueService().getLength()).toBe(0);
        expect(videoFrames).toBeGreaterThan(180);
    } finally {
        if (originalDir === undefined) delete process.env.PLAYBACK_DATA_DIR;
        else process.env.PLAYBACK_DATA_DIR = originalDir;
        rmSync(dir, { recursive: true, force: true });
    }
}, 30000);

import { expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:net';

test('admin can replace cookies used by new yt-dlp processes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-cookies-'));
    const src = path.resolve('src');
    fs.symlinkSync(src, path.join(dir, 'src'));
    const probe = createServer();
    await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
    const port = (probe.address() as { port: number }).port;
    await new Promise<void>(resolve => probe.close(() => resolve()));
    const proc = Bun.spawn([process.execPath, path.join(src, 'server/index.ts')], {
        cwd: dir, env: { ...process.env, NODE_ENV: 'test', SERVER_PORT: String(port),
            SERVER_USERNAME: 'test', SERVER_PASSWORD: 'fixture', VIDEOS_DIR: './videos', PREVIEW_CACHE_DIR: './tmp/previews' },
        stdout: 'ignore', stderr: 'ignore'
    });
    const url = 'http://127.0.0.1:' + port;
    const jar = '# Netscape HTTP Cookie File\n#HttpOnly_.example.org\tTRUE\t/\tTRUE\t0\tid\tfixture\n';
    const managed = path.join(dir, 'cookie-data/cookies.txt');
    try {
        let ready = false;
        for (let i = 0; i < 100 && !ready; i++) {
            ready = await fetch(url + '/login').then(r => r.ok, () => false);
            if (!ready) await Bun.sleep(50);
        }
        expect(ready).toBe(true);
        const upload = (body: string, cookie = '', header = 'cookies') => fetch(url + '/api/cookies', {
            method: 'POST', redirect: 'manual', body,
            headers: { Cookie: cookie, 'Content-Type': 'application/octet-stream', 'X-StreamBot-Upload': header }
        });
        expect((await upload(jar)).status).toBe(302);
        const login = await fetch(url + '/login', { method: 'POST', redirect: 'manual',
            body: new URLSearchParams({ username: 'test', password: 'fixture' }) });
        const cookie = login.headers.get('set-cookie')!.split(';')[0];
        const page = await fetch(url, { headers: { Cookie: cookie } }).then(r => r.text());
        expect(page).toContain('id="cookiesForm"');
        expect((await upload(jar, cookie, '')).status).toBe(403);
        expect((await upload(jar, cookie)).ok).toBe(true);
        expect((await upload('wrong format', cookie)).status).toBe(400);
        expect((await upload('a'.repeat(1024 * 1024 + 1), cookie)).status).toBe(413);
        expect(fs.readFileSync(managed, 'utf8')).toBe(jar);
        expect(fs.statSync(managed).mode & 0o777).toBe(0o600);
        const updated = jar.replace('fixture', 'new-value');
        expect((await upload(updated, cookie)).ok).toBe(true);

        // Stand in for yt-dlp, confirming the real command receives a private
        // snapshot and cannot write changes back to the panel's saved file.
        fs.mkdirSync(path.join(dir, 'scripts'));
        fs.writeFileSync(path.join(dir, 'scripts/yt-dlp'), '#!/bin/sh\nwhile [ "$1" != "--cookies" ]; do [ "$#" -gt 0 ] || exit 1; shift; done\ncat "$2"\nprintf changed > "$2"\n', { mode: 0o700 });
        const run = Bun.spawn([process.execPath, '-e', 'import ytdl from "./src/utils/yt-dlp.ts"; console.log(await ytdl("https://example.org"));'], { cwd: dir });
        expect((await new Response(run.stdout).text()).trimEnd()).toBe(updated.trimEnd());
        expect(await run.exited).toBe(0);
        expect(fs.readFileSync(managed, 'utf8')).toBe(updated);
    } finally {
        proc.kill();
        await proc.exited;
        fs.rmSync(dir, { recursive: true, force: true });
    }
}, 15000);

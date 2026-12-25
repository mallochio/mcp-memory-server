import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { Miniflare, Response } from 'miniflare';
import { expect, it } from 'vitest';
import { unstable_splitSqlQuery } from 'wrangler';
import { z } from 'zod';
import { DAILY_IMPORTS } from '../src/extract';
import { runSweep } from '../src/sweep';
import { EMBEDDING_MODEL } from '../src/vectors';
import { scriptedJev } from './jev';

const origin = 'https://memory.example';
const resource = `${origin}/mcp`;
const redirect = 'https://client.example/callback';
const text = (value: string) => ({ type: 'text' as const, value });

it('carries the signed-in viewer through the Durable Object into D1 without an MCP session', async ({ onTestFinished }) => {
    const bundle = await build({
        entryPoints: ['src/index.ts'], bundle: true, write: false, format: 'esm',
        conditions: ['workerd', 'worker'], external: ['cloudflare:*', 'node:*']
    });
    const mf = new Miniflare({ workers: [{
        config: {
            name: 'memory', compatibilityDate: '2026-11-01', compatibilityFlags: ['nodejs_compat'],
            manifest: { mainModule: 'index.js', modules: { 'index.js': { type: 'esm', contents: bundle.outputFiles[0].text } } },
            exports: { Memory: { type: 'durable-object', storage: 'sqlite' } },
            env: {
                MEMORY: { type: 'durable-object', worker: 'memory', exportName: 'Memory' },
                DB: { type: 'd1', id: 'notes' }, OAUTH_KV: { type: 'kv', id: 'oauth' },
                ALLOWED_GITHUB_IDS: text('42'), GITHUB_CLIENT_ID: text('test'), GITHUB_CLIENT_SECRET: text('fixture')
            }
        },
        dev: { outboundService: { type: 'fetcher', handler(request) {
            if (request.url === 'https://github.com/login/oauth/access_token') return Response.json({ access_token: 'fixture' });
            if (request.url === 'https://api.github.com/user') return Response.json({ id: 42, login: 'alice' });
            const url = new URL(request.url);
            if (url.hostname === 'cloudflare-dns.com') {
                return Response.json({ Status: 0, Answer: url.searchParams.get('type') === 'A' ? [{ type: 1, data: '93.184.216.34' }] : [] });
            }
            if (url.hostname === 'pages.example.com') return new Response('Plain public text. '.repeat(50), { headers: { 'content-type': 'text/plain' } });
            throw new Error('Unexpected outbound request');
        } } }
    }] });
    onTestFinished(() => mf.dispose());
    const db = await mf.getD1Database('DB');
    for (const file of readdirSync('migrations').sort()) {
        const sql = readFileSync(`migrations/${file}`, 'utf8');
        await db.batch(unstable_splitSqlQuery(sql).map(statement => db.prepare(statement)));
    }

    const send = (path: string, init = {}) => mf.dispatchFetch(origin + path, { redirect: 'manual', ...init });
    expect((await send('/mcp')).status).toBe(401);
    const registration = await send('/register', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_name: 'fixture', redirect_uris: [redirect], token_endpoint_auth_method: 'none' })
    });
    const { client_id } = z.object({ client_id: z.string() }).parse(await registration.json());
    const code_verifier = 'a'.repeat(64);
    const consent = await send(`/authorize?${new URLSearchParams({
        response_type: 'code', redirect_uri: redirect, client_id, resource, state: 'test',
        code_challenge: createHash('sha256').update(code_verifier).digest('base64url'), code_challenge_method: 'S256'
    })}`);
    const handle = (await consent.text()).match(/name="handle" value="([^"]+)"/)![1];
    const approved = await send('/authorize', {
        method: 'POST', headers: { origin, cookie: consent.headers.get('set-cookie')!.split(';')[0] },
        body: new URLSearchParams({ handle, decision: 'approve' })
    });
    const state = new URL(approved.headers.get('location')!).searchParams.get('state')!;
    const callback = await send(`/callback?${new URLSearchParams({ code: 'test', state })}`, {
        headers: { cookie: approved.headers.getSetCookie().map(c => c.split(';')[0]).join('; ') }
    });
    const code = new URL(callback.headers.get('location')!).searchParams.get('code')!;
    const token = await send('/token', {
        method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id, redirect_uri: redirect, code_verifier, resource })
    });
    const { access_token } = z.object({ access_token: z.string() }).parse(await token.json());
    const post = (body: string, headers = {}) => send('/mcp', {
        method: 'POST', body, headers: { authorization: `Bearer ${access_token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'cf-ray': 'test', ...headers }
    });
    expect((await post('{}', { origin: 'https://other.example' })).status).toBe(403);
    expect((await post('x'.repeat(1_000_001))).status).toBe(413);
    const rpc = async (method: string, params: object) => {
        const response = await post(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }));
        expect(response.status).toBe(200);
        const body = await response.text();
        return JSON.parse(body.match(/^data: (.+)$/m)?.[1] ?? body).result;
    };
    const { serverInfo } = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } });
    expect(serverInfo.icons).toEqual([
        { src: `${origin}/icon-512.png`, mimeType: 'image/png', sizes: ['512x512'] },
        { src: `${origin}/icon-64.png`, mimeType: 'image/png', sizes: ['64x64'] }
    ]);
    expect((await rpc('tools/list', {})).tools).toHaveLength(10);
    // 2026-07-28 clients may reuse discover and tools/list for an hour instead of asking before every call.
    const _meta = {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientInfo': { name: 'fixture', version: '1' },
        'io.modelcontextprotocol/clientCapabilities': {}
    };
    for (const method of ['server/discover', 'tools/list']) {
        const modern = await post(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { _meta } }), { 'mcp-protocol-version': '2026-07-28', 'mcp-method': method });
        expect(await modern.json()).toMatchObject({ result: { ttlMs: 3_600_000, cacheScope: 'private' } });
    }
    // Without Cloudflare's edge in front nothing refuses private addresses at connect time, so there is no remember_url.
    const unguarded = await post(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }), { 'cf-ray': '' });
    expect(await unguarded.text()).not.toContain('remember_url');
    // The Worker's own wiring refuses a private address before any request or model call.
    expect(await rpc('tools/call', { name: 'remember_url', arguments: { url: 'https://127.0.0.1/' } })).toMatchObject({
        isError: true, content: [{ text: 'That host is not a public web address.' }]
    });
    // With no AI binding every import fails at the model, and each still counts against the day's cap.
    const importPage = async () => (await rpc('tools/call', { name: 'remember_url', arguments: { url: 'https://pages.example.com/a' } })).content[0].text;
    for (let i = 0; i < DAILY_IMPORTS; i++) expect(await importPage()).toMatch(/model is unavailable/);
    expect(await importPage()).toMatch(/imports a day is used up/);
    const call = async (name: string, args: object) => (await rpc('tools/call', { name, arguments: args })).structuredContent;
    const { id } = await call('remember', { topic: 'test', text: 'apples', kind: 'state' });
    expect((await call('get', { id })).note).toMatchObject({ created_by: 'alice', created_with: 'fixture', text: 'apples' });
    expect((await call('recall', { query: 'apples' })).notes[0].id).toBe(id);
    expect((await call('cleanup_report', {})).scanned).toBe(1);
    await call('forget', { id });
    expect((await call('list', {})).notes).toEqual([]);
    expect((await call('restore', { id })).id).toBe(id);

    // The cron trigger runs the dry-run sweep in the Durable Object and leaves a report. With no
    // OpenCode Go key in this Worker the sweep cannot ask Jev, which it records as a failure.
    const cron = await (await mf.getWorker()).scheduled({ cron: '0 4 * * 1' });
    expect(cron.outcome).toBe('ok');
    const reports = await db.prepare('SELECT summary, report FROM sweep_reports').all<{ summary: string; report: string }>();
    expect(reports.results).toHaveLength(1);
    expect(reports.results[0]!.report).toMatch(/DRY RUN[\s\S]*OPENCODE_GO_API_KEY is not set/);
    expect((await call('sweep_report', {})).report).toBe(reports.results[0]!.report);

    // Exercise the conditional audit + updates against D1 itself, including the undo query.
    await db.prepare(`INSERT INTO notes(topic,text,created_at) VALUES
        ('Disk','Use A','2026-01-01T01:00:00.000Z'),('Disk','Use A','2026-01-02T01:00:00.000Z')`).run();
    await db.prepare("INSERT INTO note_vectors SELECT id, ?1, 'fw==' FROM notes WHERE id IN (2,3)").bind(EMBEDDING_MODEL).run();
    const { jev } = scriptedJev({ dup_2: 1, by_2: '#3', confirm: 1 });
    const applied = await runSweep(db, jev, new Date(), 'apply');
    expect((await call('sweep_report', {})).report).toContain('Applied (1)');
    expect((await call('get', { id: 2 })).note.superseded_by).toBe(3);
    expect(await db.prepare(readFileSync('undo-sweep.sql', 'utf8')).bind(applied.id, 2, 3).first()).toEqual({ id: 3 });
    expect((await call('get', { id: 2 })).note.superseded_by).toBeUndefined();
});

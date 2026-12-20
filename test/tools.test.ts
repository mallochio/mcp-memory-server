import { createMcpHandler } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';
import type { Viewer } from '../src/notes';
import { buildServer } from '../src/tools';
import { createTestDb } from './db';
import { fakeEmbed } from './embed';

const viewer: Viewer = { githubId: 9208406, login: 'mallochio', app: 'Test Client' };

interface ToolResult {
    content: { type: string; text: string }[];
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
}

/** The server as a client reaches it: JSON-RPC over the SDK's HTTP handler. */
function connect() {
    const db = createTestDb() as unknown as D1Database;
    const deferred: Promise<unknown>[] = [];
    const handler = createMcpHandler(() => buildServer(db, viewer, { origin: 'https://memory.example', embed: fakeEmbed, defer: work => void deferred.push(work) }), { legacy: 'stateless' });
    let nextId = 1;
    async function call(name: string, args: Record<string, unknown>): Promise<ToolResult> {
        const response = await handler.fetch(
            new Request('http://localhost/mcp', {
                method: 'POST',
                headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
                body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name, arguments: args } })
            })
        );
        const body = await response.text();
        const message = JSON.parse(body.startsWith('{') ? body : body.slice(body.indexOf('data: ') + 6)) as { result?: ToolResult; error?: { message: string } };
        return message.result ?? { content: [{ type: 'text', text: message.error?.message ?? '' }], isError: true };
    }
    return { db, call, settled: () => Promise.all(deferred) };
}

describe('tools over MCP', () => {
    it('tells the caller that memory has no record when nothing matches', async () => {
        const { call } = connect();
        await call('remember', { topic: 'Staging deployment', text: 'Use wrangler deploy for staging.', kind: 'note' });

        const miss = await call('recall', { query: 'sourdough starter hydration' });
        expect(miss.structuredContent?.notes).toEqual([]);
        expect(miss.structuredContent?.message).toMatch(/no record/);
        expect(miss.content[0]!.text).toMatch(/no record/);

        const weak = await call('recall', { query: 'kubernetes ingress staging' });
        expect(weak.structuredContent?.notes).toEqual([]);
        expect(weak.structuredContent?.message).toMatch(/1 note shares only a few of the query's words.*include_weak/);

        const hit = await call('recall', { query: 'staging deployment' });
        expect(hit.structuredContent?.notes).toHaveLength(1);
        expect(hit.structuredContent).not.toHaveProperty('message');
    });

    it('refuses a save without a kind', async () => {
        const { call } = connect();
        const refused = await call('remember', { topic: 'x', text: 'y' });
        expect(refused.isError).toBe(true);
        expect(refused.content[0]!.text).toMatch(/kind/);
    });

    it('names similar notes on save, and supersede then takes the older one out of recall', async () => {
        const { call } = connect();
        const first = await call('remember', { topic: 'Disk', text: 'The storage volume fills up weekly.', kind: 'note' });
        expect(first.structuredContent).not.toHaveProperty('similar');
        const oldId = first.structuredContent?.id as number;

        const second = await call('remember', { topic: 'Disk', text: 'The storage volume now fills up daily.', kind: 'state' });
        const newId = second.structuredContent?.id as number;
        expect(second.structuredContent?.similar).toEqual([expect.objectContaining({ id: oldId, topic: 'Disk' })]);
        expect(second.structuredContent?.advice).toContain(`supersede with id ${newId}`);

        const linked = await call('supersede', { id: newId, supersedes: oldId });
        expect(linked.structuredContent).toEqual({ id: newId, topic: 'Disk', supersedes: oldId });
        const recalled = await call('recall', { query: 'storage volume' });
        expect(recalled.structuredContent?.notes).toEqual([expect.objectContaining({ id: newId })]);
    });

    it('reports a save as saved even when looking for similar notes fails', async () => {
        const { db, call } = connect();
        await db.prepare('DROP TABLE note_vectors').run();
        const saved = await call('remember', { topic: 'Disk', text: 'The storage volume fills up weekly.', kind: 'note' });
        expect(saved.isError).toBeUndefined();
        expect(saved.structuredContent?.id).toBe(1);
        expect(saved.structuredContent).not.toHaveProperty('similar');
    });

    it('counts recall and get as uses of a note', async () => {
        const { db, call, settled } = connect();
        const saved = await call('remember', { topic: 'Editor', text: 'Use helix.', kind: 'preference' });
        const id = saved.structuredContent?.id as number;
        await call('recall', { query: 'helix editor' });
        await call('get', { id });
        await call('list', {}); // browsing is not a use
        await settled();
        const usage = await db.prepare('SELECT note_id, uses FROM note_usage').all();
        expect(usage.results).toEqual([{ note_id: id, uses: 2 }]);
    });
});

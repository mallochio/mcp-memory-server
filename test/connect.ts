import { createMcpHandler } from '@modelcontextprotocol/server';
import type { GateRuntime } from '../src/gate';
import type { WebDeps } from '../src/web';
import type { Viewer } from '../src/notes';
import { buildServer } from '../src/tools';
import { createTestDb } from './db';
import { fakeEmbed } from './embed';

export const viewer: Viewer = { githubId: 9208406, login: 'mallochio', app: 'Test Client' };

export interface ToolResult {
    content: { type: string; text: string }[];
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
}

/** The server as a client reaches it: JSON-RPC over the SDK's HTTP handler. Pass `gate` to put the decision gate in front of writes, and `web` for remember_url. */
export function connect(options: { gate?: GateRuntime; web?: WebDeps } = {}) {
    const db = createTestDb() as unknown as D1Database;
    const deferred: Promise<unknown>[] = [];
    const handler = createMcpHandler(
        () => buildServer(db, viewer, { origin: 'https://memory.example', embed: fakeEmbed, gate: options.gate, web: options.web, defer: work => void deferred.push(work) }),
        { legacy: 'stateless' }
    );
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

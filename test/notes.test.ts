import { describe, expect, it } from 'vitest';
import { createTestDb } from './db';
import {
    forgetNote,
    listNotes,
    normalizeProject,
    normalizeTags,
    recallNotes,
    rememberNote,
    restoreNote,
    toAnyWordQuery,
    UserError
} from '../src/notes';

const author = { login: 'mallochio', app: 'Test Client' };

function setup() {
    return createTestDb() as unknown as D1Database;
}

describe('notes storage and search', () => {
    it('saves project and tags, searches by keyword, and filters by project and tag', async () => {
        const db = setup();
        const first = await rememberNote(db, author, {
            topic: 'Staging deployment',
            text: 'Use wrangler deploy for staging from the infra directory.',
            project: 'MCP Memory',
            tags: ['Cloudflare D1', 'deploy']
        });
        const second = await rememberNote(db, author, {
            topic: 'GitHub OAuth',
            text: 'Sign-in checks a numeric GitHub user id against an allowlist.',
            project: 'mcp-memory',
            tags: ['testing']
        });

        expect(first.project).toBe('mcp-memory');
        expect(first.tags).toEqual(['cloudflare-d1', 'deploy']);
        expect(first.created_by).toBe('mallochio');
        expect(first.created_with).toBe('Test Client');
        expect(second.project).toBe('mcp-memory');

        expect((await recallNotes(db, { query: 'deployment' })).map(note => note.id)).toContain(first.id);
        expect((await recallNotes(db, { query: 'oauth' })).map(note => note.id)).toEqual([second.id]);
        expect(await recallNotes(db, { query: 'wrangler', project: 'other' })).toEqual([]);
        expect(await recallNotes(db, { query: 'wrangler', tag: 'testing' })).toEqual([]);
        expect((await recallNotes(db, { query: 'wrangler', tag: 'deploy' })).map(note => note.id)).toEqual([first.id]);
    });

    it('lists newest first with filters and limits', async () => {
        const db = setup();
        const first = await rememberNote(db, author, { topic: 'First', text: 'one', project: 'alpha', tags: ['x'] });
        const second = await rememberNote(db, author, { topic: 'Second', text: 'two', project: 'alpha', tags: ['y'] });
        await rememberNote(db, author, { topic: 'Third', text: 'three', project: 'beta', tags: ['x'] });

        expect((await listNotes(db, { project: 'alpha' })).map(note => note.id)).toEqual([second.id, first.id]);
        expect((await listNotes(db, { tag: 'x' })).map(note => note.id)).toEqual([3, first.id]);
        expect(await listNotes(db, { project: 'alpha', limit: 1 })).toHaveLength(1);
    });

    it('soft-deletes and restores notes', async () => {
        const db = setup();
        const note = await rememberNote(db, author, { topic: 'Temporary', text: 'remove me later' });

        expect(await forgetNote(db, note.id)).toEqual({ id: note.id, topic: 'Temporary' });
        expect(await recallNotes(db, { query: 'temporary' })).toEqual([]);
        expect(await listNotes(db, {})).toEqual([]);
        expect(await forgetNote(db, note.id)).toBeNull();

        expect(await restoreNote(db, note.id)).toEqual({ id: note.id, topic: 'Temporary' });
        expect((await listNotes(db, {})).map(item => item.id)).toEqual([note.id]);
        expect(await restoreNote(db, note.id)).toBeNull();
    });

    it('quotes hostile FTS input and binds project and tag filters', async () => {
        const db = setup();
        const note = await rememberNote(db, author, { topic: 'Safe note', text: 'ordinary text', project: 'alpha' });

        expect(toAnyWordQuery('" OR 1=1 -- NEAR(foo)')).not.toContain('OR 1=1');
        expect(await recallNotes(db, { query: '" OR 1=1 -- NEAR(foo)' })).toEqual([]);
        expect(await recallNotes(db, { query: 'ordinary', project: "alpha' OR 1=1 --" })).toEqual([]);
        await expect(recallNotes(db, { query: 'ordinary', tag: "x' OR 1=1 --" })).rejects.toBeInstanceOf(UserError);
        expect((await recallNotes(db, { query: 'ordinary', project: 'alpha' })).map(item => item.id)).toEqual([note.id]);
    });

    it('rejects oversized or invalid input', async () => {
        const db = setup();
        await expect(rememberNote(db, author, { topic: 'x', text: 'x'.repeat(10_001) })).rejects.toBeInstanceOf(UserError);
        await expect(rememberNote(db, author, { topic: 'x', text: 'ok', project: 'p'.repeat(81) })).rejects.toBeInstanceOf(UserError);
        await expect(
            rememberNote(db, author, { topic: 'x', text: 'ok', tags: Array.from({ length: 13 }, (_, i) => `t${i}`) })
        ).rejects.toBeInstanceOf(UserError);
        await expect(rememberNote(db, author, { topic: 'x', text: 'ok', tags: ['bad/tag'] })).rejects.toBeInstanceOf(UserError);
        await expect(rememberNote(db, author, { topic: 'x', text: 'token ghp_abcdefghijklmnopqrstuvwxyz123456' })).rejects.toBeInstanceOf(UserError);
        await expect(rememberNote(db, author, { topic: 'ghp_abcdefghijklmnopqrstuvwxyz123456', text: 'ok' })).rejects.toBeInstanceOf(UserError);
        await expect(listNotes(db, { limit: 51 })).rejects.toBeInstanceOf(UserError);
        expect(normalizeProject('  My Project  ')).toBe('my-project');
        expect(normalizeTags(['#D1', 'd1', 'Cloudflare D1'])).toEqual(['d1', 'cloudflare-d1']);
    });
});

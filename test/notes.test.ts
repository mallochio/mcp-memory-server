import { describe, expect, it } from 'vitest';
import { createTestDb } from './db';
import { cleanupReport } from '../src/cleanup';
import {
    EXCERPT_LENGTH,
    forgetNote,
    getNote,
    listNotes,
    normalizeProject,
    normalizeTags,
    recallNotes,
    rememberNote,
    restoreNote,
    toAnyWordQuery,
    UserError,
    type Viewer
} from '../src/notes';
import { findSecrets } from '../src/secrets';

// Work agents sign in without personal access; the owner's personal app has it.
const work: Viewer = { githubId: 9208406, login: 'mallochio', app: 'Test Client', personal: false };
const owner: Viewer = { ...work, app: 'Personal Client', personal: true };
const stranger: Viewer = { githubId: 4242, login: 'someone-else', app: 'Other', personal: true };

function setup() {
    return createTestDb() as unknown as D1Database;
}

const ids = (notes: { id: number }[]) => notes.map(note => note.id);

describe('notes storage and search', () => {
    it('saves project and tags, searches by keyword, and filters by project and tag', async () => {
        const db = setup();
        const first = await rememberNote(db, work, {
            topic: 'Staging deployment',
            text: 'Use wrangler deploy for staging from the infra directory.',
            project: 'MCP Memory',
            tags: ['Cloudflare D1', 'deploy']
        });
        const second = await rememberNote(db, work, {
            topic: 'GitHub OAuth',
            text: 'Sign-in checks a numeric GitHub user id against an allowlist.',
            project: 'mcp-memory',
            tags: ['testing']
        });

        expect(first.project).toBe('mcp-memory');
        expect(first.tags).toEqual(['cloudflare-d1', 'deploy']);
        expect(first.created_by).toBe('mallochio');
        expect(first.created_with).toBe('Test Client');
        expect(first.scope).toBe('shared');
        expect(second.project).toBe('mcp-memory');

        expect(ids(await recallNotes(db, work, { query: 'deployment' }))).toContain(first.id);
        expect(ids(await recallNotes(db, work, { query: 'oauth' }))).toEqual([second.id]);
        expect(await recallNotes(db, work, { query: 'wrangler', project: 'other' })).toEqual([]);
        expect(await recallNotes(db, work, { query: 'wrangler', tag: 'testing' })).toEqual([]);
        expect(ids(await recallNotes(db, work, { query: 'wrangler', tag: 'deploy' }))).toEqual([first.id]);
    });

    it('lists newest first with filters, limits, and a cursor to older pages', async () => {
        const db = setup();
        const first = await rememberNote(db, work, { topic: 'First', text: 'one', project: 'alpha', tags: ['x'] });
        const second = await rememberNote(db, work, { topic: 'Second', text: 'two', project: 'alpha', tags: ['y'] });
        const third = await rememberNote(db, work, { topic: 'Third', text: 'three', project: 'beta', tags: ['x'] });

        expect(ids((await listNotes(db, work, { project: 'alpha' })).notes)).toEqual([second.id, first.id]);
        expect(ids((await listNotes(db, work, { tag: 'x' })).notes)).toEqual([third.id, first.id]);

        const page1 = await listNotes(db, work, { limit: 2 });
        expect(ids(page1.notes)).toEqual([third.id, second.id]);
        expect(page1.next_cursor).toBeDefined();
        const page2 = await listNotes(db, work, { limit: 2, cursor: page1.next_cursor });
        expect(ids(page2.notes)).toEqual([first.id]);
        expect(page2.next_cursor).toBeUndefined();
        await expect(listNotes(db, work, { cursor: 'garbage' })).rejects.toBeInstanceOf(UserError);
    });

    it('soft-deletes and restores notes', async () => {
        const db = setup();
        const note = await rememberNote(db, work, { topic: 'Temporary', text: 'remove me later' });

        expect(await forgetNote(db, work, note.id)).toEqual({ id: note.id, topic: 'Temporary' });
        expect(await recallNotes(db, work, { query: 'temporary' })).toEqual([]);
        expect((await listNotes(db, work, {})).notes).toEqual([]);
        expect(await getNote(db, work, note.id)).toBeNull();
        expect(await forgetNote(db, work, note.id)).toBeNull();

        expect(await restoreNote(db, work, note.id)).toEqual({ id: note.id, topic: 'Temporary' });
        expect(ids((await listNotes(db, work, {})).notes)).toEqual([note.id]);
        expect(await restoreNote(db, work, note.id)).toBeNull();
    });

    it('quotes hostile FTS input and binds project and tag filters', async () => {
        const db = setup();
        const note = await rememberNote(db, work, { topic: 'Safe note', text: 'ordinary text', project: 'alpha' });

        expect(toAnyWordQuery('" OR 1=1 -- NEAR(foo)')).not.toContain('OR 1=1');
        expect(await recallNotes(db, work, { query: '" OR 1=1 -- NEAR(foo)' })).toEqual([]);
        expect(await recallNotes(db, work, { query: 'ordinary', project: "alpha' OR 1=1 --" })).toEqual([]);
        await expect(recallNotes(db, work, { query: 'ordinary', tag: "x' OR 1=1 --" })).rejects.toBeInstanceOf(UserError);
        expect(ids(await recallNotes(db, work, { query: 'ordinary', project: 'alpha' }))).toEqual([note.id]);
    });

    it('rejects oversized or invalid input', async () => {
        const db = setup();
        await expect(rememberNote(db, work, { topic: 'x', text: 'x'.repeat(10_001) })).rejects.toBeInstanceOf(UserError);
        await expect(rememberNote(db, work, { topic: 'x', text: 'ok', project: 'p'.repeat(81) })).rejects.toBeInstanceOf(UserError);
        await expect(
            rememberNote(db, work, { topic: 'x', text: 'ok', tags: Array.from({ length: 13 }, (_, i) => `t${i}`) })
        ).rejects.toBeInstanceOf(UserError);
        await expect(rememberNote(db, work, { topic: 'x', text: 'ok', tags: ['bad/tag'] })).rejects.toBeInstanceOf(UserError);
        await expect(rememberNote(db, work, { topic: 'x', text: 'token ghp_abcdefghijklmnopqrstuvwxyz123456' })).rejects.toBeInstanceOf(UserError);
        await expect(rememberNote(db, work, { topic: 'ghp_abcdefghijklmnopqrstuvwxyz123456', text: 'ok' })).rejects.toBeInstanceOf(UserError);
        await expect(rememberNote(db, work, { topic: 'x', text: 'ok', source: 'https://u:hunter22@db.example.com' })).rejects.toBeInstanceOf(UserError);
        await expect(rememberNote(db, work, { topic: 'x', text: 'ok', decided_on: '2026-02-30' })).rejects.toBeInstanceOf(UserError);
        await expect(rememberNote(db, work, { topic: 'x', text: 'ok', kind: 'rumor' })).rejects.toBeInstanceOf(UserError);
        await expect(listNotes(db, work, { limit: 51 })).rejects.toBeInstanceOf(UserError);
        await expect(recallNotes(db, work, { query: 'ok', limit: 11 })).rejects.toBeInstanceOf(UserError);
        expect(normalizeProject('  My Project  ')).toBe('my-project');
        expect(normalizeTags(['#D1', 'd1', 'Cloudflare D1'])).toEqual(['d1', 'cloudflare-d1']);
    });
});

describe('personal scope', () => {
    async function seed() {
        const db = setup();
        const shared = await rememberNote(db, owner, { topic: 'Dentist shared', text: 'Team dentist plan covers checkups.' });
        const mine = await rememberNote(db, owner, { topic: 'Dentist', text: 'My dentist appointment is on Tuesday.', scope: 'personal' });
        const theirs = await rememberNote(db, stranger, { topic: 'Dentist', text: 'Their dentist appointment is Friday.', scope: 'personal' });
        return { db, shared, mine, theirs };
    }

    it('takes ownership from the signed-in id and needs the personal grant to save', async () => {
        const db = setup();
        await expect(rememberNote(db, work, { topic: 'x', text: 'private', scope: 'personal' })).rejects.toThrow(/not granted/);
        const note = await rememberNote(db, owner, { topic: 'x', text: 'private', scope: 'personal' });
        expect(note.scope).toBe('personal');
    });

    it('hides personal notes from recall and list unless asked, and only shows the owner their own', async () => {
        const { db, shared, mine, theirs } = await seed();

        expect(ids(await recallNotes(db, owner, { query: 'dentist' }))).toEqual([shared.id]);
        expect(ids((await listNotes(db, owner, {})).notes)).toEqual([shared.id]);
        expect(ids(await recallNotes(db, owner, { query: 'dentist', scope: 'personal' }))).toEqual([mine.id]);
        expect(ids(await recallNotes(db, owner, { query: 'dentist', scope: 'all' })).sort()).toEqual([shared.id, mine.id].sort());
        expect(ids((await listNotes(db, stranger, { scope: 'personal' })).notes)).toEqual([theirs.id]);

        await expect(recallNotes(db, work, { query: 'dentist', scope: 'personal' })).rejects.toThrow(/not granted/);
        await expect(listNotes(db, work, { scope: 'all' })).rejects.toThrow(/not granted/);
        await expect(cleanupReport(db, work, { scope: 'personal' })).rejects.toThrow(/not granted/);
    });

    it('treats another user\'s or an ungranted app\'s personal ids as absent in get, forget, and restore', async () => {
        const { db, mine } = await seed();

        for (const viewer of [work, stranger]) {
            expect(await getNote(db, viewer, mine.id)).toBeNull();
            expect(await forgetNote(db, viewer, mine.id)).toBeNull();
        }
        expect((await getNote(db, owner, mine.id))?.text).toBe('My dentist appointment is on Tuesday.');

        expect(await forgetNote(db, owner, mine.id)).not.toBeNull();
        for (const viewer of [work, stranger]) expect(await restoreNote(db, viewer, mine.id)).toBeNull();
        expect(await restoreNote(db, owner, mine.id)).not.toBeNull();
    });

    it('never lets a replacement cross between scopes or owners', async () => {
        const { db, shared, mine, theirs } = await seed();
        await expect(rememberNote(db, owner, { topic: 'x', text: 'y', supersedes: mine.id })).rejects.toBeInstanceOf(UserError);
        await expect(rememberNote(db, owner, { topic: 'x', text: 'y', scope: 'personal', supersedes: shared.id })).rejects.toBeInstanceOf(UserError);
        await expect(rememberNote(db, owner, { topic: 'x', text: 'y', scope: 'personal', supersedes: theirs.id })).rejects.toBeInstanceOf(UserError);
        expect((await getNote(db, stranger, theirs.id))?.superseded_by).toBeUndefined();
    });
});

describe('lighter recall', () => {
    it('returns 5 notes by default with capped excerpts, and get returns the full text', async () => {
        const db = setup();
        const long = `Start of note. ${'filler words here '.repeat(60)}The rollback keyword sits near the end.`;
        const target = await rememberNote(db, work, { topic: 'Long rollback note', text: long });
        for (let i = 0; i < 7; i++) await rememberNote(db, work, { topic: `Rollback ${i}`, text: `rollback step ${i}` });

        const results = await recallNotes(db, work, { query: 'rollback' });
        expect(results).toHaveLength(5);
        expect(await recallNotes(db, work, { query: 'rollback', limit: 10 })).toHaveLength(8);

        const preview = (await recallNotes(db, work, { query: 'rollback', limit: 10 })).find(note => note.id === target.id)!;
        expect(preview.truncated).toBe(true);
        expect(preview.excerpt.length).toBeLessThanOrEqual(EXCERPT_LENGTH);
        expect(preview.excerpt).toContain('rollback keyword');
        expect(preview).not.toHaveProperty('text');

        const short = results.find(note => note.id !== target.id)!;
        expect(short.truncated).toBe(false);
        expect(short.excerpt).toMatch(/^rollback step \d$/);

        expect((await getNote(db, work, target.id))?.text).toBe(long);
        expect(await getNote(db, work, 9999)).toBeNull();
    });
});

describe('decisions and replacements', () => {
    it('ranks a superseded decision below its replacement and keeps both readable', async () => {
        const db = setup();
        const old = await rememberNote(db, work, {
            topic: 'Database choice',
            text: 'Use Postgres for the notes database.',
            kind: 'decision',
            decided_on: '2026-01-10'
        });
        const current = await rememberNote(db, work, {
            topic: 'Database choice',
            text: 'Use D1 for the notes database because forget must take effect immediately.',
            kind: 'decision',
            decided_on: '2026-06-01',
            source: 'https://example.com/thread/1',
            supersedes: old.id
        });

        const results = await recallNotes(db, work, { query: 'notes database choice' });
        expect(ids(results)).toEqual([current.id, old.id]);
        expect(results[1]!.superseded_by).toBe(current.id);
        expect((await getNote(db, work, old.id))?.superseded_by).toBe(current.id);
        expect(await getNote(db, work, current.id)).toMatchObject({ supersedes: old.id, decided_on: '2026-06-01', kind: 'decision' });

        await expect(rememberNote(db, work, { topic: 'fork', text: 'another', supersedes: old.id })).rejects.toThrow(/already has an active replacement/);
        await expect(rememberNote(db, work, { topic: 'x', text: 'y', supersedes: 9999 })).rejects.toBeInstanceOf(UserError);
    });

    it('makes the original current again when its replacement is forgotten, but not when the original is restored', async () => {
        const db = setup();
        const old = await rememberNote(db, work, { topic: 'Editor', text: 'Use vim.', kind: 'preference' });
        const current = await rememberNote(db, work, { topic: 'Editor', text: 'Use helix.', kind: 'preference', supersedes: old.id });

        await forgetNote(db, work, old.id);
        await restoreNote(db, work, old.id);
        expect((await getNote(db, work, old.id))?.superseded_by).toBe(current.id);

        await forgetNote(db, work, current.id);
        expect((await getNote(db, work, old.id))?.superseded_by).toBeUndefined();

        const another = await rememberNote(db, work, { topic: 'Editor', text: 'Use zed.', supersedes: old.id });
        await expect(restoreNote(db, work, current.id)).rejects.toBeInstanceOf(UserError);
        expect((await getNote(db, work, old.id))?.superseded_by).toBe(another.id);
    });
});

describe('lexical ranking', () => {
    it('puts notes matching more distinct query words ahead of repeated hits on one word', async () => {
        const db = setup();
        // BM25 alone ranks `repeated` first here: short, topic hit, and "database" is common.
        const repeated = await rememberNote(db, work, { topic: 'Cache', text: 'cache cache' });
        const both = await rememberNote(db, work, {
            topic: 'Notes',
            text: 'The cache layer sits in front of the D1 database and a long explanation follows about many other unrelated details here.'
        });
        for (let i = 0; i < 3; i++) await rememberNote(db, work, { topic: `db ${i}`, text: `database note ${i}` });
        expect(ids(await recallNotes(db, work, { query: 'cache database' })).slice(0, 2)).toEqual([both.id, repeated.id]);
    });

    it('puts an exact phrase first and logs after other notes with the same words', async () => {
        const db = setup();
        const scattered = await rememberNote(db, work, { topic: 'Ops', text: 'The token is short. Rotation happens monthly.' });
        const phrase = await rememberNote(db, work, { topic: 'Ops', text: 'Plan the token rotation for the long weekend before anyone ships.' });
        expect(ids(await recallNotes(db, work, { query: 'token rotation' }))).toEqual([phrase.id, scattered.id]);

        const log = await rememberNote(db, work, { topic: 'Deploy migrations', text: 'Ran deploy migrations today.', kind: 'log' });
        const rule = await rememberNote(db, work, { topic: 'Deploy migrations', text: 'Ran deploy migrations today.' });
        expect(ids(await recallNotes(db, work, { query: 'deploy migrations' }))).toEqual([rule.id, log.id]);
    });

    it('still matches other word forms', async () => {
        const db = setup();
        const note = await rememberNote(db, work, { topic: 'Release', text: 'The deployment runs nightly.' });
        expect(ids(await recallNotes(db, work, { query: 'deploys' }))).toEqual([note.id]);
    });
});

describe('cleanup report', () => {
    it('reports duplicates, near-duplicates, and secrets without changing anything', async () => {
        const db = setup();
        const a = await rememberNote(db, work, { topic: 'Style', text: 'Use tabs  for indentation in Go files.' });
        const b = await rememberNote(db, work, { topic: 'Style again', text: 'Use tabs for indentation in Go files.' });
        const upper = await rememberNote(db, work, { topic: 'Style', text: 'USE TABS for indentation in Go files.' });
        const near1 = await rememberNote(db, work, { topic: 'Deploy', text: 'Always run the migration before the deploy on staging and production servers' });
        const near2 = await rememberNote(db, work, { topic: 'Deploy', text: 'Never run the migration before the deploy on staging and production servers' });
        const replaced = await rememberNote(db, work, { topic: 'Lint', text: 'Run eslint with the strict config on every pull request today' });
        await rememberNote(db, work, { topic: 'Lint', text: 'Run eslint with the strict config on every pull request now', supersedes: replaced.id });
        await rememberNote(db, owner, { topic: 'Style', text: 'Use tabs for indentation in Go files.', scope: 'personal' });

        // Legacy rows were saved before the stronger patterns existed; insert one directly.
        const raw = db as unknown as { prepare(sql: string): { bind(...v: unknown[]): { run(): Promise<unknown> } } };
        await raw.prepare("INSERT INTO notes (topic, text) VALUES ('Wifi', 'The router password: Hunter2!x')").bind().run();
        const dump = async () => (await db.prepare('SELECT * FROM notes ORDER BY id').all()).results;
        const before = JSON.stringify(await dump());

        const report = await cleanupReport(db, work, {});
        expect(JSON.stringify(await dump())).toBe(before);

        expect(report.dry_run).toBe(true);
        expect(report.scanned).toBe(8);
        expect(report.exact_duplicates.groups.map(group => group.ids)).toEqual([[a.id, b.id]]);
        expect(report.exact_duplicates.groups.flatMap(group => group.ids)).not.toContain(upper.id);
        expect(report.near_duplicates.pairs).toContainEqual(expect.objectContaining({ ids: [near1.id, near2.id], possible_conflict: true }));
        expect(report.near_duplicates.pairs.some(pair => pair.ids.includes(replaced.id))).toBe(false);
        expect(report.likely_secrets.notes).toEqual([{ id: 9, project: '', kinds: ['password or credential'], fields: ['text'] }]);
        expect(JSON.stringify(report)).not.toContain('Hunter2');

        const personal = await cleanupReport(db, owner, { scope: 'personal' });
        expect(personal.scanned).toBe(1);
    });
});

describe('secret patterns', () => {
    it.each([
        ['password: Hunter2!x'],
        ['DB_PASSWORD="correcthorse"'],
        ['my api_key is abc123def456ghi'],
        ['card 4111 1111 1111 1111 exp 12/29'],
        ['amex 3782-822463-10005'],
        ['IBAN IT60X0542811101000000123456'],
        ['Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345'],
        ['postgres://admin:s3cret@db.example.com:5432/app'],
        ['https://bucket.s3.amazonaws.com/x?X-Amz-Signature=abcdef0123456789abcdef'],
        ['eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop'],
        ['sk-proj-abcdefghijklmnopqrstuvwx'],
        ['xoxb-1234567890-abcdefghij'],
        ['github_pat_11ABCDEFG0abcdefghijklmnop'],
        ['phone PIN is 4821']
    ])('flags %s', text => {
        expect(findSecrets(text)).not.toEqual([]);
    });

    it.each([
        ['Store the password in 1Password, never in notes.'],
        ['password: ${DB_PASSWORD}'],
        ['Rotate the api key every 90 days.'],
        ['Build 4111 1111 1111 1112 failed'],
        ['Order 1234567890123 shipped'],
        ['secret: 2026-12-18 is the rotation date'],
        ['https://example.com/path?page=2'],
        ['The PIN is set in the settings page.']
    ])('ignores %s', text => {
        expect(findSecrets(text)).toEqual([]);
    });
});

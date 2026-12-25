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
    type RememberInput,
    recordUse,
    rememberNote,
    restoreNote,
    supersedeNote,
    UserError,
    type Viewer
} from '../src/notes';
import { toAnyWordQuery } from '../src/rank';
import { type RecallInput, recallNotes as search, type SearchOptions, similarNotes } from '../src/search';
import { findSecrets } from '../src/secrets';
import { failingEmbed, fakeEmbed } from './embed';
import { embedNote, encodeVector, similarityTo } from '../src/vectors';

const work: Viewer = { githubId: 9208406, login: 'mallochio', app: 'Test Client' };
const other: Viewer = { githubId: 4242, login: 'someone-else', app: 'Other' };

function setup() {
    return createTestDb() as unknown as D1Database;
}

const ids = (notes: { id: number }[]) => notes.map(note => note.id);

/** Save a note, as kind "note" unless the test says otherwise. */
const save = (db: D1Database, viewer: Viewer, input: RememberInput) => rememberNote(db, viewer, { kind: 'note', ...input });

/** The notes recall returns. */
const recallNotes = async (db: D1Database, input: RecallInput, options?: SearchOptions) => (await search(db, input, options)).notes;

const DAY = 86_400_000;

describe('notes storage and search', () => {
    it('saves project and tags, searches by keyword, and filters by project and tag', async () => {
        const db = setup();
        const first = await save(db, work, {
            topic: 'Staging deployment',
            text: 'Use wrangler deploy for staging from the infra directory.',
            project: 'MCP Memory',
            tags: ['Cloudflare D1', 'deploy']
        });
        const second = await save(db, work, {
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

        expect(ids(await recallNotes(db, { query: 'deployment' }))).toContain(first.id);
        expect(ids(await recallNotes(db, { query: 'oauth' }))).toEqual([second.id]);
        expect(await recallNotes(db, { query: 'wrangler', project: 'other' })).toEqual([]);
        expect(await recallNotes(db, { query: 'wrangler', tag: 'testing' })).toEqual([]);
        expect(ids(await recallNotes(db, { query: 'wrangler', tag: 'deploy' }))).toEqual([first.id]);
    });

    it('lists newest first with filters, limits, and a cursor to older pages', async () => {
        const db = setup();
        const first = await save(db, work, { topic: 'First', text: 'one', project: 'alpha', tags: ['x'] });
        const second = await save(db, work, { topic: 'Second', text: 'two', project: 'alpha', tags: ['y'] });
        const third = await save(db, work, { topic: 'Third', text: 'three', project: 'beta', tags: ['x'] });

        expect(ids((await listNotes(db, { project: 'alpha' })).notes)).toEqual([second.id, first.id]);
        expect(ids((await listNotes(db, { tag: 'x' })).notes)).toEqual([third.id, first.id]);

        const page1 = await listNotes(db, { limit: 2 });
        expect(ids(page1.notes)).toEqual([third.id, second.id]);
        expect(page1.next_cursor).toBeDefined();
        const page2 = await listNotes(db, { limit: 2, cursor: page1.next_cursor });
        expect(ids(page2.notes)).toEqual([first.id]);
        expect(page2.next_cursor).toBeUndefined();
        await expect(listNotes(db, { cursor: 'garbage' })).rejects.toBeInstanceOf(UserError);
    });

    it('soft-deletes and restores notes', async () => {
        const db = setup();
        const note = await save(db, work, { topic: 'Temporary', text: 'remove me later' });

        expect(await forgetNote(db, note.id)).toEqual({ id: note.id, topic: 'Temporary' });
        expect(await recallNotes(db, { query: 'temporary' })).toEqual([]);
        expect((await listNotes(db, {})).notes).toEqual([]);
        expect(await getNote(db, note.id)).toBeNull();
        expect(await forgetNote(db, note.id)).toBeNull();

        expect(await restoreNote(db, note.id)).toEqual({ id: note.id, topic: 'Temporary' });
        expect(ids((await listNotes(db, {})).notes)).toEqual([note.id]);
        expect(await restoreNote(db, note.id)).toBeNull();
    });

    it('saves only one of two notes sent at once for the last slot under the active-note cap', async () => {
        const db = setup();
        await db
            .prepare(
                `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 4999)
                 INSERT INTO notes (topic, text, kind, created_by) SELECT 'Filler ' || i, 'Filler note.', 'note', 'test' FROM n`
            )
            .run();
        const results = await Promise.allSettled([save(db, work, { topic: 'Coffee', text: 'Flat white.' }), save(db, work, { topic: 'Tea', text: 'Green tea.' })]);

        expect(results.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected']);
        const cap = /Memory has reached 5000 active notes/;
        expect(String(results.find(result => result.status === 'rejected')?.reason)).toMatch(cap);
        // The cap is named first, as before, even when the note to replace does not exist either.
        await expect(save(db, work, { topic: 'Juice', text: 'Orange.', supersedes: 99_999 })).rejects.toThrow(cap);
    });

    it('quotes hostile FTS input and binds project and tag filters', async () => {
        const db = setup();
        const note = await save(db, work, { topic: 'Safe note', text: 'ordinary text', project: 'alpha' });

        expect(toAnyWordQuery('" OR 1=1 -- NEAR(foo)')).not.toContain('OR 1=1');
        expect(await recallNotes(db, { query: '" OR 1=1 -- NEAR(foo)' })).toEqual([]);
        expect(await recallNotes(db, { query: 'ordinary', project: "alpha' OR 1=1 --" })).toEqual([]);
        await expect(recallNotes(db, { query: 'ordinary', tag: "x' OR 1=1 --" })).rejects.toBeInstanceOf(UserError);
        expect(ids(await recallNotes(db, { query: 'ordinary', project: 'alpha' }))).toEqual([note.id]);
    });

    it('rejects oversized or invalid input', async () => {
        const db = setup();
        await expect(save(db, work, { topic: 'x', text: 'x'.repeat(10_001) })).rejects.toBeInstanceOf(UserError);
        await expect(save(db, work, { topic: 'x', text: 'ok', project: 'p'.repeat(81) })).rejects.toBeInstanceOf(UserError);
        await expect(
            save(db, work, { topic: 'x', text: 'ok', tags: Array.from({ length: 13 }, (_, i) => `t${i}`) })
        ).rejects.toBeInstanceOf(UserError);
        await expect(save(db, work, { topic: 'x', text: 'ok', tags: ['bad/tag'] })).rejects.toBeInstanceOf(UserError);
        await expect(save(db, work, { topic: 'x', text: 'token ghp_abcdefghijklmnopqrstuvwxyz123456' })).rejects.toBeInstanceOf(UserError);
        await expect(save(db, work, { topic: 'ghp_abcdefghijklmnopqrstuvwxyz123456', text: 'ok' })).rejects.toBeInstanceOf(UserError);
        await expect(save(db, work, { topic: 'x', text: 'ok', source: 'https://u:hunter22@db.example.com' })).rejects.toBeInstanceOf(UserError);
        await expect(save(db, work, { topic: 'x', text: 'ok', decided_on: '2026-02-30' })).rejects.toBeInstanceOf(UserError);
        await expect(save(db, work, { topic: 'x', text: 'ok', kind: 'rumor' })).rejects.toBeInstanceOf(UserError);
        await expect(listNotes(db, { limit: 51 })).rejects.toBeInstanceOf(UserError);
        await expect(recallNotes(db, { query: 'ok', limit: 11 })).rejects.toBeInstanceOf(UserError);
        expect(normalizeProject('  My Project  ')).toBe('my-project');
        expect(normalizeTags(['#D1', 'd1', 'Cloudflare D1'])).toEqual(['d1', 'cloudflare-d1']);
    });
});

describe('personal notes', () => {
    async function seed() {
        const db = setup();
        const shared = await save(db, work, { topic: 'Dentist shared', text: 'Team dentist plan covers checkups.' });
        const byScope = await save(db, work, { topic: 'Dentist', text: 'My dentist appointment is on Tuesday.', scope: 'personal' });
        const byProject = await save(db, other, { topic: 'Dentist', text: 'Dentist reminder for Friday.', project: 'Personal' });
        return { db, shared, byScope, byProject };
    }

    it('leaves personal scope and the personal project out of recall and list by default', async () => {
        const { db, shared } = await seed();
        expect(ids(await recallNotes(db, { query: 'dentist' }))).toEqual([shared.id]);
        expect(ids((await listNotes(db, {})).notes)).toEqual([shared.id]);
        expect((await cleanupReport(db, {})).scanned).toBe(1);
    });

    it('returns personal notes from any agent when asked by scope or by project "personal"', async () => {
        const { db, shared, byScope, byProject } = await seed();
        const sorted = (notes: { id: number }[]) => ids(notes).sort((a, b) => a - b);

        expect(sorted(await recallNotes(db, { query: 'dentist', scope: 'personal' }))).toEqual([byScope.id, byProject.id]);
        expect(sorted(await recallNotes(db, { query: 'dentist', scope: 'all' }))).toEqual([shared.id, byScope.id, byProject.id]);
        expect(ids(await recallNotes(db, { query: 'dentist', project: 'personal' }))).toEqual([byProject.id]);
        expect(ids((await listNotes(db, { project: 'personal' })).notes)).toEqual([byProject.id]);
        expect(sorted((await listNotes(db, { scope: 'personal' })).notes)).toEqual([byScope.id, byProject.id]);

        expect((await getNote(db, byScope.id))?.text).toBe('My dentist appointment is on Tuesday.');
        expect(await forgetNote(db, byProject.id)).not.toBeNull();
        expect(await restoreNote(db, byProject.id)).not.toBeNull();
    });

    it('never lets a replacement move a decision between shared and personal scope', async () => {
        const { db, shared, byScope } = await seed();
        await expect(save(db, work, { topic: 'x', text: 'y', supersedes: byScope.id })).rejects.toBeInstanceOf(UserError);
        await expect(save(db, work, { topic: 'x', text: 'y', scope: 'personal', supersedes: shared.id })).rejects.toBeInstanceOf(UserError);
        const replacement = await save(db, other, { topic: 'Dentist', text: 'Moved to Wednesday.', scope: 'personal', supersedes: byScope.id });
        expect((await getNote(db, byScope.id))?.superseded_by).toBe(replacement.id);
    });
});

describe('lighter recall', () => {
    it('returns 5 notes by default with capped excerpts, and get returns the full text', async () => {
        const db = setup();
        const long = `Start of note. ${'filler words here '.repeat(60)}The rollback keyword sits near the end.`;
        const target = await save(db, work, { topic: 'Long rollback note', text: long });
        for (let i = 0; i < 7; i++) await save(db, work, { topic: `Rollback ${i}`, text: `rollback step ${i}` });

        const results = await recallNotes(db, { query: 'rollback' });
        expect(results).toHaveLength(5);
        expect(await recallNotes(db, { query: 'rollback', limit: 10 })).toHaveLength(8);

        const preview = (await recallNotes(db, { query: 'rollback', limit: 10 })).find(note => note.id === target.id)!;
        expect(preview.truncated).toBe(true);
        expect(preview.excerpt.length).toBeLessThanOrEqual(EXCERPT_LENGTH);
        expect(preview.excerpt).toContain('rollback keyword');
        expect(preview).not.toHaveProperty('text');

        const short = results.find(note => note.id !== target.id)!;
        expect(short.truncated).toBeUndefined();
        expect(short.excerpt).toMatch(/^rollback step \d$/);

        expect((await getNote(db, target.id))?.text).toBe(long);
        expect(await getNote(db, 9999)).toBeNull();
    });
});

describe('decisions and replacements', () => {
    it('leaves a superseded decision out of recall unless asked, ranks it below its replacement, and keeps both readable', async () => {
        const db = setup();
        const old = await save(db, work, {
            topic: 'Database choice',
            text: 'Use Postgres for the notes database.',
            kind: 'decision',
            decided_on: '2026-01-10'
        });
        const current = await save(db, work, {
            topic: 'Database choice',
            text: 'Use D1 for the notes database because forget must take effect immediately.',
            kind: 'decision',
            decided_on: '2026-06-01',
            source: 'https://example.com/thread/1',
            supersedes: old.id
        });

        expect(ids(await recallNotes(db, { query: 'notes database choice' }))).toEqual([current.id]);
        const results = await recallNotes(db, { query: 'notes database choice', include_superseded: true });
        expect(ids(results)).toEqual([current.id, old.id]);
        expect(results[1]!.superseded_by).toBe(current.id);
        expect((await getNote(db, old.id))?.superseded_by).toBe(current.id);
        expect(await getNote(db, current.id)).toMatchObject({ supersedes: old.id, decided_on: '2026-06-01', kind: 'decision' });

        await expect(save(db, work, { topic: 'fork', text: 'another', supersedes: old.id })).rejects.toThrow(/already has an active replacement/);
        await expect(save(db, work, { topic: 'x', text: 'y', supersedes: 9999 })).rejects.toBeInstanceOf(UserError);
    });

    it('makes the original current again when its replacement is forgotten, but not when the original is restored', async () => {
        const db = setup();
        const old = await save(db, work, { topic: 'Editor', text: 'Use vim.', kind: 'preference' });
        const current = await save(db, work, { topic: 'Editor', text: 'Use helix.', kind: 'preference', supersedes: old.id });

        await forgetNote(db, old.id);
        await restoreNote(db, old.id);
        expect((await getNote(db, old.id))?.superseded_by).toBe(current.id);

        await forgetNote(db, current.id);
        expect((await getNote(db, old.id))?.superseded_by).toBeUndefined();

        const another = await save(db, work, { topic: 'Editor', text: 'Use zed.', supersedes: old.id });
        await expect(restoreNote(db, current.id)).rejects.toBeInstanceOf(UserError);
        expect((await getNote(db, old.id))?.superseded_by).toBe(another.id);
    });
});

describe('lexical ranking', () => {
    it('puts notes matching more distinct query words ahead of repeated hits on one word', async () => {
        const db = setup();
        // BM25 alone ranks `repeated` first here: short, topic hit, and "database" is common.
        const repeated = await save(db, work, { topic: 'Cache', text: 'cache cache' });
        const both = await save(db, work, {
            topic: 'Notes',
            text: 'The cache layer sits in front of the D1 database and a long explanation follows about many other unrelated details here.'
        });
        for (let i = 0; i < 3; i++) await save(db, work, { topic: `db ${i}`, text: `database note ${i}` });
        expect(ids(await recallNotes(db, { query: 'cache database' })).slice(0, 2)).toEqual([both.id, repeated.id]);
    });

    it('puts an exact phrase first and logs after other notes with the same words', async () => {
        const db = setup();
        const scattered = await save(db, work, { topic: 'Ops', text: 'The token is short. Rotation happens monthly.' });
        const phrase = await save(db, work, { topic: 'Ops', text: 'Plan the token rotation for the long weekend before anyone ships.' });
        expect(ids(await recallNotes(db, { query: 'token rotation' }))).toEqual([phrase.id, scattered.id]);

        const log = await save(db, work, { topic: 'Deploy migrations', text: 'Ran deploy migrations today.', kind: 'log' });
        const rule = await save(db, work, { topic: 'Deploy migrations', text: 'Ran deploy migrations today.' });
        expect(ids(await recallNotes(db, { query: 'deploy migrations' }))).toEqual([rule.id, log.id]);
    });

    it('still matches other word forms', async () => {
        const db = setup();
        const note = await save(db, work, { topic: 'Release', text: 'The deployment runs nightly.' });
        expect(ids(await recallNotes(db, { query: 'deploys' }))).toEqual([note.id]);
    });
});

describe('cleanup report', () => {
    it('reports duplicates, near-duplicates, and secrets without changing anything', async () => {
        const db = setup();
        const a = await save(db, work, { topic: 'Style', text: 'Use tabs  for indentation in Go files.' });
        const b = await save(db, work, { topic: 'Style again', text: 'Use tabs for indentation in Go files.' });
        const upper = await save(db, work, { topic: 'Style', text: 'USE TABS for indentation in Go files.' });
        const near1 = await save(db, work, { topic: 'Deploy', text: 'Always run the migration before the deploy on staging and production servers' });
        const near2 = await save(db, work, { topic: 'Deploy', text: 'Never run the migration before the deploy on staging and production servers' });
        const replaced = await save(db, work, { topic: 'Lint', text: 'Run eslint with the strict config on every pull request today' });
        await save(db, work, { topic: 'Lint', text: 'Run eslint with the strict config on every pull request now', supersedes: replaced.id });
        await save(db, work, { topic: 'Style', text: 'Use tabs for indentation in Go files.', scope: 'personal' });

        // Legacy rows were saved before the stronger patterns existed; insert one directly.
        const raw = db as unknown as { prepare(sql: string): { bind(...v: unknown[]): { run(): Promise<unknown> } } };
        await raw.prepare("INSERT INTO notes (topic, text) VALUES ('Wifi', 'The router password: Hunter2!x')").bind().run();
        const dump = async () => (await db.prepare('SELECT * FROM notes ORDER BY id').all()).results;
        const before = JSON.stringify(await dump());

        const report = await cleanupReport(db, {});
        expect(JSON.stringify(await dump())).toBe(before);

        expect(report.dry_run).toBe(true);
        expect(report.scanned).toBe(8);
        expect(report.exact_duplicates.groups.map(group => group.ids)).toEqual([[a.id, b.id]]);
        expect(report.exact_duplicates.groups.flatMap(group => group.ids)).not.toContain(upper.id);
        expect(report.near_duplicates.pairs).toContainEqual(expect.objectContaining({ ids: [near1.id, near2.id], possible_conflict: true }));
        expect(report.near_duplicates.pairs.some(pair => pair.ids.includes(replaced.id))).toBe(false);
        expect(report.likely_secrets.notes).toEqual([{ id: 9, project: '', kinds: ['password or credential'], fields: ['text'] }]);
        expect(JSON.stringify(report)).not.toContain('Hunter2');

        const personal = await cleanupReport(db, { scope: 'personal' });
        expect(personal.scanned).toBe(1);
        expect(personal.exact_duplicates.total).toBe(0);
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
        // biome-ignore lint/suspicious/noTemplateCurlyInString: a literal ${...} placeholder is the input under test.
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

describe('recall returns only strong matches', () => {
    async function seed() {
        const db = setup();
        const deploy = await save(db, work, { topic: 'Staging deployment', text: 'Use wrangler deploy for staging from the infra directory.' });
        await save(db, work, { topic: 'GitHub OAuth', text: 'Sign-in checks a numeric GitHub user id against an allowlist.' });
        await save(db, work, { topic: 'Editor', text: 'Use helix with the default keymap.' });
        await save(db, work, { topic: 'Review style', text: 'Keep review comments short and concrete.' });
        return { db, deploy };
    }

    it('returns nothing, and counts what it left out, when a note shares only a minor part of the query', async () => {
        const { db, deploy } = await seed();
        // "deployment" is in one note, but the words that name the subject are in none.
        const miss = await search(db, { query: 'kubernetes ingress deployment' });
        expect(miss).toEqual({ notes: [], withheld: 1 });
        expect(ids(await recallNotes(db, { query: 'kubernetes ingress deployment', include_weak: true }))).toEqual([deploy.id]);

        expect(await search(db, { query: 'sourdough starter hydration' })).toEqual({ notes: [], withheld: 0 });
        expect(ids(await recallNotes(db, { query: 'staging deployment' }))).toEqual([deploy.id]);
    });

    it('ignores function words, so a question matches on its subject alone', async () => {
        const { db, deploy } = await seed();
        expect(ids(await recallNotes(db, { query: 'how do we do the staging deployment' }))).toEqual([deploy.id]);
        // "for" and "the" are in several notes; counted as query words they would turn up as weak matches.
        expect(await search(db, { query: 'what is the plan for kubernetes' })).toEqual({ notes: [], withheld: 0 });
    });

    it('returns compact previews: no tags or author, and kind, scope, and truncated only when they say something', async () => {
        const db = setup();
        const plain = await save(db, work, { topic: 'Plain', text: 'zebra crossing rule', project: 'alpha', tags: ['x'], source: 'https://example.com/t/1' });
        const decision = await save(db, work, { topic: 'Choice', text: 'zebra print rejected', kind: 'decision', decided_on: '2026-03-04', scope: 'personal' });

        const [first, second] = (await recallNotes(db, { query: 'zebra', scope: 'all', limit: 10 })).sort((a, b) => a.id - b.id);
        expect(first).toEqual({ id: plain.id, topic: 'Plain', project: 'alpha', date: plain.created_at.slice(0, 10), excerpt: 'zebra crossing rule' });
        expect(second).toEqual({ id: decision.id, topic: 'Choice', project: '', date: '2026-03-04', excerpt: 'zebra print rejected', kind: 'decision', scope: 'personal' });
        expect((await getNote(db, plain.id))?.tags).toEqual(['x']);
    });
});

describe('kinds', () => {
    it('requires a kind and accepts state', async () => {
        const db = setup();
        await expect(rememberNote(db, work, { topic: 'x', text: 'y' })).rejects.toThrow(/kind must be one of: decision, preference, state, note, log/);
        expect((await rememberNote(db, work, { topic: 'x', text: 'y', kind: 'state' })).kind).toBe('state');
    });

    it('flags a state or log note for checking once it is more than 30 days old, and never a decision', async () => {
        const db = setup();
        const state = await save(db, work, { topic: 'Rollout', text: 'quokka rollout is paused at ten percent', kind: 'state' });
        const log = await save(db, work, { topic: 'Rollout log', text: 'quokka rollout started', kind: 'log' });
        const decision = await save(db, work, { topic: 'Rollout rule', text: 'quokka rollout needs two approvals', kind: 'decision' });
        const saved = Date.parse(state.created_at);
        const at = (days: number) => new Date(saved + days * DAY);

        expect((await getNote(db, state.id, at(30.5)))?.caution).toBeUndefined();
        expect((await getNote(db, state.id, at(31.5)))?.caution).toMatch(/^31 days old/);
        // Half a day past the boundary: the log note is saved a moment after the state note that `at` counts from.
        expect((await getNote(db, log.id, at(45.5)))?.caution).toMatch(/^45 days old/);
        expect((await getNote(db, decision.id, at(400)))?.caution).toBeUndefined();

        const recalled = await recallNotes(db, { query: 'quokka rollout' }, { now: at(45) });
        expect(recalled.filter(note => note.caution).map(note => note.id).sort()).toEqual([state.id, log.id].sort());
        const listed = (await listNotes(db, {}, at(45))).notes;
        expect(listed.find(note => note.id === state.id)?.caution).toMatch(/^45 days old/);
    });
});

describe('linking a replacement after the fact', () => {
    it('marks the older note superseded and leaves it out of recall', async () => {
        const db = setup();
        const old = await save(db, work, { topic: 'Compute', text: 'Jobs run on the lemur cluster.' });
        const current = await save(db, work, { topic: 'Compute', text: 'Jobs run on the lemur cluster in the new region.' });
        expect(ids(await recallNotes(db, { query: 'lemur cluster' })).sort()).toEqual([old.id, current.id]);

        expect(await supersedeNote(db, current.id, old.id)).toEqual({ id: current.id, topic: 'Compute', supersedes: old.id });
        expect(ids(await recallNotes(db, { query: 'lemur cluster' }))).toEqual([current.id]);
        expect((await getNote(db, old.id))?.superseded_by).toBe(current.id);
    });

    it('refuses links that would loop, cross scopes, or fork a decision', async () => {
        const db = setup();
        const a = await save(db, work, { topic: 'A', text: 'first' });
        const b = await save(db, work, { topic: 'B', text: 'second' });
        const c = await save(db, work, { topic: 'C', text: 'third' });
        const personal = await save(db, work, { topic: 'P', text: 'mine', scope: 'personal' });

        await expect(supersedeNote(db, a.id, b.id)).rejects.toBeInstanceOf(UserError); // the older note cannot replace the newer
        await expect(supersedeNote(db, a.id, a.id)).rejects.toBeInstanceOf(UserError);
        await expect(supersedeNote(db, personal.id, a.id)).rejects.toBeInstanceOf(UserError);
        await supersedeNote(db, b.id, a.id);
        await expect(supersedeNote(db, c.id, a.id)).rejects.toThrow(/already has an active replacement/);
        await expect(supersedeNote(db, b.id, a.id)).rejects.toBeInstanceOf(UserError); // b already replaces a note
        await forgetNote(db, a.id);
        await expect(supersedeNote(db, c.id, a.id)).rejects.toBeInstanceOf(UserError);
        expect((await getNote(db, c.id))?.supersedes).toBeUndefined();
    });
});

describe('semantic recall', () => {
    async function seed() {
        const db = setup();
        const storage = await save(db, work, { topic: 'Self-hosted provider storage', text: 'Check the host volume before deleting snapshots.' });
        const deploy = await save(db, work, { topic: 'Release', text: 'The deployment runs nightly.' });
        await embedNote(db, fakeEmbed, deploy); // also embeds `storage`, which has no vector yet
        return { db, storage, deploy };
    }

    it('finds a note that shares no word with the query, and falls back to keywords when the model fails', async () => {
        const { db, storage } = await seed();
        expect(await recallNotes(db, { query: 'disk space' })).toEqual([]);
        expect(ids(await recallNotes(db, { query: 'disk space' }, { embed: fakeEmbed }))).toEqual([storage.id]);

        expect(await recallNotes(db, { query: 'disk space' }, { embed: failingEmbed })).toEqual([]);
        expect(ids(await recallNotes(db, { query: 'host snapshots' }, { embed: failingEmbed }))).toEqual([storage.id]);
    });

    it('puts a note that matches by words and by meaning ahead of one that matches by words alone', async () => {
        const { db, storage } = await seed();
        const other = await save(db, work, { topic: 'Snapshots', text: 'Host snapshots are taken hourly by the scheduler.' });
        await embedNote(db, fakeEmbed, other);
        expect(ids(await recallNotes(db, { query: 'host snapshots disk' }, { embed: fakeEmbed }))[0]).toBe(storage.id);
    });

    it('applies scope and forget to semantic matches', async () => {
        const { db, storage } = await seed();
        const personal = await save(db, work, { topic: 'Laptop', text: 'Laptop disk is nearly full.', scope: 'personal' });
        await embedNote(db, fakeEmbed, personal);
        expect(ids(await recallNotes(db, { query: 'storage space' }, { embed: fakeEmbed }))).toEqual([storage.id]);
        await forgetNote(db, storage.id);
        expect(await recallNotes(db, { query: 'storage space' }, { embed: fakeEmbed })).toEqual([]);
    });

    it('keeps cosine similarity through the stored encoding', () => {
        const a = [0.9, -0.2, 0.05, 0.4];
        const b = [0.1, 0.7, -0.6, 0.2];
        const cosine = (x: number[], y: number[]) => x.reduce((sum, value, i) => sum + value * y[i]!, 0) / (Math.hypot(...x) * Math.hypot(...y));
        expect(similarityTo(a)(encodeVector(b))).toBeCloseTo(cosine(a, b), 2);
        expect(similarityTo(a)(encodeVector(a))).toBeCloseTo(1, 3);
        expect(similarityTo(a)(encodeVector([1, 2]))).toBe(0);
    });
});

describe('similar notes at save time', () => {
    it('reports close existing notes by meaning, leaving out the note it replaces and other scopes', async () => {
        const db = setup();
        const first = await save(db, work, { topic: 'Disk', text: 'The storage volume fills up weekly.' });
        const replaced = await save(db, work, { topic: 'Disk cleanup', text: 'Free disk space by hand.' });
        const personal = await save(db, work, { topic: 'Disk', text: 'My laptop disk is full.', scope: 'personal' });
        await save(db, work, { topic: 'Editor', text: 'Use helix.' });
        const fresh = await save(db, work, { topic: 'Disk cleanup', text: 'Free disk space with the nightly job.', supersedes: replaced.id });

        const similar = await similarNotes(db, fresh, await embedNote(db, fakeEmbed, fresh));
        expect(similar).toEqual([{ id: first.id, topic: 'Disk', project: '', date: first.created_at.slice(0, 10) }]);
        expect(ids(similar)).not.toContain(personal.id);
    });

    it('without the model, reports notes that share most of the topic, and nothing for a one-word topic', async () => {
        const db = setup();
        const first = await save(db, work, { topic: 'Staging deploy command', text: 'wrangler deploy from infra.' });
        await save(db, work, { topic: 'Deploy', text: 'Production deploys need approval.' });
        const again = await save(db, work, { topic: 'Staging deploy command', text: 'Now run it through just.' });
        expect(ids(await similarNotes(db, again, null))).toEqual([first.id]);

        const oneWord = await save(db, work, { topic: 'Deploy', text: 'Deploys are frozen on Fridays.' });
        expect(await similarNotes(db, oneWord, null)).toEqual([]);
    });
});

describe('usage and the unused report', () => {
    it('counts uses and lists old notes nobody has used lately, oldest first, without changing anything', async () => {
        const db = setup();
        const raw = db as unknown as { prepare(sql: string): { bind(...v: unknown[]): { run(): Promise<unknown> } } };
        const now = new Date('2026-12-19T12:00:00Z');
        const daysAgo = (days: number) => new Date(now.getTime() - days * DAY).toISOString();
        const insert = (id: number, age: number) =>
            raw.prepare('INSERT INTO notes (id, topic, text, created_at) VALUES (?, ?, ?, ?)').bind(id, `Note ${id}`, `text of note ${id}`, daysAgo(age)).run();
        await insert(1, 200); // old, never used
        await insert(2, 150); // old, used long ago
        await insert(3, 120); // old, used recently
        await insert(4, 10); // young, never used
        await recordUse(db, [2], new Date(daysAgo(100)));
        await recordUse(db, [2, 3], new Date(daysAgo(95)));
        await recordUse(db, [3], new Date(daysAgo(5)));

        const report = await cleanupReport(db, {}, now);
        expect(report.unused).toEqual({
            total: 2,
            days: 90,
            notes: [
                { id: 1, project: '', topic: 'Note 1', date: daysAgo(200).slice(0, 10), uses: 0 },
                { id: 2, project: '', topic: 'Note 2', date: daysAgo(150).slice(0, 10), uses: 2 }
            ]
        });
        expect((await listNotes(db, {})).notes).toHaveLength(4);
    });
});

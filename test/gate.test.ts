import { afterEach, describe, expect, it, vi } from 'vitest';
import { type GateMode, SWEEP } from '../src/gate-config';
import { runSweep } from '../src/sweep';
import { connect } from './connect';
import { downJev, scriptedJev } from './jev';

afterEach(() => vi.restoreAllMocks());

/** The JSON lines the gate logged, by event name. */
function logged(event: string) {
    const lines = [...vi.mocked(console.log).mock.calls, ...vi.mocked(console.warn).mock.calls].map(call => JSON.parse(String(call[0])));
    return lines.filter(line => line.event === event);
}

function gated(script: Record<string, number | string>, mode: GateMode) {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const jev = scriptedJev({ worth_saving: 1, ...script });
    return { ...jev, ...connect({ gate: { jev: jev.jev, mode } }) };
}

const first = { topic: 'Deployment process', text: 'Deploy with wrangler deploy for every release rollout.', kind: 'note' };
const repeat = { topic: 'Release process', text: 'Each release rollout is a wrangler deploy.', kind: 'note' };

describe('the decision gate on remember', () => {
    it('in log-only mode records a duplicate with Jev\'s probabilities and still saves it', async () => {
        const { call, db, calls } = gated({ duplicate: 0.93, closest: '#1', worth_saving: 0.8 }, 'log-only');
        await call('remember', first);
        const saved = await call('remember', repeat);

        expect(saved.isError).toBeUndefined();
        expect(saved.structuredContent?.id).toBe(2);
        const [, duplicate] = logged('memory_gate');
        expect(duplicate).toMatchObject({
            tool: 'remember',
            mode: 'log-only',
            verdict: 'duplicate',
            action: 'block',
            refused: false,
            existing_ids: [1],
            probabilities: { duplicate: 0.93, worth_saving: 0.8, closest: { '#1': 1, none: 0 } }
        });
        // Jev saw the close note, and the candidate's vector was stored with the note, not computed twice.
        expect(calls[1]!.state.existing_memories.map(note => note.id)).toEqual([1]);
        const vectors = await db.prepare('SELECT note_id FROM note_vectors ORDER BY note_id').all();
        expect(vectors.results).toEqual([{ note_id: 1 }, { note_id: 2 }]);
    });

    it('in enforce mode refuses a duplicate, an update, and a note not worth saving, and lets a replacement through', async () => {
        const { call } = gated({ duplicate: 0.93, closest: '#1' }, 'enforce');
        await call('remember', first);

        const refused = await call('remember', repeat);
        expect(refused.isError).toBe(true);
        expect(refused.content[0]!.text).toMatch(/duplicates note 1.*Skip it/);
        expect((await call('list', {})).structuredContent?.notes).toHaveLength(1);

        // The caller already says what it replaces, so "duplicate" is not a reason to stop it.
        const replaced = await call('remember', { ...repeat, supersedes: 1 });
        expect(replaced.isError).toBeUndefined();
        expect(replaced.structuredContent?.supersedes).toBe(1);

        const update = gated({ update_existing: 0.9, closest: '#1', worth_saving: 0.9 }, 'enforce');
        await update.call('remember', first);
        expect((await update.call('remember', repeat)).content[0]!.text).toMatch(/updates note 1.*supersedes set to 1/);

        const trivia = gated({ worth_saving: 0.05 }, 'enforce');
        const rejected = await trivia.call('remember', first);
        expect(rejected.isError).toBe(true);
        expect(rejected.content[0]!.text).toMatch(/not saved because it is unlikely to be useful/);
    });

    it('fails open and logs when Jev is down or has no key, even in enforce mode', async () => {
        vi.spyOn(console, 'log').mockImplementation(() => {});
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const { call } = connect({ gate: { jev: downJev, mode: 'enforce' } });
        const saved = await call('remember', first);
        expect(saved.isError).toBeUndefined();
        expect(logged('memory_gate_fail_open')).toEqual([{ event: 'memory_gate_fail_open', tool: 'remember', mode: 'enforce', reason: 'Jev returned HTTP 503' }]);
    });

    it('never sends a note that looks like a secret to Jev', async () => {
        const { call, calls } = gated({}, 'log-only');
        const refused = await call('remember', { topic: 'Key', text: '-----BEGIN PRIVATE KEY-----', kind: 'note' });
        expect(refused.isError).toBe(true);
        expect(calls).toEqual([]);
    });
});

describe('the decision gate on supersede and forget', () => {
    it('refuses a supersede when the notes are not versions of one subject, in enforce mode only', async () => {
        const doubtful = gated({ replaces: 0.2 }, 'enforce');
        await doubtful.call('remember', first);
        await doubtful.call('remember', repeat);
        const refused = await doubtful.call('supersede', { id: 2, supersedes: 1 });
        expect(refused.isError).toBe(true);
        expect(refused.content[0]!.text).toMatch(/does not look like a newer version/);

        const logOnly = gated({ replaces: 0.2 }, 'log-only');
        await logOnly.call('remember', first);
        await logOnly.call('remember', repeat);
        expect((await logOnly.call('supersede', { id: 2, supersedes: 1 })).isError).toBeUndefined();
        expect(logged('memory_gate').at(-1)).toMatchObject({ tool: 'supersede', verdict: 'supersede_doubtful', refused: false, probabilities: { replaces: 0.2 } });
    });

    it('allows a forget only for a state note whose task has ended, at a much higher bar than a save', async () => {
        const { call, calls } = gated({ ended: 0.99 }, 'enforce');
        const state = (await call('remember', { topic: 'Rollout paused', text: 'The rollout is paused until Friday.', kind: 'state' })).structuredContent!.id;
        const decision = (await call('remember', { topic: 'Editor', text: 'Use helix.', kind: 'decision', decided_on: '2026-01-01' })).structuredContent!.id;

        // A decision is never stale because a task ended: the question is not even asked.
        const asked = calls.length;
        const kept = await call('forget', { id: decision });
        expect(kept.isError).toBe(true);
        expect(kept.content[0]!.text).toMatch(/not enough evidence/);
        expect(calls).toHaveLength(asked);

        expect((await call('forget', { id: state })).isError).toBeUndefined();

        const unsure = gated({ ended: 0.9 }, 'enforce');
        const maybe = (await unsure.call('remember', { topic: 'Rollout paused', text: 'The rollout is paused until Friday.', kind: 'state' })).structuredContent!.id;
        expect((await unsure.call('forget', { id: maybe })).isError).toBe(true);
    });

    it('asks for supersede instead of forget when a later note contradicts the note', async () => {
        const { call } = gated({ contradicted: 0.95, replacement: '#2', ended: 0.99 }, 'enforce');
        await call('remember', { topic: 'Rollout plan', text: 'The rollout starts Monday.', kind: 'state' });
        await call('remember', { topic: 'Rollout plan', text: 'The rollout moved to Tuesday.', kind: 'state' });
        const refused = await call('forget', { id: 1 });
        expect(refused.isError).toBe(true);
        expect(refused.content[0]!.text).toMatch(/contradicted by note 2.*supersede with id 2 and supersedes 1/);
    });

    it('lets a note that already has a replacement be forgotten without asking Jev', async () => {
        const { call, calls } = gated({}, 'enforce');
        await call('remember', first);
        await call('remember', { ...repeat, supersedes: 1 });
        const before = calls.length;
        expect((await call('forget', { id: 1 })).isError).toBeUndefined();
        expect(calls).toHaveLength(before);
    });
});

describe('the weekly dry-run sweep', () => {
    async function seed() {
        const store = connect();
        const { call, db } = store;
        const save = (topic: string, text: string, kind: string, extra = {}) => call('remember', { topic, text, kind, ...extra });
        await save('Disk migration', 'The disk volume migration is in progress, due 2026-03-01.', 'state');
        await save('Disk migration done', 'The storage volume migration finished.', 'note');
        await save('Editor choice', 'Use the helix editor.', 'decision', { decided_on: '2026-01-01' });
        await save('Billing freeze', 'The invoice payment freeze lasts until 2026-02-01.', 'state');
        await save('Misc', 'zzz', 'note');
        await db.prepare("UPDATE notes SET created_at = '2025-01-01T00:00:00.000Z' WHERE id = 5").run();
        await call('recall', { query: 'helix editor' });
        await store.settled();
        return store;
    }

    it('groups notes by stored embedding, reports what it would supersede or flag, and changes nothing', async () => {
        vi.spyOn(console, 'log').mockImplementation(() => {});
        const { db } = await seed();
        const snapshot = async () => JSON.stringify([(await db.prepare('SELECT * FROM notes').all()).results, (await db.prepare('SELECT * FROM note_usage').all()).results]);
        const before = await snapshot();
        const { jev, calls } = scriptedJev({ contra_1: 0.95, by_1: '#2', ended_1: 0.95, ended_3: 0.99, ended_4: 0.95 });

        const outcome = await runSweep(db, jev);

        expect(await snapshot()).toBe(before);
        // One request for the two disk notes, one batch of lone state notes; the decision and the plain note need none.
        expect(calls).toHaveLength(2);
        const related = calls.find(call => 'contra_1' in call.questions)!;
        expect(related.state.today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(related.state.memories.map(note => note.id)).toEqual([1, 2]);
        expect(related.state.memories.every(note => /^\d{4}-\d{2}-\d{2}$/.test(note.date))).toBe(true);
        const batch = calls.find(call => 'ended_4' in call.questions)!;
        expect(Object.keys(batch.questions)).toEqual(['ended_4']);
        expect(JSON.stringify(calls)).not.toContain('ended_3');

        const { report } = (await db.prepare('SELECT report FROM sweep_reports WHERE id = ?1').bind(outcome.id).first<{ report: string }>())!;
        expect(report).toMatch(/DRY RUN/);
        expect(report).toMatch(/Proposed supersedes \(1\)[\s\S]*#2 Disk migration done[^|]*\| #1 Disk migration \[state/);
        expect(report).toMatch(/Flagged for human review \(1\)\s+- #4 Billing freeze/);
        expect(report).toMatch(/Unused for 90\+ days[^\n]*\(1\)\s+- #5 Misc/);
        expect(outcome.summary).toMatch(/Would supersede 1, flag 1 for review/);
    });

    it('flags an ended task only on a state note, and does not propose a supersede it cannot make', async () => {
        vi.spyOn(console, 'log').mockImplementation(() => {});
        const { db } = await seed();
        // Note 2 already replaces another note, and a note can replace only one.
        await db.prepare("INSERT INTO notes (topic, text, kind, supersedes) VALUES ('Disk old', 'disk volume', 'note', NULL)").run();
        await db.prepare('UPDATE notes SET supersedes = 6 WHERE id = 2').run();
        const { jev } = scriptedJev({ contra_1: 0.95, by_1: '#2' });
        const outcome = await runSweep(db, jev);
        const { report } = (await db.prepare('SELECT report FROM sweep_reports WHERE id = ?1').bind(outcome.id).first<{ report: string }>())!;
        expect(report).toMatch(/Proposed supersedes \(0\)/);
        expect(report).toMatch(/note 2 already replaces note 6; check by hand/);
    });

    it('sends groups of at most groupSize notes and at most maxGroups requests, and records a failed request', async () => {
        vi.spyOn(console, 'log').mockImplementation(() => {});
        const { call, db } = connect();
        for (let i = 0; i < 30; i++) await call('remember', { topic: `Disk ${i}`, text: `disk volume number ${i}`, kind: 'note' });
        const { jev, calls } = scriptedJev();
        await runSweep(db, jev);
        expect(calls.length).toBeGreaterThan(1);
        expect(calls.length).toBeLessThanOrEqual(SWEEP.maxGroups);
        for (const { state } of calls) expect(state.memories.length).toBeLessThanOrEqual(SWEEP.groupSize);

        const outcome = await runSweep(db, downJev);
        const { report } = (await db.prepare('SELECT report FROM sweep_reports WHERE id = ?1').bind(outcome.id).first<{ report: string }>())!;
        expect(report).toMatch(/## Failures[\s\S]*Jev returned HTTP 503/);
        expect((await call('sweep_report', {})).content[0]!.text).toMatch(/Sweep report 2/);
    });
});

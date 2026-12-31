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

    it('saves a remember with supersedes only when Jev finds it really replaces that note', async () => {
        const doubtful = gated({ replaces: 0.89 }, 'enforce');
        await doubtful.call('remember', first);
        const refused = await doubtful.call('remember', { ...repeat, supersedes: 1 });
        expect(refused.isError).toBe(true);
        expect(refused.content[0]!.text).toMatch(/does not look like a newer version of note 1 \("Deployment process"\).*note 1 stays current.*without supersedes/);
        expect(doubtful.calls.at(-1)?.state).toMatchObject({ replaced: { id: 1, topic: 'Deployment process' }, replacement: { topic: 'Release process' } });
        const notes = (await doubtful.call('list', {})).structuredContent?.notes as { id: number; superseded_by?: number }[];
        expect(notes).toEqual([expect.objectContaining({ id: 1 })]);
        expect(notes[0]!.superseded_by).toBeUndefined();
        expect(logged('memory_gate').at(-1)).toMatchObject({ verdict: 'supersede_doubtful', refused: true, probabilities: { replaces: 0.89 }, existing_ids: [1] });

        vi.restoreAllMocks();
        const sure = gated({ replaces: 0.9 }, 'enforce');
        await sure.call('remember', first);
        const replaced = await sure.call('remember', { ...repeat, supersedes: 1 });
        expect(replaced.isError).toBeUndefined();
        expect(replaced.structuredContent?.supersedes).toBe(1);
    });

    it('still refuses a replacement that duplicates another current note', async () => {
        const { call } = gated({ duplicate: 0.93, closest: '#1', replaces: 1 }, 'enforce');
        await call('remember', first);
        await call('remember', { topic: 'Office plants', text: 'Water the ferns on Fridays.', kind: 'note' });
        const refused = await call('remember', { ...repeat, supersedes: 2 });
        expect(refused.isError).toBe(true);
        expect(refused.content[0]!.text).toMatch(/duplicates note 1 \("Deployment process"\)/);
    });

    it('refuses a duplicate in enforce mode and lets a useful standalone save through', async () => {
        const { call } = gated({ duplicate: 0.93, closest: '#1' }, 'enforce');
        // Nothing close yet: the first save is a useful standalone note and goes through.
        const saved = await call('remember', first);
        expect(saved.isError).toBeUndefined();
        expect(logged('memory_gate')[0]).toMatchObject({ verdict: 'save', action: 'allow', refused: false, existing_ids: [] });

        const refused = await call('remember', repeat);
        expect(refused.isError).toBe(true);
        expect(refused.content[0]!.text).toMatch(/duplicates note 1 \("Deployment process"\)\. Skip it.*supersedes set to 1/);
        // The refusal is logged with its message and probabilities, for a later review.
        expect(logged('memory_gate')[1]).toMatchObject({ verdict: 'duplicate', refused: true, probabilities: { duplicate: 0.93 }, message: refused.content[0]!.text });
        expect((await call('list', {})).structuredContent?.notes).toHaveLength(1);
    });

    it('treats worth_saving as advisory: a score under notWorthRejectBelow is logged and the note still saves', async () => {
        const { call } = gated({ worth_saving: 0.005 }, 'enforce');
        const saved = await call('remember', first);
        expect(saved.isError).toBeUndefined();
        expect(logged('memory_gate')[0]).toMatchObject({ verdict: 'not_worth', action: 'allow', refused: false, probabilities: { worth_saving: 0.005 } });
    });

    // Each cutoff is inclusive: P at the cutoff is refused, P just under it is not.
    it.each([
        ['duplicate', 0.3, 0.29, /duplicates note 1/],
        ['update_existing', 0.9, 0.89, /updates note 1.*supersedes set to 1/],
        ['makes_stale', 0.8, 0.79, /makes note 1.*out of date.*supersedes set to 1/]
    ] as const)('refuses on %s at %s and not at %s', async (question, cutoff, under, message) => {
        const refusing = gated({ [question]: cutoff, closest: '#1' }, 'enforce');
        await refusing.call('remember', first);
        const refused = await refusing.call('remember', repeat);
        expect(refused.isError).toBe(true);
        expect(refused.content[0]!.text).toMatch(message);

        const passing = gated({ [question]: under, closest: '#1' }, 'enforce');
        await passing.call('remember', first);
        expect((await passing.call('remember', repeat)).isError).toBeUndefined();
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
        expect(refused.content[0]!.text).toMatch(/does not look like a newer version of note 1.*leave both notes as they are.*supersede again with id 2/);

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

    it('refuses a supersede under replacesMin 0.90 and allows it at 0.90', async () => {
        for (const [replaces, refused] of [[0.89, true], [0.9, false]] as const) {
            const { call } = gated({ replaces }, 'enforce');
            await call('remember', first);
            await call('remember', repeat);
            expect((await call('supersede', { id: 2, supersedes: 1 })).isError === true).toBe(refused);
        }
    });

    it('forgets only at ended 0.97 or more, and only a state note', async () => {
        for (const [ended, refused] of [[0.96, true], [0.97, false]] as const) {
            const { call } = gated({ ended }, 'enforce');
            const id = (await call('remember', { topic: 'Rollout paused', text: 'The rollout is paused until Friday.', kind: 'state' })).structuredContent!.id;
            const result = await call('forget', { id });
            expect(result.isError === true).toBe(refused);
            if (refused) expect(result.content[0]!.text).toMatch(/Skip the forget and leave the note as it is.*supersede with that note's id and supersedes 1/);
        }
        // Not asked, so not allowed, however sure Jev would be.
        const { call } = gated({ ended: 1 }, 'enforce');
        const note = (await call('remember', { topic: 'Pilot', text: 'We ran a pilot of the new queue.', kind: 'note' })).structuredContent!.id;
        expect((await call('forget', { id: note })).isError).toBe(true);
    });

    it('lets a note that already has a replacement be forgotten without asking Jev', async () => {
        const { call, calls } = gated({ replaces: 1 }, 'enforce');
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

    it('asks about contradiction by saved_at, with a full ISO time on every note, so same-day notes can be ordered', async () => {
        vi.spyOn(console, 'log').mockImplementation(() => {});
        const { db } = await seed();
        // Notes 1 and 2 were saved the same day; 1 is missing a usable timestamp and 2 has a space-separated one.
        await db.prepare("UPDATE notes SET created_at = '2026-03-01 09:30:00' WHERE id = 1").run();
        await db.prepare("UPDATE notes SET created_at = '2026-03-01T17:45:10.250Z' WHERE id = 2").run();
        await db.prepare("UPDATE notes SET created_at = 'garbage' WHERE id = 4").run();
        const { jev, calls } = scriptedJev();
        await runSweep(db, jev);

        const related = calls.find(call => 'contra_1' in call.questions)!;
        expect(related.state.memories.map(note => [note.id, note.saved_at])).toEqual([
            [1, '2026-03-01T09:30:00.000Z'],
            [2, '2026-03-01T17:45:10.250Z']
        ]);
        expect(related.questions.contra_1).toEqual({
            type: 'noul',
            instructions: "Does any memory in `memories` whose `saved_at` is later than memory #1's `saved_at` contradict or replace memory #1, so that #1 is no longer true?"
        });
        // Every note sent to Jev has a valid time, even the one whose created_at could not be read (it falls back to midnight of its date).
        const sent = calls.flatMap(call => call.state.memories);
        expect(sent.every(note => !Number.isNaN(Date.parse(note.saved_at)) && note.saved_at.endsWith('Z'))).toBe(true);
        expect(sent.find(note => note.id === 4)!.saved_at).toBe('1970-01-01T00:00:00.000Z');
        expect(JSON.stringify(calls)).not.toContain('Memories with an earlier or equal date');
    });

    it('proposes a supersede for review at P 0.40 with its replacement evidence, and not at 0.39', async () => {
        vi.spyOn(console, 'log').mockImplementation(() => {});
        const { db } = await seed();
        const snapshot = async () => JSON.stringify((await db.prepare('SELECT * FROM notes').all()).results);
        const before = await snapshot();

        const low = await runSweep(db, scriptedJev({ contra_1: 0.39, by_1: '#2' }).jev);
        expect(low.summary).toMatch(/Would supersede 0/);

        const outcome = await runSweep(db, scriptedJev({ contra_1: 0.4, by_1: '#2' }).jev);
        const { report } = (await db.prepare('SELECT report FROM sweep_reports WHERE id = ?1').bind(outcome.id).first<{ report: string }>())!;
        expect(report).toMatch(/supersede ≥ 0\.4,.*for review only: the sweep supersedes and forgets nothing/);
        expect(report).toMatch(/\| #2 Disk migration done[^|]*\| #1 Disk migration \[state[^|]*\| contradicted \| 0\.40 \| 0\.00 \| 1\.00 \|/);
        // Nothing was superseded or forgotten.
        expect(await snapshot()).toBe(before);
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

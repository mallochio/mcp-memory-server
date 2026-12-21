import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import type { Jev } from '../src/jev';
import { latestSweepReport, runSweep } from '../src/sweep';
import { EMBEDDING_MODEL } from '../src/vectors';
import { connect } from './connect';
import { scriptedJev } from './jev';

const now = new Date('2026-12-01T00:00:00Z');
const duplicate = { dup_1: 0.95, by_1: '#2', confirm: 0.99, risk: 0.01 };
const replacement = { contra_1: 0.97, by_1: '#2', confirm: 1 };
const completion = { ended_1: 0.99, by_1: '#2', confirm: 1 };
const undo = readFileSync('undo-sweep.sql', 'utf8');

async function seed(kind = 'note', newer = 'Use disk A.', count = 1) {
    const store = connect();
    const { db } = store;
    for (let i = 0; i < count; i++) {
        await db.prepare(`INSERT INTO notes(topic, text, kind, project, created_at) VALUES
            ('Disk', ?1, ?2, ?3, '2026-11-01T01:00:00.000Z'), ('Disk', ?4, 'note', ?3, '2026-11-01T02:00:00.000Z')`)
            .bind(kind === 'state' ? 'Disk migration is ongoing.' : 'Use disk A.', kind, `project-${i}`, newer).run();
    }
    await db.prepare("INSERT INTO note_vectors SELECT id, ?1, 'fw==' FROM notes").bind(EMBEDDING_MODEL).run();
    const snapshot = async () => (await db.prepare('SELECT * FROM notes ORDER BY id').all()).results;
    const sweep = async (jev: Jev, mode = 'apply') => {
        await runSweep(db, jev, now, mode);
        return (await latestSweepReport(db))!.report;
    };
    return { ...store, snapshot, sweep };
}

it('previews without mutation, links a confirmed duplicate once, and respects an audited undo', async () => {
    const { db, sweep, snapshot, call } = await seed();
    const before = await snapshot();
    const { jev } = scriptedJev(duplicate);
    expect(await sweep(jev, 'unknown')).toContain('Would apply (1)');
    expect(await snapshot()).toEqual(before);
    expect(await sweep(jev)).toMatch(/Applied \(1\)[\s\S]*duplicate evidenced by #2.*confirmation 0.99/);
    expect((await call('get', { id: 1 })).structuredContent?.note).toMatchObject({ superseded_by: 2 });
    expect(await sweep(jev)).toContain('Applied (0)');
    const unlink = (report: number) => db.prepare(undo).bind(report, 1, 2).first();
    expect(await unlink(1)).toBeNull();
    expect(await unlink(2)).toEqual({ id: 2 });
    expect(await unlink(2)).toBeNull();
    expect(await sweep(jev)).toContain('Applied (0)');
    expect(await snapshot()).toEqual(before);
});

it('requires explicit replacement and keeps the original readable', async () => {
    const { sweep, snapshot } = await seed('decision', 'Use disk B. This supersedes the disk A decision.');
    expect(await sweep(scriptedJev(replacement).jev)).toContain('replaced evidenced by #2');
    expect(await snapshot()).toMatchObject([{ text: 'Use disk A.', deleted_at: null }, { supersedes: 1 }]);
});

it('archives only completed state, reports the evidence, and honors restore on rerun', async () => {
    const { sweep, snapshot, call } = await seed('state', 'Disk migration completed.');
    const before = await snapshot();
    const { jev } = scriptedJev(completion);
    await sweep(jev);
    expect((await call('sweep_report', {})).structuredContent?.report).toMatch(/Archive #1.*#2.*restore/);
    expect(await snapshot()).toMatchObject([{ deleted_at: now.toISOString() }, { supersedes: null }]);
    expect((await call('restore', { id: 1 })).isError).toBeUndefined();
    expect(await sweep(jev)).toContain('Applied (0)');
    expect(await snapshot()).toEqual(before);
});

it.each([
    ['review cutoff', { ...replacement, contra_1: 0.4 }], ['weak duplicate', { ...duplicate, dup_1: 0.949 }],
    ['partial', { ...replacement, confirm: 0.98 }], ['risk', { ...duplicate, risk: 0.011 }],
    ['contradictory', { ...duplicate, contra_1: 0.8 }], ['missing target', { ...duplicate, by_1: 'none' }],
    ['reverse', { dup_2: 1, by_2: '#1', confirm: 1 }], ['malformed', { ...duplicate, confirm: 1.1 }],
    ['weak replacement', { ...replacement, contra_1: 0.969 }], ['no positive confirmation', { ...duplicate, confirm: 0 }]
] as const)('leaves %s for review', async (_, script) => {
    const { sweep, snapshot } = await seed('note', 'Disk B replaces A.');
    const before = await snapshot();
    expect(await sweep(scriptedJev(script).jev)).toContain('Applied (0)');
    expect(await snapshot()).toEqual(before);
});

it.each([
    ['state', 'Deadline was yesterday.', completion], ['decision', 'Disk migration completed.', completion],
    ['state', 'Migration not completed.', completion], ['state', 'Migration should be finished tomorrow.', completion],
    ['decision', 'Disk B replaces A only for one node.', replacement],
    ['state', 'Disk migration completed.', { ...completion, ended_1: 0.989 }], ['note', 'Use disk B.', replacement],
    ['state', 'Disk migration completed.', { ...completion, by_1: 'none' }]
] as const)('leaves %s untouched without both strong evidence and applicable wording (%s)', async (kind, newer, script) => {
    const { sweep, snapshot } = await seed(kind, newer);
    const before = await snapshot();
    await sweep(scriptedJev(script).jev);
    expect(await snapshot()).toEqual(before);
});

it.each(["project='other'", "scope='personal', owner_id=10", "created_at='2026-10-01T01:00:00.000Z'", 'supersedes=1', "text=printf('%1300s','a')"])(
    'blocks unsafe endpoint: %s', async change => {
        const { db, sweep, snapshot } = await seed();
        await db.prepare(`UPDATE notes SET ${change} WHERE id=2`).run();
        const before = await snapshot();
        const { jev, calls } = scriptedJev(duplicate);
        await sweep(jev);
        if (change.includes('personal')) expect(calls).toHaveLength(0);
        expect(await snapshot()).toEqual(before);
    });

it('rejects competing replacements and prevents chains and cycles', async () => {
    const { db, sweep, snapshot } = await seed('note', 'Use disk A.', 2);
    await db.prepare("UPDATE notes SET project='same'").run();
    const before = await snapshot();
    expect(await sweep(scriptedJev({ ...duplicate, dup_3: 1, by_3: '#2' }).jev)).toContain('competing evidence');
    await sweep(scriptedJev({ ...duplicate, dup_2: 1, by_2: '#3', dup_3: 1, by_3: '#1' }).jev);
    expect(await snapshot()).toEqual(before);
});

it('separates target confidence from probability and rejects malformed group answers', async () => {
    const { sweep, snapshot } = await seed();
    const before = await snapshot();
    const { jev } = scriptedJev(duplicate);
    for (const confidence of [0.97, Number.NaN]) {
        const report = await sweep(async (state, questions) => {
            const result = await jev(state, questions);
            const answer = result.answers.by_1;
            if (answer?.type === 'choice') answer.confidence = confidence;
            return result;
        });
        expect(report).toContain(Number.isNaN(confidence) ? 'Invalid Jev answer' : 'Proposed supersedes (1)');
    }
    expect(await snapshot()).toEqual(before);
});

it('never archives an unused state on age or a deadline alone', async () => {
    const { db, snapshot, sweep } = await seed('state');
    await db.prepare("UPDATE notes SET created_at='2025-01-01T00:00:00.000Z' WHERE id=1").run();
    const before = await snapshot();
    expect(await sweep(scriptedJev().jev)).toContain('never acted on (1)');
    await sweep(scriptedJev({ ended_1: 1, confirm: 1 }).jev);
    expect(await snapshot()).toEqual(before);
});

it('cancels the entire batch if evidence changes after scoring', async () => {
    const { db, sweep, snapshot } = await seed('note', 'Use disk A.', 2);
    const { jev } = scriptedJev({ ...duplicate, dup_3: 1, by_3: '#4' });
    const report = await sweep(async (state, questions) => {
        if (questions.confirm) await db.prepare("UPDATE notes SET text='Changed' WHERE id=2").run();
        return jev(state, questions);
    });
    expect(report).toContain('Notes changed');
    expect((await snapshot()).every(row => row.supersedes === null)).toBe(true);
});

it('discards an earlier confirmation on Jev failure and rolls back an audit on SQL failure', async () => {
    const { db, sweep, snapshot } = await seed('note', 'Use disk A.', 2);
    const before = await snapshot();
    const { jev } = scriptedJev({ ...duplicate, dup_3: 1, by_3: '#4' });
    let checked = 0;
    expect(await sweep(async (state, questions) => {
        if (questions.confirm && ++checked === 2) throw new Error('timeout');
        return jev(state, questions);
    })).toContain('confirmation failed');
    expect(await snapshot()).toEqual(before);
    await db.prepare("CREATE TRIGGER fail BEFORE UPDATE ON notes WHEN NEW.id=2 BEGIN SELECT RAISE(ABORT,'blocked'); END").run();
    await expect(sweep(jev)).rejects.toThrow('blocked');
    expect((await latestSweepReport(db))!.id).toBe(1);
    expect(await snapshot()).toEqual(before);
});

it('caps disjoint changes at three and leaves the rest for review', async () => {
    const { sweep, snapshot } = await seed('note', 'Use disk A.', 4);
    const report = await sweep(scriptedJev({ ...duplicate, dup_3: 1, by_3: '#4', dup_5: 1, by_5: '#6', dup_7: 1, by_7: '#8' }).jev);
    expect(report).toMatch(/Applied \(3\)[\s\S]*Proposed supersedes \(1\)/);
    expect((await snapshot()).filter(row => row.supersedes)).toHaveLength(3);
});

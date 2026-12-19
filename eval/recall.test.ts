/**
 * `just eval`: how well recall finds the right note, and how often it returns nothing for a
 * question memory cannot answer. It prints a report and asserts nothing, because the numbers are
 * for choosing the thresholds in src/rank.ts, not for gating a push.
 *
 * It reads eval/fixtures.json, which is invented. To measure a real store, point EVAL_FIXTURES at
 * a private file of the same shape and keep that file out of the repository.
 *
 * With CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN set it also measures semantic recall, using
 * the production embedding model over Cloudflare's REST API (a few hundred short texts, well
 * inside the Workers AI free daily allocation). Without them it measures keyword recall only.
 */

import { readFileSync } from 'node:fs';
import { it } from 'vitest';
import { type RememberInput, rememberNote } from '../src/notes';
import { TUNING, type Tuning } from '../src/rank';
import { recallNotes } from '../src/search';
import { EMBEDDING_MODEL, type Embed, embedNote } from '../src/vectors';
import { createTestDb } from '../test/db';

interface Fixtures {
    notes: RememberInput[];
    /** A question and the positions in `notes` of the notes that answer it, best first. */
    answerable: [string, number[]][];
    /** Questions with no answer in `notes`. */
    absent: string[];
}

const fixtures: Fixtures = JSON.parse(readFileSync(process.env.EVAL_FIXTURES ?? new URL('./fixtures.json', import.meta.url), 'utf8'));
const account = process.env.CLOUDFLARE_ACCOUNT_ID;
const token = process.env.CLOUDFLARE_API_TOKEN;

const cache = new Map<string, number[]>();

/** The production model over REST, 50 texts a call, remembering what it has already embedded. */
const workersAi: Embed = async texts => {
    const missing = [...new Set(texts.filter(text => !cache.has(text)))];
    for (let start = 0; start < missing.length; start += 50) {
        const batch = missing.slice(start, start + 50);
        const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${EMBEDDING_MODEL}`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: batch })
        });
        const body = (await response.json()) as { success: boolean; result?: { data: number[][] }; errors?: unknown };
        if (!body.success || !body.result) throw new Error(`Workers AI: ${JSON.stringify(body.errors)}`);
        for (const [index, text] of batch.entries()) cache.set(text, body.result.data[index]!);
    }
    return texts.map(text => cache.get(text)!);
};

async function load(embed: Embed | undefined) {
    const db = createTestDb() as unknown as D1Database;
    const ids: number[] = [];
    for (const input of fixtures.notes) {
        const note = await rememberNote(db, { githubId: 1, login: 'eval', app: 'eval' }, input);
        ids.push(note.id);
        await embedNote(db, embed, note);
    }
    return { db, ids };
}

interface Score {
    first: number;
    top5: number;
    perQuery: number;
    precision: number;
    absentNotes: number;
    absentEmpty: number;
}

async function score(db: D1Database, ids: number[], embed: Embed | undefined, tuning: Tuning): Promise<Score> {
    let first = 0;
    let top5 = 0;
    let returned = 0;
    let relevant = 0;
    for (const [query, answers] of fixtures.answerable) {
        const wanted = new Set(answers.map(position => ids[position]));
        const { notes } = await recallNotes(db, { query, scope: 'all' }, { embed, tuning });
        const rank = notes.findIndex(note => wanted.has(note.id));
        if (rank === 0) first++;
        if (rank >= 0) top5++;
        returned += notes.length;
        relevant += notes.filter(note => wanted.has(note.id)).length;
    }
    let absentNotes = 0;
    let absentEmpty = 0;
    for (const query of fixtures.absent) {
        const { notes } = await recallNotes(db, { query, scope: 'all' }, { embed, tuning });
        absentNotes += notes.length;
        if (!notes.length) absentEmpty++;
    }
    return { first, top5, perQuery: returned / fixtures.answerable.length, precision: returned ? relevant / returned : 0, absentNotes, absentEmpty };
}

function line(label: string, result: Score): string {
    const asked = fixtures.answerable.length;
    return `${label.padEnd(34)} first ${String(result.first).padStart(3)}/${asked}  top 5 ${String(result.top5).padStart(3)}/${asked}  notes/query ${result.perQuery.toFixed(1)}  relevant ${(100 * result.precision).toFixed(0).padStart(3)}%  |  absent: ${result.absentNotes} notes returned, ${result.absentEmpty}/${fixtures.absent.length} empty`;
}

it('reports recall quality', { timeout: 120_000 }, async () => {
    const report = [`${fixtures.notes.length} notes, ${fixtures.answerable.length} answerable questions, ${fixtures.absent.length} absent questions`, ''];
    const everything: Tuning = { ...TUNING, minCoverage: 0, relativeCoverage: 0 };

    const keywords = await load(undefined);
    report.push(line('keywords, no cutoff', await score(keywords.db, keywords.ids, undefined, everything)));
    report.push(line('keywords, shipped cutoffs', await score(keywords.db, keywords.ids, undefined, TUNING)));
    for (const minCoverage of [0.3, 0.5, 0.6]) {
        report.push(line(`  minCoverage ${minCoverage}`, await score(keywords.db, keywords.ids, undefined, { ...TUNING, minCoverage })));
    }

    if (account && token) {
        const hybrid = await load(workersAi);
        report.push('', line('keywords + embeddings, shipped', await score(hybrid.db, hybrid.ids, workersAi, TUNING)));
        for (const minSimilarity of [0.58, 0.66, 0.7]) {
            report.push(line(`  minSimilarity ${minSimilarity}`, await score(hybrid.db, hybrid.ids, workersAi, { ...TUNING, minSimilarity })));
        }
    } else {
        report.push('', 'Semantic recall not measured: set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN to include it.');
    }
    process.stdout.write(`\n${report.join('\n')}\n\n`);
});

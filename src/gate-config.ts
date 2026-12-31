/**
 * Every tunable of the Jev decision gate and the weekly sweep lives in this file.
 *
 * The thresholds come from the Jev evaluation (https://ampcode.com/threads/T-01a29751-b6d2-761b-9e3e-c2aaefb49536),
 * a replay of 181 labelled notes. They were tuned on those same cases and the replay supplied the
 * close notes, so it did not test live retrieval: review the logged verdicts before loosening anything.
 *
 * When a note counts as stale. A note is stale only with evidence:
 *   1. a later note contradicts or replaces it,
 *   2. the task or deadline it describes has ended (only for notes whose kind is in `endedKinds`:
 *      a decision about a finished pilot is still a valid record),
 *   3. it duplicates another note,
 *   4. it has not been used for a long time. That is grounds for REVIEW only, never for forgetting.
 * Prefer supersede over forget. The forget threshold is much stricter than every save threshold.
 */

/**
 * "log-only": the gate records Jev's verdict and probabilities and the write goes ahead as normal.
 * "enforce": the gate refuses a write it would have stopped, with a message telling the agent to
 * skip it or supersede note N. Set with the MEMORY_GATE_MODE variable in wrangler.jsonc; anything
 * but "enforce" means log-only. Production runs "enforce": a missed memory costs less than clutter.
 */
export type GateMode = 'log-only' | 'enforce';

export const gateMode = (value: unknown): GateMode => (value === 'enforce' ? 'enforce' : 'log-only');

export const JEV = {
    /** TypeSafe's Jev through the OpenCode Go key (Worker secret OPENCODE_GO_API_KEY). Docs: https://opencode.ai/docs/console/go */
    endpoint: 'https://opencode.ai/inference/go/systemone/v1/systemone',
    /**
     * Every threshold below was tuned on jev-1.16, so the gate stays on it. Changing the model means
     * re-running the evaluation first.
     */
    model: 'jev-1.16',
    /** jev-1.16 is half price through 31 Dec 2026 UTC and list price after. */
    discountUntil: '2027-01-01T00:00:00Z',
    /** USD per million input tokens (output is free). Used only when the response carries no list cost. */
    pricePerMTok: { discounted: { 'jev-1.16': 0.021, 'jev-1.14': 0.042 }, regular: { 'jev-1.16': 0.042, 'jev-1.14': 0.042 } } as Record<
        'discounted' | 'regular',
        Record<string, number>
    >,
    /** A write waits at most this long for Jev, then goes ahead (fail open). */
    timeoutMs: 10_000
};

export const GATE = {
    /** How many close notes to show Jev with a candidate. */
    neighbours: 5,
    /** Characters of each existing note sent to Jev. */
    maxCharsPerNote: 1_200,
    /** Characters of the candidate sent to Jev. */
    maxCharsCandidate: 3_000,
    remember: {
        /** P(duplicate) at or above this: refuse, tell the agent to skip. At the old 0.85 it caught 0 of 4 duplicates. */
        duplicateBlock: 0.30,
        /** P(update of an existing note) at or above this: refuse, tell the agent to supersede. */
        updateBlock: 0.90,
        /** P(makes an existing note stale) at or above this: refuse, tell the agent to supersede. */
        makesStaleBlock: 0.8,
        /**
         * P(worth saving) at or below this is logged as "not_worth" and ADVISORY ONLY: the write still
         * goes ahead, because at 0.15 the score rejected 10 of 50 useful notes and the evaluation had no
         * sample of routine writes to show what it catches. Only the other checks can refuse a save.
         */
        notWorthRejectBelow: 0.01
    },
    supersede: {
        /**
         * P(the new note really replaces the old one) below this: refuse, and the old note stays current.
         * Asked by supersede and by remember with supersedes. Replaying the 261 replacements saved from
         * 24 to 31 Dec 2026: 0.60 refused 1 (a wrong one), 0.90 refuses 6, most of which replaced a note on
         * another subject. A note wrongly left current costs less than one wrongly hidden.
         */
        replacesMin: 0.9
    },
    forget: {
        /** P(the task or deadline has ended) needed to allow a forget. Far stricter than any save threshold. */
        evidenceMin: 0.97,
        /** Only these kinds can be forgotten because their task has ended (criterion 2). */
        endedKinds: ['state'] as string[],
        /** P(contradicted by a later note) or P(duplicate) at or above this: refuse and ask for supersede instead. Not retuned: the evaluation's 0.40 applies to the sweep wording, which this question does not use. */
        supersedeInsteadMin: 0.85
    }
};

export const SWEEP = {
    /** Which notes the sweep covers. Personal notes are never sent to Jev by the sweep. */
    scope: 'shared' as 'shared' | 'personal',
    /** Notes per Jev request, 10 to 20. Jev takes about 64k tokens but answers better on short evidence. */
    groupSize: 12,
    /** Cosine similarity of the stored embeddings at which a note joins a seed note's group. */
    minSimilarity: 0.55,
    maxCharsPerNote: 1_200,
    /**
     * Safety cap on Jev requests per sweep. The Workers Free plan allows 50 subrequests per
     * invocation, and a sweep makes a few D1 calls besides the Jev ones.
     */
    maxGroups: 38,
    /** How many Jev requests run at once. */
    concurrency: 3,
    /** Ask the group-level "which note is most out of date" question. Logged as corroboration, never decisive. */
    useScreen: true,
    /** Criterion 4: notes unused this long are listed for review, never acted on. */
    unusedAfterDays: 90,
    /** Reserve five requests for independent, pair-specific confirmation. */
    maxChecks: 5,
    maxChanges: 3,
    action: { duplicate: 0.95, replaced: 0.97, ended: 0.99, target: 0.98, confirm: 0.99, riskMax: 0.01 },
    /** Notes with a probability at or above this, but below an action threshold, are listed to help tuning. */
    borderlineMin: 0.5,
    /** Longest lists in the report. */
    reportLimits: { unused: 40, borderline: 30 },
    /** Review only. None of these thresholds authorize writes. */
    thresholds: {
        /**
         * P(a note saved later contradicts or replaces it, by `saved_at`) or P(duplicate) needed to put a
         * supersede in the report. It only proposes: nothing is superseded or forgotten, and a person
         * reviews each line. With the timestamp wording 0.40 caught 13 of 13 never-superseded stale notes
         * and flagged 0 of 102 controls (0.30 flagged 3 of them); at the old 0.9 the old wording caught 3 of 13.
         */
        supersedeMin: 0.4,
        /** ...and the probability that the note named as the replacement really is it. */
        replacementMin: 0.6,
        /** P(task or deadline has ended) needed to flag a note for human review. */
        endedReviewMin: 0.9,
        /** Only these kinds are flagged as ended. */
        endedReviewKinds: ['state'] as string[]
    }
};

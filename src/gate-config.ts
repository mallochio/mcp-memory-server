/**
 * Every tunable of the Jev decision gate and the weekly sweep lives in this file.
 *
 * THE THRESHOLDS ARE PLACEHOLDERS: conservative guesses, not calibrated values. A separate
 * evaluation thread (https://ampcode.com/threads/T-01a29751-b6d2-761b-9e3e-c2aaefb49536) will
 * supply real ones; paste them into GATE and SWEEP below.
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
 * skip it or supersede. Set with the MEMORY_GATE_MODE variable in wrangler.jsonc; anything but
 * "enforce" means log-only. Do not enforce until the thresholds below are tuned.
 */
export type GateMode = 'log-only' | 'enforce';

export const gateMode = (value: unknown): GateMode => (value === 'enforce' ? 'enforce' : 'log-only');

export const JEV = {
    /** TypeSafe's Jev through the OpenCode Go key (Worker secret OPENCODE_GO_API_KEY). Docs: https://opencode.ai/docs/console/go */
    endpoint: 'https://opencode.ai/inference/go/systemone/v1/systemone',
    /** jev-1.16 is half price through 31 Dec 2026 UTC; after that jev-1.14. */
    model: { current: 'jev-1.16', fallback: 'jev-1.14', currentUntil: '2027-01-01T00:00:00Z' },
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
        /** P(duplicate) at or above this: refuse, tell the agent to skip. */
        duplicateBlock: 0.85,
        /** P(update of an existing note) at or above this: refuse, tell the agent to supersede. */
        updateBlock: 0.8,
        /** P(makes an existing note stale) at or above this: refuse, tell the agent to supersede. */
        makesStaleBlock: 0.8,
        /** P(worth saving) at or below this: refuse, the agent continues without saving. */
        notWorthRejectBelow: 0.15
    },
    supersede: {
        /** P(the new note really replaces the old one) below this: refuse with a warning. */
        replacesMin: 0.6
    },
    forget: {
        /** P(the task or deadline has ended) needed to allow a forget. Far stricter than any save threshold. */
        evidenceMin: 0.97,
        /** Only these kinds can be forgotten because their task has ended (criterion 2). */
        endedKinds: ['state'] as string[],
        /** P(contradicted by a later note) or P(duplicate) at or above this: refuse and ask for supersede instead. */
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
    maxGroups: 40,
    /** How many Jev requests run at once. */
    concurrency: 3,
    /** Ask the group-level "which note is most out of date" question. Logged as corroboration, never decisive. */
    useScreen: true,
    /** Criterion 4: notes unused this long are listed for review, never acted on. */
    unusedAfterDays: 90,
    /** How many sweep reports to keep. */
    keepReports: 12,
    /** Notes with a probability at or above this, but below an action threshold, are listed to help tuning. */
    borderlineMin: 0.5,
    /** Longest lists in the report. */
    reportLimits: { unused: 40, borderline: 30 },
    /** A sweep only reports. Every threshold here decides what it would propose, and it proposes no forget. */
    thresholds: {
        /** P(a newer note contradicts or replaces it) or P(duplicate) needed to propose a supersede... */
        supersedeMin: 0.9,
        /** ...and the probability that the note named as the replacement really is it. */
        replacementMin: 0.6,
        /** P(task or deadline has ended) needed to flag a note for human review. */
        endedReviewMin: 0.9,
        /** Only these kinds are flagged as ended. */
        endedReviewKinds: ['state'] as string[]
    }
};

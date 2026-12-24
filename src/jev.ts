/**
 * Jev, TypeSafe's model for yes/no and multiple-choice questions about a piece of state, called
 * directly through the OpenCode Go key. It answers with probabilities, not prose, so the gate and
 * the sweep compare them with thresholds from gate-config.ts. No other model reads the notes.
 */

import { JEV } from './gate-config';

export type Question =
    | { type: 'noul'; instructions: string }
    | { type: 'choice'; instructions: string; criteria: Record<string, string> };

type Answer = { type: 'noul'; noul: number } | { type: 'choice'; choice: string; confidence: number; probabilities: Record<string, number> };

export interface JevResult {
    model: string;
    answers: Record<string, Answer>;
    inputTokens: number;
    latencyMs: number;
    costUSD: number;
}

/** Thrown when Jev cannot be asked or answered. The gate then fails open and the sweep records a failure. */
export class JevUnavailable extends Error {}

/** Ask Jev these questions about this state. */
export type Jev = (state: unknown, questions: Record<string, Question>) => Promise<JevResult>;

export function jevModel(now: Date): string {
    return now.getTime() < Date.parse(JEV.model.currentUntil) ? JEV.model.current : JEV.model.fallback;
}

function listCost(model: string, inputTokens: number, now: Date): number {
    const table = now.getTime() < Date.parse(JEV.model.currentUntil) ? JEV.pricePerMTok.discounted : JEV.pricePerMTok.regular;
    return ((table[model] ?? 0.042) * inputTokens) / 1_000_000;
}

/** P(yes) of a yes/no question. NaN when Jev did not answer it. */
export function noulOf(result: JevResult, id: string): number {
    const answer = result.answers[id];
    return answer?.type === 'noul' ? answer.noul : Number.NaN;
}

export function choiceOf(result: JevResult, id: string): Record<string, number> | undefined {
    const answer = result.answers[id];
    return answer?.type === 'choice' ? answer.probabilities : undefined;
}

/** The most probable option of a choice over notes, as a note id. Options are "#<id>" and "none". */
export function topNote(probabilities: Record<string, number> | undefined): { id?: number; p: number } {
    let best: { id?: number; p: number } = { p: 0 };
    for (const [option, p] of Object.entries(probabilities ?? {})) {
        if (option !== 'none' && p > best.p) best = { id: Number(option.replace(/^#/, '')), p };
    }
    return best;
}

/** A Jev client for this key. Without a key every call throws JevUnavailable, so callers fail open. */
export function createJev(apiKey: string | undefined, fetcher: typeof fetch = fetch): Jev {
    return async (state, questions) => {
        if (!apiKey) throw new JevUnavailable('OPENCODE_GO_API_KEY is not set');
        const now = new Date();
        const model = jevModel(now);
        const started = Date.now();
        // Cleared once the answer is read: an AbortSignal.timeout stays pending and keeps the Durable Object call open.
        const timeout = new AbortController();
        const timer = setTimeout(() => timeout.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), JEV.timeoutMs);
        try {
            let response: Response;
            try {
                response = await fetcher(JEV.endpoint, {
                    method: 'POST',
                    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json', 'user-agent': 'mcp-memory/1.0' },
                    body: JSON.stringify({ model, state, questions }),
                    signal: timeout.signal
                });
            } catch (error) {
                throw new JevUnavailable(`Jev request failed: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`);
            }
            if (!response.ok) {
                throw new JevUnavailable(`Jev returned HTTP ${response.status}: ${(await response.text().catch(() => '')).slice(0, 300)}`);
            }
            const body = (await response.json().catch(() => null)) as {
                model?: string;
                answers?: Record<string, Answer>;
                usage?: { input_tokens?: number; opencode?: { list_cost?: number } };
            } | null;
            if (!body?.answers) throw new JevUnavailable('Jev returned no answers');
            const inputTokens = Number(body.usage?.input_tokens ?? 0);
            return {
                model: String(body.model ?? model),
                answers: body.answers,
                inputTokens,
                latencyMs: Date.now() - started,
                // OpenCode reports the list price it counted; otherwise tokens times price.
                costUSD: Number(body.usage?.opencode?.list_cost ?? listCost(model, inputTokens, now))
            };
        } finally {
            clearTimeout(timer);
        }
    };
}

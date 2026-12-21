import { JevUnavailable, type Jev, type Question } from '../src/jev';

/** The parts of the state the gate and the sweep send that the tests look at. */
interface AskedState {
    today: string;
    existing_memories: { id: number }[];
    memories: { id: number; date: string; saved_at: string }[];
}

/**
 * A stand-in for Jev, used only by tests. `script` gives the answer to each question id: a number
 * is P(yes) for a yes/no question, a string such as "#2" is the option a choice question picks.
 * Questions the script does not mention answer 0 or "none". It records what it was asked.
 */
export function scriptedJev(script: Record<string, number | string> = {}) {
    const calls: { state: AskedState; questions: Record<string, Question> }[] = [];
    const jev: Jev = async (state, questions) => {
        calls.push({ state: state as AskedState, questions });
        const answers = Object.fromEntries(
            Object.entries(questions).map(([id, question]) => {
                const given = script[id];
                if (question.type === 'noul') return [id, { type: 'noul' as const, noul: typeof given === 'number' ? given : 0 }];
                const choice = typeof given === 'string' ? given : 'none';
                const probabilities = Object.fromEntries(Object.keys(question.criteria).map(option => [option, option === choice ? 1 : 0]));
                return [id, { type: 'choice' as const, choice, confidence: 1, probabilities }];
            })
        );
        return { model: 'jev-test', answers, inputTokens: 100, latencyMs: 1, costUSD: 0.00001 };
    };
    return { jev, calls };
}

export const downJev: Jev = async () => {
    throw new JevUnavailable('Jev returned HTTP 503');
};

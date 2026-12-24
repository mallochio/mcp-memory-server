import { afterEach, describe, expect, it, vi } from 'vitest';
import { JEV } from '../src/gate-config';
import { createJev, JevUnavailable } from '../src/jev';

afterEach(() => vi.useRealTimers());

const QUESTIONS = { worth_saving: { type: 'noul' as const, instructions: 'Worth saving?' } };

describe('createJev', () => {
    // A pending timeout keeps the Durable Object call open until it fires, long after Jev answered.
    it('leaves no timer pending once Jev has answered or failed', async () => {
        vi.useFakeTimers();
        const answered = createJev('key', async () => Response.json({ answers: { worth_saving: { type: 'noul', noul: 0.9 } } }));
        expect((await answered({}, QUESTIONS)).answers.worth_saving).toEqual({ type: 'noul', noul: 0.9 });
        expect(vi.getTimerCount()).toBe(0);
        const down = createJev('key', async () => new Response('down', { status: 503 }));
        await expect(down({}, QUESTIONS)).rejects.toThrow('Jev returned HTTP 503: down');
        expect(vi.getTimerCount()).toBe(0);
    });

    it('still aborts a Jev that does not answer', async () => {
        vi.useFakeTimers();
        const hung = createJev('key', (_input, init) => new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))));
        const asked = expect(hung({}, QUESTIONS)).rejects.toThrow(new JevUnavailable('Jev request failed: TimeoutError: The operation was aborted due to timeout'));
        await vi.advanceTimersByTimeAsync(JEV.timeoutMs);
        await asked;
        expect(vi.getTimerCount()).toBe(0);
    });
});

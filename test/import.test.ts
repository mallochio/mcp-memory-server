import { describe, expect, it } from 'vitest';
import { DAILY_IMPORTS, MAX_MODEL_CHARS } from '../src/extract';
import type { Jev } from '../src/jev';
import { publicAddress, resolveHost, type WebDeps } from '../src/web';
import { connect } from './connect';
import { downJev, scriptedJev } from './jev';

const METHOD = 'We train a contrastive encoder with hard negative mining on paired sentences.';
const FINDING = 'The encoder reaches 71.3 accuracy on the held out retrieval benchmark.';
const FILLER = 'This sentence pads the body of the document with ordinary prose. '.repeat(20);
const PAPER = `# Contrastive Retrieval\n## Abstract\n${FILLER}\n## 3 Method\n${METHOD}\n## 4 Results\n${FINDING}\n## References\n[1] A.`;

const abstractPage = (version: number) => `<html><head>
<meta name="citation_title" content="Contrastive Retrieval"><meta name="citation_author" content="Doe, Jane">
<meta name="citation_date" content="2024/01/05"><meta name="citation_abstract" content="${METHOD} ${FILLER}">
<meta property="og:url" content="https://arxiv.org/abs/2401.00001v${version}"></head></html>`;

const DRAFT = {
    title: 'Contrastive Retrieval',
    authors: ['Jane Doe'],
    sections: {
        method: [{ point: 'It trains a contrastive encoder with hard negative mining.', quote: METHOD }],
        findings: [
            { point: 'It reaches 71.3 accuracy.', quote: FINDING },
            { point: 'It reaches 99.9 accuracy.', quote: FINDING },
            { point: 'It beats every baseline.', quote: 'This sentence appears nowhere in the document at all.' }
        ]
    },
    relevance: 'Could help rank notes.'
};

interface Page {
    body?: string;
    type?: string;
    status?: number;
    location?: string;
}

const html = (body: string): Page => ({ body, type: 'text/html' });

/** A Jev that finds every claim supported, except those holding one of these words. */
const judging =
    (...unsupported: string[]): Jev =>
    async (state, questions) => {
        const { claims } = state as { claims: Record<string, { claim: string }> };
        const answers = Object.keys(questions).map(id => [id, { type: 'noul' as const, noul: unsupported.some(word => claims[id]!.claim.includes(word)) ? 0.1 : 0.9 }]);
        return { model: 'jev-test', answers: Object.fromEntries(answers), inputTokens: 1, latencyMs: 1, costUSD: 0 };
    };
const supportsAll = judging();

/** A pretend web and model. toMarkdown returns the page body as it is, so pages are written in Markdown. */
function fakeWeb(pages: Record<string, Page>, options: { draft?: unknown; answers?: string[]; addresses?: Record<string, string[]>; quota?: number; judge?: Jev } = {}) {
    const requested: string[] = [];
    const prompts: string[] = [];
    let quota = options.quota ?? DAILY_IMPORTS;
    const web: WebDeps = {
        fetch: async input => {
            const url = String(input);
            requested.push(url);
            const page = pages[url] ?? { status: 404 };
            const headers = { 'content-type': page.type ?? 'text/html', ...(page.location ? { location: page.location } : {}) };
            return new Response(page.body ?? '', { status: page.status ?? (page.location ? 302 : 200), headers });
        },
        resolve: async host => options.addresses?.[host] ?? ['93.184.216.34'],
        toMarkdown: async bytes => new TextDecoder().decode(bytes),
        generate: async (_system, user) => {
            prompts.push(user);
            return options.answers?.shift() ?? JSON.stringify(options.draft ?? DRAFT);
        },
        takeQuota: async () => quota-- > 0,
        judge: options.judge ?? supportsAll
    };
    return { web, requested, prompts };
}

const arxivPages = (version = 2): Record<string, Page> => ({
    'https://arxiv.org/abs/2401.00001': html(abstractPage(version)),
    [`https://arxiv.org/abs/2401.00001v${version}`]: html(abstractPage(version)),
    [`https://arxiv.org/html/2401.00001v${version}`]: html(PAPER)
});

const ABS = 'https://arxiv.org/abs/2401.00001';

describe('remember_url', () => {
    it('saves a grounded paper note that a method-based recall leads back to', async () => {
        const { web } = fakeWeb(arxivPages());
        const { call } = connect({ web });
        const saved = await call('remember_url', { url: ABS, focus: 'note ranking', project: 'memory', tags: ['ir'] });
        expect(saved.structuredContent).toMatchObject({ already_saved: false, coverage: 'full text', source: `${ABS}v2`, project: 'memory' });

        const note = (await call('get', { id: saved.structuredContent?.id })).structuredContent?.note as Record<string, unknown>;
        expect(note).toMatchObject({ source: `${ABS}v2`, project: 'memory', tags: ['ir', 'url-import'], scope: 'shared' });
        const text = note.text as string;
        expect(text).toContain('Authors: Jane Doe | Year: 2024');
        expect(text).toContain('arXiv:2401.00001v2');
        expect(text).toContain('hard negative mining. [§ 3 Method]');
        expect(text).toContain('71.3 accuracy. [§ 4 Results]');
        // An invented figure, an invented quote, and a section the model said nothing about.
        expect(text).not.toContain('99.9');
        expect(text).not.toContain('every baseline');
        expect(text).toContain('Limitations:\nNo supported point found in the text read.');
        expect(text).toContain("Relevance to the focus (the model's inference, not the authors' claim): Could help rank notes.");

        const recalled = await call('recall', { query: 'contrastive encoder hard negative mining' });
        expect(recalled.structuredContent?.notes).toEqual([expect.objectContaining({ id: note.id, source: `${ABS}v2` })]);
    });

    it('treats abstract, HTML, PDF, and arXiv DOI links as one paper', async () => {
        const { web, prompts } = fakeWeb({ ...arxivPages(), 'https://arxiv.org/abs/2401.00001v1': html(abstractPage(1)) });
        const { call } = connect({ web });
        const first = await call('remember_url', { url: ABS });
        for (const url of [
            'https://arxiv.org/pdf/2401.00001v2.pdf',
            'https://www.arxiv.org/html/2401.00001v2#S3',
            'https://export.arxiv.org/abs/2401.00001v1',
            'https://doi.org/10.48550/arXiv.2401.00001'
        ]) {
            const again = await call('remember_url', { url });
            expect(again.structuredContent, url).toMatchObject({ already_saved: true, id: first.structuredContent?.id });
        }
        expect(prompts).toHaveLength(1);
    });

    it('replaces the earlier note when arXiv has a newer version or the user reads it again, without asking the gate', async () => {
        // The gate would refuse any replacement it was asked about, but re-reading the same work needs no question.
        const { jev, calls } = scriptedJev({ worth_saving: 1, replaces: 0 });
        const pages = arxivPages(1);
        const { web } = fakeWeb(pages);
        const { call } = connect({ web, gate: { jev, mode: 'enforce' } });
        const first = await call('remember_url', { url: ABS });
        Object.assign(pages, arxivPages(2));
        const second = await call('remember_url', { url: ABS });
        expect(second.structuredContent).toMatchObject({ source: `${ABS}v2`, supersedes: first.structuredContent?.id });
        const again = await call('remember_url', { url: ABS, focus: 'ranking notes', supersedes: second.structuredContent?.id });
        expect(again.structuredContent).toMatchObject({ source: `${ABS}v2`, supersedes: second.structuredContent?.id });
        expect(calls.filter(asked => 'replaces' in asked.questions)).toEqual([]);
    });

    it('labels a paywalled paper as abstract only and does not duplicate it by DOI', async () => {
        const landing = 'https://journal.example.com/article/7';
        const page = `<meta name="citation_title" content="Contrastive Retrieval"><meta name="citation_doi" content="10.1234/abc">
<meta name="citation_abstract" content="${METHOD} ${FILLER}">\n${PAPER}\n${FILLER.repeat(15)}\nAccess through your institution`;
        const { web, prompts } = fakeWeb({ 'https://doi.org/10.1234/abc': { location: landing }, [landing]: html(page) });
        const { call } = connect({ web });
        const saved = await call('remember_url', { url: 'https://doi.org/10.1234/ABC' });
        expect(saved.structuredContent?.coverage).toMatch(/^abstract only/);
        expect(prompts[0]).not.toContain(FINDING);
        const direct = await call('remember_url', { url: `${landing}?utm_source=feed` });
        expect(direct.structuredContent).toMatchObject({ already_saved: true, id: saved.structuredContent?.id });
    });

    it('drops a point whose real quote does not bear out its conclusion, and saves nothing when Jev is down', async () => {
        const url = 'https://blog.example.com/trial';
        const quote = 'In our small pilot the drug reduced symptoms in mice over two weeks.';
        const page = { [url]: html(`${FILLER}\n${quote} We did not test it in people.\n${FILLER}`) };
        const draft = {
            sections: {
                main_points: [
                    { point: 'The drug cures the disease in people.', quote },
                    { point: 'A small pilot saw fewer symptoms in mice.', quote }
                ]
            }
        };
        const seen: unknown[] = [];
        const judge = judging('cures');
        const recording: Jev = (state, questions) => {
            seen.push(state);
            return judge(state, questions);
        };
        const { web } = fakeWeb(page, { draft, judge: recording });
        const { call } = connect({ web });
        const saved = await call('remember_url', { url });
        const note = (await call('get', { id: saved.structuredContent?.id })).structuredContent?.note as { text: string };
        expect(note.text).toContain('fewer symptoms in mice');
        expect(note.text).not.toContain('cures');
        // Jev reads what surrounds the quote, not the quote alone.
        expect(JSON.stringify(seen[0])).toContain('We did not test it in people.');

        const down = connect({ web: fakeWeb(page, { draft, judge: downJev }).web });
        expect((await down.call('remember_url', { url })).content[0]!.text).toMatch(/Jev is unavailable; nothing was saved/);
        expect((await down.call('list', {})).structuredContent?.notes).toEqual([]);
    });

    it('reads the method and experiments in the middle of a long paper, keeps short sections whole, and says it is partial', async () => {
        const url = 'https://blog.example.com/paper';
        const long = (name: string) => `## ${name}\n${name} opens here. ${FILLER.repeat(30)}`;
        const limitations = `## Limitations\n${'Only English text was evaluated. '.repeat(5)}The last limitation is latency.`;
        const body = ['Introduction', 'Related work', 'Method', 'Experiments', 'Discussion'].map(long).join('\n');
        const text = `${body}\n${limitations}\n## References\n[1] Unread.`;
        const { web, prompts } = fakeWeb({ [url]: html(text) }, { draft: { sections: { main_points: [{ point: 'It opens the method.', quote: `Method opens here. ${FILLER.slice(0, 60)}` }] } } });
        const { call } = connect({ web });
        const saved = await call('remember_url', { url });
        expect(saved.structuredContent?.coverage).toMatch(/^partial: excerpts spread across/);
        for (const part of ['Method opens here.', 'Experiments opens here.', 'The last limitation is latency.']) expect(prompts[0]).toContain(part);
        expect(prompts[0]).not.toContain('Unread.');
        expect(prompts[0]!.length).toBeLessThan(MAX_MODEL_CHARS + 500);
    });

    it('matches a quote of a formula written without its LaTeX font commands', async () => {
        const url = 'https://blog.example.com/math';
        const quote = 'The keys and queries have dimension d_model in every layer.';
        const source = quote.replace('d_model', 'd\\_{\\text{model}}');
        const { web } = fakeWeb({ [url]: html(`${FILLER}\n${source}`) }, { draft: { sections: { main_points: [{ point: 'Keys and queries share the model dimension.', quote }] } } });
        expect((await connect({ web }).call('remember_url', { url })).isError).toBeUndefined();
    });

    it('fails a DNS lookup that answers with an error for one record type', async () => {
        const fetcher = (async input =>
            Response.json(String(input).endsWith('type=A') ? { Status: 0, Answer: [{ type: 1, data: '93.184.216.34' }] } : { Status: 2 })) as typeof fetch;
        await expect(resolveHost('example.com', fetcher)).rejects.toThrow(/status 2/);
    });

    it('reads only part of a very long page and says so', async () => {
        const url = 'https://blog.example.com/long';
        const { web, prompts } = fakeWeb({ [url]: html(`${METHOD}\n${'x '.repeat(100_000)}\n${FINDING}`) }, {
            draft: { sections: { main_points: [{ point: 'It mines hard negatives.', quote: METHOD }] } }
        });
        const { call } = connect({ web });
        const saved = await call('remember_url', { url });
        expect(saved.structuredContent?.coverage).toMatch(/^partial/);
        expect(prompts[0]!.length).toBeLessThan(MAX_MODEL_CHARS + 500);
        expect(prompts[0]).toContain(FINDING);
    });

    it('refuses private and non-https destinations without requesting them', async () => {
        const { web, requested, prompts } = fakeWeb(
            {
                'https://public.example.com/a': { location: 'https://169.254.169.254/latest' },
                'https://public.example.com/b': { location: 'https://inside.example.com/' }
            },
            { addresses: { 'inside.example.com': ['93.184.216.34', '10.0.0.5'], 'v6.example.com': ['::1'], 'gone.example.com': [] } }
        );
        const { call } = connect({ web });
        for (const url of [
            'http://example.com/',
            'https://localhost/',
            'https://printer.local/',
            'https://2130706433/',
            'https://0x7f.1/',
            'https://[::1]/',
            'https://user:pw@example.com/',
            'https://example.com:8443/',
            'https://inside.example.com/',
            'https://v6.example.com/',
            'https://gone.example.com/',
            'https://public.example.com/a',
            'https://public.example.com/b'
        ]) {
            expect((await call('remember_url', { url })).isError, url).toBe(true);
        }
        expect(requested).toEqual(['https://public.example.com/a', 'https://public.example.com/b']);
        expect(prompts).toEqual([]);
    });

    it('tells public addresses from reserved ones', () => {
        for (const address of ['8.8.8.8', '172.32.0.1', '100.128.0.1', '2606:4700::1111']) expect(publicAddress(address), address).toBe(true);
        for (const address of ['172.31.255.255', '100.64.0.1', '198.19.0.1', '255.255.255.255', '::ffff:127.0.0.1', 'fd00::1', 'fe80::1', '2002:7f00:1::', '64:ff9b::a00:1']) {
            expect(publicAddress(address), address).toBe(false);
        }
    });

    it('saves nothing and says why when an import fails', async () => {
        const page = (path: string) => `https://site.example.com/${path}`;
        const { web } = fakeWeb(
            {
                [page('empty')]: html('# Loading'),
                [page('video')]: { type: 'video/mp4', body: 'x' },
                [page('huge')]: html('x'.repeat(3_000_001)),
                [page('loop')]: { location: page('loop') },
                [page('secret')]: html(`${FILLER} password: hunter2hunter2`),
                [page('fine')]: html(PAPER)
            },
            { answers: ['not json', 'still not json', JSON.stringify({ sections: {} })] }
        );
        const { call } = connect({ web });
        const failures: [string, RegExp][] = [
            ['missing', /HTTP 404/],
            ['empty', /No readable text/],
            ['video', /Only web pages/],
            ['huge', /larger than 3 MB/],
            ['loop', /redirects/],
            ['fine', /did not return usable notes/],
            ['fine', /No point could be traced/]
        ];
        for (const [path, message] of failures) {
            const result = await call('remember_url', { url: page(path) });
            expect(result.content[0]!.text, path).toMatch(message);
        }
        expect((await call('list', {})).structuredContent?.notes).toEqual([]);
    });

    it('keeps secrets in the URL or focus on the server, and caps imports per day', async () => {
        const { web, requested, prompts } = fakeWeb(arxivPages(), { quota: 0 });
        const { call } = connect({ web });
        expect((await call('remember_url', { url: `${ABS}?access_token=abcdefghijklmnopqrstuvwxyz` })).content[0]!.text).toMatch(/secret/);
        expect((await call('remember_url', { url: ABS, focus: 'password: hunter2hunter2' })).content[0]!.text).toMatch(/secret/);
        expect(requested).toEqual([]);
        expect((await call('remember_url', { url: ABS })).content[0]!.text).toMatch(/imports a day/);
        expect(prompts).toEqual([]);
    });

    it('never lets an imported page be judged against, or replace, what the user said', async () => {
        const { jev, calls } = scriptedJev({ duplicate: 1 });
        const { web } = fakeWeb(arxivPages());
        const { call } = connect({ web });
        const mine = await call('remember', { topic: 'Contrastive encoder', text: METHOD, kind: 'decision' });
        const gated = connect({ web, gate: { jev, mode: 'enforce' } });
        await gated.call('remember', { topic: 'Contrastive encoder', text: METHOD, kind: 'decision' });
        await gated.call('remember_url', { url: ABS });
        expect(calls.at(-1)?.state.existing_memories).toEqual([]);

        const replacing = await call('remember_url', { url: ABS, supersedes: mine.structuredContent?.id });
        expect(replacing.content[0]!.text).toMatch(/only replace another import/);
        const imported = await call('remember_url', { url: ABS });
        const linked = await call('supersede', { id: imported.structuredContent?.id, supersedes: mine.structuredContent?.id });
        expect(linked.isError).toBe(true);
    });
});

/**
 * Reading public web pages for remember_url: which URLs may be fetched, which work a link points
 * at, and the text and metadata of what was read. extract.ts turns that into a note.
 */

import type { Jev } from './jev';
import { UserError } from './notes';

const MAX_REDIRECTS = 5;
const MAX_PAGE_BYTES = 3_000_000;
const MAX_PDF_BYTES = 10_000_000;
const FETCH_TIMEOUT_MS = 20_000;
/** Less text than this is a scanned PDF, a page rendered by JavaScript, or a block page. */
const MIN_TEXT = 500;
/** A paper's web page holds the whole paper only when it is at least this long and has a reference list. */
const MIN_FULL_PAPER = 15_000;

export interface WebDeps {
    fetch: typeof fetch;
    /** Every A and AAAA address of a host name. */
    resolve(host: string): Promise<string[]>;
    /** HTML or PDF to Markdown. */
    toMarkdown(bytes: ArrayBuffer, mimeType: string, url: string): Promise<string>;
    /** One model call that answers in JSON. */
    generate(system: string, user: string): Promise<string>;
    /** Jev, which judges whether the text around a quote supports the point made from it. */
    judge: Jev;
    /** Count one import against today's cap; false when it is used up. */
    takeQuota(): Promise<boolean>;
}

export type SourceKind = 'paper' | 'article' | 'docs';

export interface Source {
    kind: SourceKind;
    /** The one URL that stands for this work, whichever link was given. Saved as the note's source. */
    canonical: string;
    readFrom: string;
    title?: string;
    authors: string[];
    year?: string;
    identifiers: string[];
    text: string;
    coverage: 'full' | 'abstract' | 'landing';
}

export type Target =
    | { type: 'arxiv'; id: string; version?: number }
    | { type: 'doi'; doi: string }
    | { type: 'web'; url: string };

// ---- which URLs may be fetched ---------------------------------------------------------------

const PRIVATE_SUFFIXES = /\.(?:localhost|local|localdomain|internal|intranet|corp|lan|home|arpa|test|invalid|onion)$/;

/** Private, loopback, link-local, carrier NAT, documentation, benchmarking, multicast, and reserved ranges. */
const BLOCKED_IPV4 = [
    '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24',
    '192.88.99.0/24', '192.168.0.0/16', '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/3'
];

const ipv4Number = (address: string) => address.split('.').reduce((total, part) => total * 256 + Number(part), 0);

function publicIPv4(address: string): boolean {
    const value = ipv4Number(address);
    return !BLOCKED_IPV4.some(range => {
        const [base = '', bits] = range.split('/');
        const size = 2 ** (32 - Number(bits));
        return Math.floor(value / size) === Math.floor(ipv4Number(base) / size);
    });
}

/** Only global unicast (2000::/3), without the ranges inside it that tunnel to IPv4 or are reserved. */
export function publicAddress(address: string): boolean {
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(address)) return publicIPv4(address);
    const [first = '', second = ''] = address.toLowerCase().split(':');
    const head = Number.parseInt(first, 16);
    if (!(head >= 0x2000 && head <= 0x3fff) || head === 0x2002 || head === 0x3fff) return false;
    const next = Number.parseInt(second || '0', 16);
    return !(head === 0x2001 && (next < 0x200 || next === 0xdb8));
}

/** A URL that may be requested at all: https, a public-looking host name, no credentials or odd port. */
export function parsePublicUrl(value: string): URL {
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        throw new UserError('url must be a full https:// address.');
    }
    const host = url.hostname.replace(/\.$/, '').toLowerCase();
    if (url.protocol !== 'https:') throw new UserError('Only https:// URLs can be imported.');
    if (url.username || url.password || url.port) throw new UserError('URLs with credentials or a custom port cannot be imported.');
    // The URL parser writes every spelling of an IPv4 address as dotted numbers and brackets IPv6.
    if (host.startsWith('[') || /^[\d.]+$/.test(host) || !host.includes('.') || PRIVATE_SUFFIXES.test(host)) {
        throw new UserError('That host is not a public web address.');
    }
    url.hostname = host;
    url.hash = '';
    return url;
}

/**
 * A first refusal of names that point inward. It cannot bind fetch(), which looks the name up again: on a
 * deployed Worker it is Cloudflare that refuses private, loopback, link-local, and internal addresses at
 * connect time, on every request and so on every redirect hop. Runtimes without that get no remember_url.
 */
async function assertPublicHost(web: WebDeps, url: URL): Promise<void> {
    const addresses = await web.resolve(url.hostname).catch(() => {
        throw new UserError(`Could not look up ${url.hostname}.`);
    });
    if (!addresses.length || !addresses.every(publicAddress)) throw new UserError(`${url.hostname} does not resolve to a public address.`);
}

interface Fetched {
    url: string;
    mimeType: string;
    bytes: ArrayBuffer;
}

async function readCapped(response: Response, max: number): Promise<ArrayBuffer> {
    const tooBig = () => new UserError(`The document is larger than ${max / 1_000_000} MB.`);
    if (Number(response.headers.get('content-length') ?? 0) > max) {
        await response.body?.cancel();
        throw tooBig();
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = response.body?.getReader();
    while (reader) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > max) {
            await reader.cancel();
            throw tooBig();
        }
        chunks.push(value);
    }
    const all = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
        all.set(chunk, offset);
        offset += chunk.length;
    }
    return all.buffer;
}

const isPdf = (bytes: ArrayBuffer) => new TextDecoder().decode(bytes.slice(0, 5)) === '%PDF-';

/** One request to a checked URL, without following its redirect. */
async function request(web: WebDeps, url: URL, accept: string, signal: AbortSignal): Promise<Response> {
    await assertPublicHost(web, url);
    try {
        return await web.fetch(url.href, { redirect: 'manual', signal, headers: { accept, 'user-agent': 'mcp-memory/1.4 (remember_url)' } });
    } catch (error) {
        throw new UserError(`Could not fetch ${url.href}: ${error instanceof Error ? error.message : String(error)}`);
    }
}

async function readBody(url: URL, response: Response): Promise<Fetched> {
    if (!response.ok) {
        await response.body?.cancel();
        throw new UserError(`${url.href} answered HTTP ${response.status}.`);
    }
    const mimeType = (response.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
    const pdf = mimeType === 'application/pdf' || mimeType === 'application/octet-stream' || url.pathname.endsWith('.pdf');
    const bytes = await readCapped(response, pdf ? MAX_PDF_BYTES : MAX_PAGE_BYTES);
    return { url: url.href, mimeType: isPdf(bytes) ? 'application/pdf' : mimeType, bytes };
}

/** GET with every redirect hop checked before it is requested. No cookies or credentials are sent. */
async function fetchPublic(web: WebDeps, start: string, accept = 'text/html,application/pdf;q=0.9,text/plain;q=0.8'): Promise<Fetched> {
    let url = parsePublicUrl(start);
    // Cleared once the body is read: an AbortSignal.timeout stays pending and keeps the Durable Object call open.
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), FETCH_TIMEOUT_MS);
    try {
        for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
            const response = await request(web, url, accept, timeout.signal);
            const location = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null;
            if (!location) return await readBody(url, response);
            await response.body?.cancel();
            url = parsePublicUrl(new URL(location, url).href);
        }
        throw new UserError(`More than ${MAX_REDIRECTS} redirects.`);
    } finally {
        clearTimeout(timer);
    }
}

// ---- which work a link points at -------------------------------------------------------------

const ARXIV_ID = String.raw`(\d{4}\.\d{4,5}|[a-z-]+(?:\.[A-Z]{2})?/\d{7})(?:v(\d+))?`;
const ARXIV_PATH = new RegExp(`^/(?:abs|pdf|html)/${ARXIV_ID}(?:\\.pdf)?/?$`);
const ARXIV_DOI = new RegExp(`^10\\.48550/arxiv\\.${ARXIV_ID}$`, 'i');

const arxivTarget = (match: RegExpExecArray): Target => ({ type: 'arxiv', id: match[1]!, ...(match[2] ? { version: Number(match[2]) } : {}) });

const TRACKING = /^(?:utm_\w+|fbclid|gclid|ref_src)$/;

export function identify(value: string): Target {
    const url = parsePublicUrl(value);
    const host = url.hostname.replace(/^(?:www|export)\./, '');
    if (host === 'arxiv.org') {
        const match = ARXIV_PATH.exec(url.pathname);
        if (match) return arxivTarget(match);
    }
    if (host === 'doi.org' || host === 'dx.doi.org') {
        const doi = decodeURIComponent(url.pathname.slice(1)).replace(/\/$/, '');
        if (!/^10\.\d{4,9}\/\S+$/.test(doi)) throw new UserError('That doi.org link does not hold a DOI.');
        const arxiv = ARXIV_DOI.exec(doi);
        return arxiv ? arxivTarget(arxiv) : { type: 'doi', doi: doi.toLowerCase() };
    }
    for (const name of [...url.searchParams.keys()]) if (TRACKING.test(name)) url.searchParams.delete(name);
    return { type: 'web', url: url.href };
}

export const arxivCanonical = (id: string, version: number | undefined) => `https://arxiv.org/abs/${id}${version ? `v${version}` : ''}`;
export const doiCanonical = (doi: string) => `https://doi.org/${doi}`;

// ---- reading ---------------------------------------------------------------------------------

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const decodeEntities = (text: string) =>
    text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, name: string) => {
        if (name[0] !== '#') return ENTITIES[name.toLowerCase()] ?? whole;
        const code = name[1]?.toLowerCase() === 'x' ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
        return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    });

/** The content of every <meta> by its name or property, lowercased. */
export function metaTags(html: string): Map<string, string[]> {
    const tags = new Map<string, string[]>();
    for (const [tag] of html.matchAll(/<meta\b(?:"[^"]*"|'[^']*'|[^>"'])*>/gi)) {
        const attribute = (name: string) => {
            const match = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(tag);
            return match ? decodeEntities(match[1] ?? match[2] ?? '').trim() : undefined;
        };
        const name = (attribute('name') ?? attribute('property'))?.toLowerCase();
        const content = attribute('content');
        if (name && content) tags.set(name, [...(tags.get(name) ?? []), content]);
    }
    return tags;
}

interface PageMeta {
    title?: string;
    authors: string[];
    year?: string;
    doi?: string;
    pdfUrl?: string;
    abstract?: string;
    isPaper: boolean;
}

/** "Vaswani, Ashish" as "Ashish Vaswani". */
const personName = (name: string) => name.replace(/^([^,]+),\s*(.+)$/, '$2 $1');

function pageMeta(html: string): PageMeta {
    const tags = metaTags(html);
    const first = (...names: string[]) => names.map(name => tags.get(name)?.[0]).find(Boolean);
    const title = first('citation_title', 'og:title') ?? decodeEntities(/<title[^>]*>([^<]*)<\/title>/i.exec(html)?.[1] ?? '').trim();
    const authors = tags.get('citation_author') ?? tags.get('author') ?? [];
    const year = /\b(?:19|20)\d{2}\b/.exec(first('citation_publication_date', 'citation_date', 'citation_online_date', 'article:published_time') ?? '')?.[0];
    return {
        ...(title ? { title } : {}),
        authors: authors.map(personName),
        year,
        doi: first('citation_doi')?.replace(/^doi:\s*/i, '').toLowerCase(),
        pdfUrl: first('citation_pdf_url'),
        abstract: first('citation_abstract', 'dc.description'),
        isPaper: tags.has('citation_title')
    };
}

const isDocsUrl = (value: string) => {
    const url = new URL(value);
    return /^(?:docs|developer|developers|api)\.|readthedocs/.test(url.hostname) || /\/(?:docs?|documentation|reference|api|manual)(?:\/|$)/.test(url.pathname);
};

const decode = (bytes: ArrayBuffer) => new TextDecoder().decode(bytes);

/** MathML converts to every formula twice, which no quote matches. Keep its LaTeX source once. */
const plainMath = (html: string) =>
    html.replace(/<math\b[^>]*?\salttext="([^"]*)"[^>]*>[\s\S]*?<\/math>/gi, (_, latex: string) => ` ${latex} `);

async function textOf(web: WebDeps, page: Fetched): Promise<string> {
    if (page.mimeType === 'text/plain' || page.mimeType === 'text/markdown') return decode(page.bytes);
    if (!['text/html', 'application/xhtml+xml', 'application/pdf'].includes(page.mimeType)) {
        throw new UserError(`Only web pages, plain text, and PDFs can be imported; this is ${page.mimeType || 'of unknown type'}.`);
    }
    const bytes = page.mimeType === 'application/pdf' ? page.bytes : new TextEncoder().encode(plainMath(decode(page.bytes))).buffer as ArrayBuffer;
    return web.toMarkdown(bytes, page.mimeType, page.url);
}

function requireReadable(text: string): string {
    // Page headings are all a scanned PDF converts to.
    if (text.replace(/^#.*$/gm, '').trim().length < MIN_TEXT) {
        throw new UserError('No readable text: scanned PDFs, pages built by JavaScript, and block or sign-in pages cannot be imported.');
    }
    return text;
}

const PAYWALL = /"isAccessibleForFree"\s*:\s*"?false|preview of subscription content|access through your institution/i;

/** A reference list alone proves nothing: publishers show it around a paywall. A whole paper also has its body sections. */
const wholePaper = (text: string) =>
    text.length >= MIN_FULL_PAPER &&
    /(?:^#+\s*(?:\d+\.?\s*)?|\n)(?:references|bibliography)\s*(?:\n|\[1\])/im.test(text) &&
    (text.match(/^#+\s*(?:[\dIVX.]+\s+)?(?:introduction|background|methods?|materials|results|experiments|evaluation|discussion|conclusions?)\b/gim)?.length ?? 0) >= 2;

type PageBase = Pick<Source, 'readFrom' | 'title' | 'authors' | 'year' | 'identifiers'>;

async function readPdf(web: WebDeps, page: Fetched): Promise<Source> {
    const text = requireReadable(await textOf(web, page));
    const kind = /abstract/i.test(text.slice(0, 5_000)) ? 'paper' : 'article';
    return { kind, canonical: page.url, readFrom: page.url, authors: [], identifiers: [], text, coverage: 'full' };
}

/** A query a redirect added is a session or signature, not part of the address. */
function tidy(page: Fetched, requested: string): Fetched {
    if (new URL(requested).search) return page;
    const url = new URL(page.url);
    url.search = '';
    return { ...page, url: url.href };
}

/** The PDF a paper's page names, or null when a paywall or block keeps it back. */
async function namedPdf(web: WebDeps, page: Fetched, pdfUrl: string): Promise<{ readFrom: string; text: string } | null> {
    try {
        const requested = new URL(pdfUrl, page.url).href;
        const pdf = tidy(await fetchPublic(web, requested), requested);
        if (pdf.mimeType !== 'application/pdf') return null;
        return { readFrom: pdf.url, text: requireReadable(await textOf(web, pdf)) };
    } catch (error) {
        if (error instanceof UserError) return null;
        throw error;
    }
}

/** A paper's web page: prefer the PDF it names over the page itself. */
async function readPaperPage(web: WebDeps, page: Fetched, meta: PageMeta, base: PageBase): Promise<Source> {
    const paper = { ...base, kind: 'paper' as const, canonical: meta.doi ? doiCanonical(meta.doi) : page.url };
    const pdf = meta.pdfUrl ? await namedPdf(web, page, meta.pdfUrl) : null;
    if (pdf) return { ...paper, ...pdf, coverage: 'full' };
    const text = await textOf(web, page);
    const paywalled = PAYWALL.test(decode(page.bytes));
    if (!paywalled && wholePaper(text)) return { ...paper, text, coverage: 'full' };
    // Otherwise the page is mostly menus around the abstract: read just the abstract when the page names it.
    if (meta.abstract) return { ...paper, text: meta.abstract, coverage: 'abstract' };
    return { ...paper, text: requireReadable(text), coverage: 'landing' };
}

/** A page or PDF at a URL the server knows nothing about. */
async function readPage(web: WebDeps, page: Fetched): Promise<Source> {
    if (page.mimeType === 'application/pdf') return readPdf(web, page);
    const meta: PageMeta = page.mimeType.includes('html') ? pageMeta(decode(page.bytes)) : { authors: [], isPaper: false };
    const base: PageBase = {
        readFrom: page.url,
        title: meta.title,
        authors: meta.authors,
        year: meta.year,
        identifiers: meta.doi ? [`DOI:${meta.doi}`] : []
    };
    if (meta.isPaper) return readPaperPage(web, page, meta, base);
    const text = requireReadable(await textOf(web, page));
    const coverage = PAYWALL.test(decode(page.bytes)) ? 'landing' : 'full';
    return { ...base, kind: isDocsUrl(page.url) ? 'docs' : 'article', canonical: page.url, text, coverage };
}

/** The abstract page: metadata, and the latest version when the link named none. */
export async function readArxivRecord(web: WebDeps, id: string, version: number | undefined) {
    const page = await fetchPublic(web, arxivCanonical(id, version));
    const html = decode(page.bytes);
    const meta = pageMeta(html);
    if (!meta.isPaper) throw new UserError(`arXiv has no paper ${id}${version ? `v${version}` : ''}.`);
    const shown = /v(\d+)$/.exec(metaTags(html).get('og:url')?.[0] ?? '')?.[1];
    return { meta, version: version ?? (shown ? Number(shown) : undefined) };
}

/** Full text from arXiv's HTML, else its PDF, else only the abstract. */
export async function readArxiv(web: WebDeps, id: string, record: Awaited<ReturnType<typeof readArxivRecord>>): Promise<Source> {
    const { meta, version } = record;
    const versioned = `${id}${version ? `v${version}` : ''}`;
    const base = {
        kind: 'paper' as const,
        canonical: arxivCanonical(id, version),
        title: meta.title,
        authors: meta.authors,
        // The year of the first version, which is what the identifier and citations use.
        year: meta.year,
        identifiers: [`arXiv:${versioned}${version ? '' : ' (version not reported)'}`, `DOI:10.48550/arXiv.${id}`]
    };
    for (const url of [`https://arxiv.org/html/${versioned}`, `https://arxiv.org/pdf/${versioned}`]) {
        try {
            const page = await fetchPublic(web, url);
            return { ...base, readFrom: page.url, text: requireReadable(await textOf(web, page)), coverage: 'full' };
        } catch (error) {
            if (!(error instanceof UserError)) throw error;
        }
    }
    if (!meta.abstract) throw new UserError(`Could not read arXiv:${versioned}.`);
    return { ...base, readFrom: base.canonical, text: meta.abstract, coverage: 'abstract' };
}

interface CslRecord {
    title?: string;
    author?: { given?: string; family?: string; name?: string }[];
    issued?: { 'date-parts'?: number[][] };
    abstract?: string;
}

/** What the DOI resolver itself holds, for a publisher that refuses the page. Rarely more than an abstract. */
async function readDoiRecord(web: WebDeps, doi: string): Promise<Source | null> {
    const found = await fetchPublic(web, doiCanonical(doi), 'application/vnd.citationstyles.csl+json');
    const record = JSON.parse(decode(found.bytes)) as CslRecord;
    const abstract = record.abstract?.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    if (!abstract) return null;
    const year = record.issued?.['date-parts']?.[0]?.[0];
    return {
        kind: 'paper',
        canonical: doiCanonical(doi),
        readFrom: found.url,
        title: record.title,
        authors: (record.author ?? []).map(a => a.name ?? [a.given, a.family].filter(Boolean).join(' ')).filter(Boolean),
        year: year ? String(year) : undefined,
        identifiers: [`DOI:${doi}`],
        text: abstract,
        coverage: 'abstract'
    };
}

async function readDoi(web: WebDeps, doi: string): Promise<Source> {
    let failure: UserError;
    try {
        const source = await readPage(web, tidy(await fetchPublic(web, doiCanonical(doi)), doiCanonical(doi)));
        return { ...source, kind: 'paper', canonical: doiCanonical(doi), identifiers: [`DOI:${doi}`] };
    } catch (error) {
        if (!(error instanceof UserError)) throw error;
        failure = error;
    }
    const record = await readDoiRecord(web, doi).catch(() => null);
    if (record) return record;
    throw new UserError(`Could not read the paper behind DOI ${doi} (${failure.message}) Pass a link to an open PDF instead.`);
}

export async function readSource(web: WebDeps, target: Exclude<Target, { type: 'arxiv' }>): Promise<Source> {
    return target.type === 'doi' ? readDoi(web, target.doi) : readPage(web, tidy(await fetchPublic(web, target.url), target.url));
}

// ---- Cloudflare implementations --------------------------------------------------------------

/** DNS over HTTPS: Workers have no resolver of their own. */
export async function resolveHost(host: string, fetcher: typeof fetch = fetch): Promise<string[]> {
    const lookups = await Promise.all(
        ['A', 'AAAA'].map(async type => {
            const response = await fetcher(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`, {
                headers: { accept: 'application/dns-json' }
            });
            if (!response.ok) throw new Error(`DNS lookup answered HTTP ${response.status}`);
            const body = (await response.json()) as { Status?: number; Answer?: { type: number; data: string }[] };
            // Anything but NOERROR leaves this record type unchecked, so the other type's answers are not enough.
            if (body.Status !== 0) throw new Error(`DNS lookup failed with status ${body.Status}`);
            // 1 is A and 28 is AAAA; CNAME records in the chain are skipped.
            return (body.Answer ?? []).filter(answer => answer.type === 1 || answer.type === 28).map(answer => answer.data);
        })
    );
    return lookups.flat();
}

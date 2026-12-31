import { DurableObject, env } from 'cloudflare:workers';
import OAuthProvider from '@cloudflare/workers-oauth-provider';
import { createMcpHandler, originValidationResponse } from '@modelcontextprotocol/server';
import { DAILY_IMPORTS, EXTRACT_MODEL, MAX_OUTPUT_TOKENS } from './extract';
import { gateMode } from './gate-config';
import { type AuthEnv, githubHandler, isAllowedId, type Props } from './github-auth';
import { createJev, type Jev } from './jev';
import type { Viewer } from './notes';
import { runSweep } from './sweep';
import { buildServer, type Runtime } from './tools';
import { EMBEDDING_MODEL, type Embed } from './vectors';
import { resolveHost, type WebDeps } from './web';

const MAX_REQUEST_BYTES = 1_000_000;

const allowedOriginHostnames = String(env.ALLOWED_ORIGIN_HOSTNAMES ?? '')
    .split(',')
    .map(host => host.trim().toLowerCase())
    .filter(Boolean);

/**
 * Workers AI, with the model's default (mean) pooling: the similarity thresholds in rank.ts were
 * set with it. On the Free plan a call past the daily allocation fails instead of billing, and
 * the callers then fall back to keyword search.
 */
const embed: Embed = async texts => {
    const result = await env.AI.run(EMBEDDING_MODEL, { text: texts });
    if (!('data' in result) || !result.data) throw new Error('The embedding model returned no vectors.');
    return result.data;
};

/**
 * remember_url fetches whatever link it is given, and only Cloudflare's network refuses private addresses
 * at connect time (see web.ts). Local workerd does not, so there is no remember_url there. Cloudflare's
 * edge marks each request it delivers with cf-ray.
 */
const guardsEgress = (request: Request) =>
    Boolean(request.headers.get('cf-ray')) && !['localhost', '127.0.0.1', '[::1]'].includes(new URL(request.url).hostname);

/** The Workers AI and network halves of remember_url. toMarkdown is free for HTML and PDF. */
const webDeps = (storage: DurableObjectStorage, judge: Jev): WebDeps => ({
    judge,
    fetch: (input, init) => fetch(input, init),
    resolve: host => resolveHost(host),
    toMarkdown: async (bytes, mimeType, url) => {
        const extension = mimeType === 'application/pdf' ? 'pdf' : 'html';
        const result = await env.AI.toMarkdown(
            { name: `document.${extension}`, blob: new Blob([bytes], { type: mimeType }) },
            { conversionOptions: { pdf: { metadata: false }, html: { hostname: url } } }
        );
        return result.format === 'error' ? '' : result.data;
    },
    generate: async (system, user) => {
        const result = (await env.AI.run(EXTRACT_MODEL, {
            messages: [
                { role: 'system', content: system },
                { role: 'user', content: user }
            ],
            max_tokens: MAX_OUTPUT_TOKENS,
            temperature: 0.1,
            response_format: { type: 'json_object' },
            chat_template_kwargs: { enable_thinking: false }
        })) as { choices?: { message?: { content?: string | null } }[] };
        return result.choices?.[0]?.message?.content ?? '';
    },
    // Workers Paid bills past the free allocation instead of failing, so imports have their own cap.
    takeQuota: async () => {
        const day = new Date().toISOString().slice(0, 10);
        const used = await storage.get<{ day: string; count: number }>('imports');
        const count = used?.day === day ? used.count : 0;
        if (count >= DAILY_IMPORTS) return false;
        await storage.put('imports', { day, count: count + 1 });
        return true;
    }
});

/** Bound request bodies before the SDK parses JSON. */
async function limitRequestBody(request: Request): Promise<Request | Response> {
    if (request.method !== 'POST') return request;
    const declared = Number(request.headers.get('content-length') ?? '');
    if (Number.isFinite(declared) && declared > MAX_REQUEST_BYTES) {
        return new Response('Request body too large.', { status: 413 });
    }
    const body = await request.arrayBuffer();
    if (body.byteLength > MAX_REQUEST_BYTES) {
        return new Response('Request body too large.', { status: 413 });
    }
    return new Request(request.url, { method: request.method, headers: request.headers, body });
}

/** Reached only with a valid access token for this address; the OAuth provider answers 401 otherwise. */
const mcpApi = {
    async fetch(request: Request, _env: Env, ctx: ExecutionContext): Promise<Response> {
        const { pathname } = new URL(request.url);
        if (pathname !== '/mcp') return new Response('Not found', { status: 404 });

        const props = ctx.props as Props; // set by completeAuthorization() at sign-in

        // The allowlist is checked at sign-in and again here, so removing an id from
        // ALLOWED_GITHUB_IDS cuts off tokens already issued to it.
        if (!isAllowedId(props.githubId)) {
            return new Response(`GitHub user ${props.login} (id ${props.githubId}) is not allowed.`, { status: 403 });
        }

        // A request with an Origin header must come from an allowed hostname (403 otherwise);
        // a missing Origin (non-browser client) passes.
        const originError = originValidationResponse(request, allowedOriginHostnames);
        if (originError) return originError;

        const viewer: Viewer = { githubId: props.githubId, login: props.login, app: props.app };
        const forwarded = new Request(request);
        forwarded.headers.delete('authorization');
        return env.MEMORY.getByName(String(props.githubId)).handle(forwarded, viewer);
    }
};

/**
 * The shape of a D1 bookmark, e.g. 00000085-0000024c-00004c6d-8e61117bf38d7adb71b934ebbf891683.
 * Bookmarks sort oldest to newest as strings (developers.cloudflare.com/d1/reference/time-travel/).
 */
const BOOKMARK = /^[0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{32}$/;
const BOOKMARK_KEY = 'd1-bookmark';
const storedBookmark = (value: unknown) => (typeof value === 'string' && BOOKMARK.test(value) ? value : null);

// Keep SDK schema construction, note scans and vector scoring off the Free HTTP Worker's 10 ms budget.
// D1 remains the only source of notes. Never share a server or viewer across requests.
export class Memory extends DurableObject<Env> {
    /**
     * The newest D1 bookmark this user's requests have seen. Each request starts its D1 session from
     * it, so with read replication on a replica still answers with the user's own earlier writes.
     * It is kept in storage too, so eviction does not lose it; anything there that is not a
     * bookmark is ignored.
     */
    #bookmark = storedBookmark(this.ctx.storage.kv.get(BOOKMARK_KEY));
    #saving: ReturnType<typeof setTimeout> | undefined;

    /** Moves the bookmark forward only: concurrent requests in this object can finish in any order. */
    #keep(session: D1DatabaseSession) {
        const bookmark = session.getBookmark();
        if (!bookmark || (this.#bookmark && bookmark <= this.#bookmark)) return;
        this.#bookmark = bookmark;
        // Requests use the copy in memory, so the write happens after the current response part is
        // sent, once for any number of updates, and no response waits for it to be confirmed.
        this.#saving ??= setTimeout(() => {
            this.#saving = undefined;
            void this.ctx.storage.put(BOOKMARK_KEY, this.#bookmark, { allowUnconfirmed: true });
        }, 0);
    }

    async handle(request: Request, viewer: Viewer): Promise<Response> {
        const limited = await limitRequestBody(request);
        if (limited instanceof Response) return limited;
        // Without read replication every session query goes to the primary, as env.DB's do.
        const session = this.env.DB.withSession(this.#bookmark ?? 'first-unconstrained');
        // The tools only call prepare() and batch(), which a session has; it lacks exec() and dump().
        const db = session as unknown as D1Database;
        const jev = createJev(this.env.OPENCODE_GO_API_KEY);
        const runtime: Runtime = {
            origin: new URL(request.url).origin,
            embed,
            web: guardsEgress(request) ? webDeps(this.ctx.storage, jev) : undefined,
            // Log-only unless MEMORY_GATE_MODE is "enforce". Without the key the gate fails open and logs it.
            gate: { jev, mode: gateMode(this.env.MEMORY_GATE_MODE) },
            // Usage counts are bookkeeping: a failure is logged and never reaches the caller.
            defer: work =>
                this.ctx.waitUntil(
                    work
                        .then(() => this.#keep(session))
                        .catch(error => console.warn(JSON.stringify({ message: 'Deferred work failed.', error: String(error) })))
                )
        };
        // A fresh McpServer per request, acting as this user and app; no session state is kept.
        // 2025-era clients are served by the SDK's stateless fallback (no session id; GET/DELETE answer 405).
        const mcp = createMcpHandler(() => buildServer(db, viewer, runtime), { legacy: 'stateless' });
        const response = await mcp.fetch(limited);
        // The body can stream after fetch() returns, so the bookmark is taken before each part of it
        // is sent: a client never sees a result before its writes are in the bookmark.
        if (!response.body) {
            this.#keep(session);
            return response;
        }
        const body = response.body.pipeThrough(
            new TransformStream({
                transform: (chunk, controller) => {
                    this.#keep(session);
                    controller.enqueue(chunk);
                },
                flush: () => this.#keep(session)
            })
        );
        return new Response(body, response);
    }

    /** Run here for the Durable Object's CPU budget. It uses env.DB, so it always reads the primary. */
    sweep() {
        return runSweep(this.env.DB, createJev(this.env.OPENCODE_GO_API_KEY), new Date(), this.env.MEMORY_SWEEP_MODE);
    }
}

// Every token is bound to the address clients connect to: https://mcp-memory.<subdomain>.workers.dev/mcp
// once deployed, http://localhost:8787/mcp under `npm run dev`.
const providers = new Map<string, OAuthProvider<AuthEnv>>();

function providerFor(resource: string): OAuthProvider<AuthEnv> {
    let provider = providers.get(resource);
    if (!provider) {
        provider = new OAuthProvider<AuthEnv>({
            apiRoute: '/mcp',
            apiHandler: mcpApi,
            defaultHandler: githubHandler,
            authorizeEndpoint: '/authorize',
            tokenEndpoint: '/token',
            clientRegistrationEndpoint: '/register',
            resourceMetadata: { resource, resource_name: 'mcp-memory' }
        });
        providers.set(resource, provider);
    }
    return provider;
}

export default {
    fetch(request: Request, env: AuthEnv, ctx: ExecutionContext): Promise<Response> {
        return providerFor(new URL('/mcp', request.url).href).fetch(request, env, ctx);
    },

    /** The sweep's cron trigger in wrangler.jsonc, stopped for now. A failure is logged and the next run goes ahead as usual. */
    async scheduled(_controller: ScheduledController, env: AuthEnv, ctx: ExecutionContext): Promise<void> {
        ctx.waitUntil(
            env.MEMORY.getByName('sweep')
                .sweep()
                .then(({ id, summary }) => console.log(JSON.stringify({ event: 'memory_sweep', report_id: id, summary })))
                .catch(error => console.error(JSON.stringify({ event: 'memory_sweep_failed', error: String(error) })))
        );
    }
};

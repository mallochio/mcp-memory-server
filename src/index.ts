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

// Keep SDK schema construction, note scans and vector scoring off the Free HTTP Worker's 10 ms budget.
// D1 remains the only source of notes. Never share a server or viewer across requests.
export class Memory extends DurableObject<Env> {
    async handle(request: Request, viewer: Viewer): Promise<Response> {
        const limited = await limitRequestBody(request);
        if (limited instanceof Response) return limited;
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
                    work.catch(error => console.warn(JSON.stringify({ message: 'Deferred work failed.', error: String(error) })))
                )
        };
        // A fresh McpServer per request, acting as this user and app; no session state is kept.
        // 2025-era clients are served by the SDK's stateless fallback (no session id; GET/DELETE answer 405).
        const mcp = createMcpHandler(() => buildServer(this.env.DB, viewer, runtime), { legacy: 'stateless' });
        return mcp.fetch(limited);
    }

    /** Run here for the Durable Object's CPU budget. */
    sweep() {
        return runSweep(this.env.DB, createJev(this.env.OPENCODE_GO_API_KEY), new Date(), this.env.MEMORY_SWEEP_MODE);
    }
}

/**
 * How long a colo keeps an access token's KV record, in seconds; KV's default is 60. The OAuth provider
 * reads the record on every /mcp request and has no option to set this. A record is written once under
 * a fresh key and never overwritten, and its own expiresAt is still checked, so the cost is that a
 * revoked token can keep working for up to this long in a colo that read it recently. 300 s covers the
 * 60-300 s gaps between calls, which made up most cold reads in production; longer gaps were rarer.
 */
const TOKEN_CACHE_TTL = 300;

/** OAUTH_KV with cacheTtl added to reads of `token:` keys. Every other call reaches the binding as made. */
function cacheTokenReads(kv: KVNamespace): KVNamespace {
    return new Proxy(kv, {
        get(target, prop) {
            const value = Reflect.get(target, prop, target);
            if (typeof value !== 'function') return value;
            if (prop !== 'get') return value.bind(target);
            return (key: unknown, options?: unknown) => {
                if (typeof key === 'string' && key.startsWith('token:')) {
                    options = typeof options === 'string' ? { type: options, cacheTtl: TOKEN_CACHE_TTL } : { cacheTtl: TOKEN_CACHE_TTL, ...(options as object) };
                }
                return Reflect.apply(value, target, options === undefined ? [key] : [key, options]);
            };
        }
    });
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
        const url = new URL(request.url);
        // Only API requests: sign-in, refresh and revocation read and write OAUTH_KV as before.
        const routed = url.pathname === '/mcp' ? { ...env, OAUTH_KV: cacheTokenReads(env.OAUTH_KV) } : env;
        return providerFor(new URL('/mcp', url).href).fetch(request, routed, ctx);
    },

    /** The weekly cron trigger in wrangler.jsonc. A failure is logged and the next week runs as usual. */
    async scheduled(_controller: ScheduledController, env: AuthEnv, ctx: ExecutionContext): Promise<void> {
        ctx.waitUntil(
            env.MEMORY.getByName('sweep')
                .sweep()
                .then(({ id, summary }) => console.log(JSON.stringify({ event: 'memory_sweep', report_id: id, summary })))
                .catch(error => console.error(JSON.stringify({ event: 'memory_sweep_failed', error: String(error) })))
        );
    }
};

import { DurableObject, env } from 'cloudflare:workers';
import OAuthProvider from '@cloudflare/workers-oauth-provider';
import { createMcpHandler, originValidationResponse } from '@modelcontextprotocol/server';
import { gateMode } from './gate-config';
import { type AuthEnv, githubHandler, isAllowedId, type Props } from './github-auth';
import { createJev } from './jev';
import type { Viewer } from './notes';
import { runSweep } from './sweep';
import { buildServer, type Runtime } from './tools';
import { EMBEDDING_MODEL, type Embed } from './vectors';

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
        const runtime: Runtime = {
            origin: new URL(request.url).origin,
            embed,
            // Log-only unless MEMORY_GATE_MODE is "enforce". Without the key the gate fails open and logs it.
            gate: { jev: createJev(this.env.OPENCODE_GO_API_KEY), mode: gateMode(this.env.MEMORY_GATE_MODE) },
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

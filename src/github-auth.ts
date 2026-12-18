import { env } from 'cloudflare:workers';
import {
    AuthorizationError,
    authorizationErrorRedirect,
    CimdFetchError,
    type ConsentDescription,
    type OAuthHelpers
} from '@cloudflare/workers-oauth-provider';
import { isAllowedId as isAllowed, parseAllowedIds } from './access';

/**
 * Sign-in through GitHub, after Cloudflare's remote-mcp-github-oauth template.
 *
 * The Worker is the OAuth authorization server for MCP clients and an OAuth client of GitHub:
 *   GET  /authorize  consent page for the MCP client (one per authorization, can't be framed or forged)
 *   POST /authorize  on Allow, redirect to GitHub with a browser-bound state and PKCE
 *   GET  /callback   exchange GitHub's code, read the user, refuse them unless their numeric id is in
 *                    ALLOWED_GITHUB_IDS, otherwise issue our own grant and return to the client
 * The consent and state cookies, the KV records and the token endpoints are the library's.
 */

/** What every access token carries; the MCP handler gets it in ctx.props. */
export type Props = {
    login: string; // GitHub login at sign-in, for display
    githubId: number; // GitHub's numeric user id: what the allowlist checks
    app: string; // the name the MCP client registered with (Codex, Claude, ...), self-reported
    // Ticked by the person on the consent page, never by the app: lets this app read and change the
    // signed-in user's personal notes. Tokens issued before this field existed lack it, so they can't.
    personal?: boolean;
};

/**
 * Numeric GitHub user ids allowed to sign in. Ids, not logins: a login can be renamed and then
 * registered by someone else, but an id never changes hands. Empty or unset lets nobody in.
 */
export const allowedIds = parseAllowedIds(env.ALLOWED_GITHUB_IDS);

export function isAllowedId(githubId: number): boolean {
    return isAllowed(allowedIds, githubId);
}

// The GitHub OAuth app's credentials, set with `npx wrangler secret put`. They aren't in wrangler.jsonc,
// so `wrangler types` only sees them when a .dev.vars file lists them.
declare global {
    namespace Cloudflare {
        interface Env {
            GITHUB_CLIENT_ID: string;
            GITHUB_CLIENT_SECRET: string;
        }
    }
}

/** The provider adds its helpers to the env it passes to defaultHandler. */
export type AuthEnv = Cloudflare.Env & { OAUTH_PROVIDER: OAuthHelpers };

export const githubHandler = {
    async fetch(request: Request, env: AuthEnv): Promise<Response> {
        const { pathname } = new URL(request.url);
        try {
            if (pathname === '/authorize' && request.method === 'GET') return await showConsent(request, env.OAUTH_PROVIDER);
            if (pathname === '/authorize' && request.method === 'POST') return await answerConsent(request, env.OAUTH_PROVIDER);
            if (pathname === '/callback' && request.method === 'GET') return await githubCallback(request, env.OAUTH_PROVIDER);
            return new Response('Not found', { status: 404 });
        } catch (error) {
            // Validation failures: redirect back to the client only when the library says it's safe.
            if (error instanceof AuthorizationError) {
                if (error.redirectTo) return Response.redirect(error.redirectTo, 302);
                return page(400, 'Sign-in failed', `<p>${escape(error.description)}</p><p>Start again from your MCP client.</p>`);
            }
            if (error instanceof CimdFetchError) {
                return page(400, 'Sign-in failed', '<p>This app could not be verified.</p>');
            }
            throw error; // a bug or an outage: let it be a 500
        }
    }
};

async function showConsent(request: Request, oauth: OAuthHelpers): Promise<Response> {
    const authRequest = await oauth.parseAuthRequest(request);
    const details = await oauth.describeConsent(authRequest); // before beginConsent: a failed lookup leaves nothing in KV
    const consent = await oauth.beginConsent(authRequest);
    consent.headers.set('Content-Type', 'text/html; charset=utf-8');
    return new Response(consentPage(details, consent.handle), { headers: consent.headers });
}

async function answerConsent(request: Request, oauth: OAuthHelpers): Promise<Response> {
    const form = await request.formData();
    const handle = String(form.get('handle') ?? '');

    if (form.get('decision') !== 'approve') {
        const denied = await oauth.denyConsent(request, handle);
        return new Response(null, { status: 302, headers: denied.headers });
    }

    const approved = await oauth.approveConsent(request, handle);
    const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
    const personal = form.get('personal') === 'yes';
    const { state, headers } = await oauth.beginUpstream(approved.request, {
        data: { verifier, personal } satisfies UpstreamData,
        headers: approved.headers
    });

    const github = new URL('https://github.com/login/oauth/authorize');
    github.searchParams.set('client_id', env.GITHUB_CLIENT_ID);
    github.searchParams.set('redirect_uri', callbackUrl(request));
    // No scope: the token only needs to read the user's public profile (their login).
    github.searchParams.set('state', state);
    github.searchParams.set('code_challenge', await s256(verifier));
    github.searchParams.set('code_challenge_method', 'S256');
    github.searchParams.set('allow_signup', 'false');
    headers.set('Location', github.href);
    return new Response(null, { status: 302, headers });
}

type UpstreamData = { verifier: string; personal: boolean };

async function githubCallback(request: Request, oauth: OAuthHelpers): Promise<Response> {
    const { request: authRequest, data, headers } = await oauth.finishUpstream<UpstreamData>(request);
    const params = new URL(request.url).searchParams;

    // The user declined on GitHub, or GitHub failed: tell the MCP client.
    if (params.get('error')) {
        headers.set('Location', authorizationErrorRedirect(authRequest, 'access_denied'));
        return new Response(null, { status: 302, headers });
    }
    const code = params.get('code');
    if (!code) return page(400, 'Sign-in failed', '<p>GitHub sent no code. Start again from your MCP client.</p>', headers);

    const user = await githubUser(code, data.verifier, callbackUrl(request));
    if (!user) return page(502, 'Sign-in failed', '<p>GitHub did not confirm who you are. Start again from your MCP client.</p>', headers);

    if (!isAllowedId(user.id)) {
        console.warn(`Refused sign-in for GitHub login ${user.login} (id ${user.id}): not in ALLOWED_GITHUB_IDS.`);
        return page(
            403,
            'Access refused',
            `<p>The GitHub account <strong>${escape(user.login)}</strong> (user ID <strong>${user.id}</strong>) ` +
                'is not allowed to use this server.</p>' +
                `<p>No access was granted. To be let in, send ${user.id} to whoever runs this server.</p>`,
            headers
        );
    }

    // The name the app gave when it registered itself, such as "Codex" or "Claude". Unverified, so it's
    // a label for notes, never a permission.
    const client = await oauth.lookupClient(authRequest.clientId);
    const app = client?.clientName?.trim().slice(0, 100) || 'an unnamed app';

    const props: Props = { login: user.login, githubId: user.id, app, personal: data.personal === true };
    const { redirectTo } = await oauth.completeAuthorization({
        request: authRequest,
        userId: String(user.id), // numeric id: stable across renames, never contains ':'
        metadata: { label: user.login },
        scope: authRequest.scope,
        props
    });
    headers.set('Location', redirectTo);
    return new Response(null, { status: 302, headers });
}

/** Exchanges GitHub's code (with the PKCE verifier) and reads the signed-in user. The GitHub token is not kept. */
async function githubUser(code: string, verifier: string, redirectUri: string): Promise<{ login: string; id: number } | null> {
    const tokenResponse = await fetch('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
            client_id: env.GITHUB_CLIENT_ID,
            client_secret: env.GITHUB_CLIENT_SECRET,
            code,
            redirect_uri: redirectUri,
            code_verifier: verifier
        })
    });
    const token = (await tokenResponse.json().catch(() => null)) as { access_token?: string; error?: string } | null;
    if (!tokenResponse.ok || !token?.access_token) {
        console.error(`GitHub code exchange failed: HTTP ${tokenResponse.status}, ${token?.error ?? 'no access_token'}`);
        return null;
    }

    const userResponse = await fetch('https://api.github.com/user', {
        headers: {
            Authorization: `Bearer ${token.access_token}`,
            Accept: 'application/vnd.github+json',
            'User-Agent': 'mcp-memory',
            'X-GitHub-Api-Version': '2022-11-28'
        }
    });
    const user = (await userResponse.json().catch(() => null)) as { login?: unknown; id?: unknown } | null;
    if (!userResponse.ok || typeof user?.login !== 'string' || typeof user.id !== 'number') {
        console.error(`GitHub /user failed: HTTP ${userResponse.status}`);
        return null;
    }
    return { login: user.login, id: user.id };
}

function callbackUrl(request: Request): string {
    return new URL('/callback', request.url).href;
}

async function s256(verifier: string): Promise<string> {
    return base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
}

function base64url(bytes: Uint8Array): string {
    return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const escape = (value: string) => value.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);

function consentPage(details: ConsentDescription, handle: string): string {
    const name = escape(details.clientName);
    const origin = details.clientDomain
        ? `Published by <strong>${escape(details.clientDomain)}</strong>.`
        : 'This app registered itself; its name is not verified.';
    const loopback = details.redirectIsLoopback
        ? '<p class="warn">This sends access to an app on your computer. Continue only if you just started signing in from it.</p>'
        : '';
    return layout(
        `Authorize ${name}`,
        `<h1>Allow <strong>${name}</strong> to use mcp-memory?</h1>
<p>${origin} Access will be sent to <strong>${escape(details.redirectHost)}</strong>.</p>
${loopback}
<p>It will be able to save, search, forget and restore shared notes. Next you'll sign in with GitHub; only approved GitHub accounts get in.</p>
<form method="post" action="/authorize">
  <input type="hidden" name="handle" value="${escape(handle)}">
  <label class="personal"><input type="checkbox" name="personal" value="yes"><span>Also allow access to my <strong>personal notes</strong>. Leave this off for work agents.</span></label>
  <button name="decision" value="deny">Deny</button>
  <button name="decision" value="approve" class="primary">Continue with GitHub</button>
</form>`
    );
}

function page(status: number, title: string, body: string, headers = new Headers()): Response {
    headers.set('Content-Type', 'text/html; charset=utf-8');
    headers.set('Content-Security-Policy', "frame-ancestors 'none'");
    headers.set('X-Frame-Options', 'DENY');
    headers.delete('Location');
    return new Response(layout(escape(title), `<h1>${escape(title)}</h1>${body}`), { status, headers });
}

function layout(title: string, body: string): string {
    return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 34rem; margin: 3rem auto; padding: 0 1rem; }
  h1 { font-size: 1.3rem; font-weight: 500; }
  .warn { padding: .75rem; border-left: 4px solid #d97706; background: color-mix(in srgb, #d97706 12%, transparent); }
  form { display: flex; flex-wrap: wrap; gap: .75rem; justify-content: flex-end; margin-top: 2rem; }
  label.personal { flex-basis: 100%; display: flex; gap: .5rem; align-items: baseline; }
  button { font: inherit; padding: .6rem 1.2rem; border-radius: 6px; border: 1px solid #8888; background: transparent; color: inherit; cursor: pointer; }
  button.primary { background: #1f6feb; border-color: #1f6feb; color: #fff; }
</style>
<body>
${body}
</body>
</html>`;
}

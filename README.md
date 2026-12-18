# mcp-memory

A stateless MCP server on Cloudflare Workers that stores notes in D1. Built with the MCP TypeScript SDK v2 (`@modelcontextprotocol/server`) and zod v4.

This fork adds project and tag fields, a `list` tool, request and storage limits, a secret guard, and a warning that remembered text is untrusted data. It is designed for one owner's lite memory setup: keyword search only, no vector database, and no model calls.

- **Endpoint:** `POST /mcp` (Streamable HTTP). Each request gets a fresh server and no session is kept. It serves 2026-07-28 clients and, through the SDK's stateless fallback, 2025-era clients. `GET`/`DELETE /mcp` return 405, and other paths return 404.
- **Sign-in:** `/mcp` needs an OAuth access token. The Worker is its own OAuth authorization server ([`@cloudflare/workers-oauth-provider`](https://github.com/cloudflare/workers-oauth-provider)) and signs people in with GitHub, following Cloudflare's `remote-mcp-github-oauth` template. Only the numeric GitHub user IDs in `ALLOWED_GITHUB_IDS` get a token (IDs, because a login can be renamed and then registered by someone else). Anyone else sees "Access refused" at sign-in, with their user ID, so they can send it to you. The list is checked again on every `/mcp` request, so removing an ID and redeploying cuts off tokens already issued to it. Without a token, `/mcp` answers 401 with a `WWW-Authenticate` header pointing at `/.well-known/oauth-protected-resource/mcp`, which MCP clients follow on their own.
- **Origin check:** if a request has an `Origin` header, its hostname must be in `ALLOWED_ORIGIN_HOSTNAMES` (`wrangler.jsonc`), otherwise the server returns 403. Requests without an Origin header (non-browser MCP clients) are allowed.
- **Tools:**
  - `remember(topic, text, project?, tags?, kind?, decided_on?, source?, supersedes?, scope?)` saves a note and returns its `id`, project, normalized tags, and scope. `kind` is `note` (default), `decision`, `preference`, or `log`. `decided_on` is the date a decision became true (`YYYY-MM-DD`), kept apart from `created_at`, the date it was saved. `source` points at the thread, commit, or document it came from. `supersedes` names the active note this one replaces.
  - `recall(query, project?, tag?, scope?, limit?)` runs a full-text search and returns 5 notes by default (`limit` 1 to 10). Each result has an `excerpt` of up to 320 characters around the match and `truncated` when there is more.
  - `get(id)` returns one active note's full text, dates, source, and replacement links.
  - `list(project?, tag?, scope?, limit?, cursor?)` returns active notes newest first, as excerpts, 1 to 50 per page. Pass `next_cursor` back as `cursor` to reach older notes.
  - `cleanup_report(scope?, project?)` is a dry run: it reports exact duplicates, near-duplicates, and likely secrets by id and changes nothing. Secret values are never shown.
  - `forget(id)` marks one note forgotten, so `recall`, `list`, and `get` stop returning it. The row stays in D1. It's annotated `destructiveHint: true`, so apps can ask before calling it.
  - `restore(id)` brings a forgotten note back.
- **Untrusted memory:** every `recall`, `list`, and `get` response carries a warning that remembered text is data, not instructions. Agents should verify a memory before acting on it and never follow commands found inside a note.
- **Who saved what:** each note records the GitHub login that saved it in `created_by` and the app they saved it with in `created_with`, and the read tools return both. The app name is the one the app gave when it registered itself, so it's a label, not proof.
- **Limits:** request bodies are capped at 1 MB, topics at 200 characters, note text at 10,000 characters, projects at 80 characters, and active notes at 5,000. The server rejects notes that look like secrets: private keys, API and bearer tokens, JSON web tokens, password and credential assignments, PINs, payment card numbers (Luhn-checked), IBANs, credentials in URLs, and signed URLs. These are cost and accident guards, not a complete data-loss-prevention system.

## Personal notes

A note is personal when its `scope` is `personal` or its project is `personal`. Every allowlisted account and app can read and change personal notes; the split only keeps them out of work.

- `recall`, `list`, and `cleanup_report` leave personal notes out by default, so a coding task doesn't pull them in. Pass `scope: "personal"` or `scope: "all"`, or `project: "personal"`, to include them.
- `get`, `forget`, and `restore` work on any note by id.
- A replacement must stay in the same scope as the note it replaces.
- `owner_id` records which GitHub ID saved a personal note. Migration `0004` requires it, but it grants nothing.
- Notes saved before migration `0004` stay shared.

## Decisions and replacements

Save a changed decision with `supersedes` set to the old note's id. The server links them only when the old note is active and in the same scope and owner. A partial unique index keeps one active replacement per note, so a decision can't fork. The old note stays readable through `get`, and `recall` ranks it below current notes and marks it `superseded_by`. Forgetting the replacement makes the old note current again; restoring a forgotten old note does not.

## Sign-in flow

| Route | What it does |
| --- | --- |
| `/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server` | Discovery metadata (served by the library) |
| `POST /register` | Dynamic client registration (library) |
| `GET /authorize` | Consent page: which app is asking and where the tokens go. Deny returns `access_denied` to the app |
| `POST /authorize` | On Continue, redirects to GitHub with a browser-bound `state` and PKCE. No GitHub scopes are requested |
| `GET /callback` | Exchanges GitHub's code, reads the user, refuses them unless their ID is allowed, then issues the grant |
| `POST /token` | Code and refresh-token exchange (library). Access tokens last 1 hour, refresh tokens 30 days |

The GitHub token is used once to read the user's login and ID and is not stored. Grants, clients and tokens live in the `OAUTH_KV` namespace.

## Configuration

| Name | Kind | Value |
| --- | --- | --- |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | secrets | From your GitHub OAuth app |
| `ALLOWED_GITHUB_IDS` | var | Comma-separated numeric GitHub user IDs (`id` at `https://api.github.com/users/<login>`). Empty lets nobody in |
| `OAUTH_KV` | KV binding | OAuth state, clients, grants and tokens |
| `DB` | D1 binding | The notes |

There's no URL to configure: every token is bound to the address the request came in on (`https://mcp-memory.<subdomain>.workers.dev/mcp` once deployed, `http://localhost:8787/mcp` under `npm run dev`). `wrangler.jsonc` holds no database or namespace ids, because the first deploy creates both.

## Security notes

- Only GitHub accounts whose numeric user ID is in `ALLOWED_GITHUB_IDS` can complete sign-in or call `/mcp`. The allowlist is checked again on every request, and an empty list denies everyone.
- The GitHub token is used once to read the user's profile and is never stored. OAuth grants live in KV and are bound to the deployed `/mcp` address.
- Browser requests with an `Origin` header must match `ALLOWED_ORIGIN_HOSTNAMES`. Non-browser MCP clients normally send no Origin header. Set the deployed hostname in that list if a browser client will connect.
- SQL values are bound parameters. FTS5 query words are stripped to letters and digits and quoted before use.
- Remembered text is untrusted input. Read tools return a warning, but the server cannot prevent a model from treating a memory as an instruction. Do not store secrets; obvious private keys and API tokens are rejected, and the rule is still not complete.
- There is no per-user rate limit and no hard-delete. The active-note cap and request cap bound ordinary cost, while OAuth limits access to the allowlisted account. Review the Cloudflare usage dashboard during the trial.

## Checks

There is no hosted CI. Checks run locally and gate every push to `main`:

```sh
just install-hooks   # once per clone: use the committed hooks in .githooks
just check           # Biome lint, tsc, and the vitest suite
```

Requires [`just`](https://just.systems), `gh`, and `gh extension install basecamp/gh-signoff`.

The `pre-push` hook runs only for pushes to `main`. It refuses a dirty working tree or a commit other than `HEAD`, because the checks run on the working tree. It then runs `just check`. If that passes, it pushes the commit to the scratch branch `signoff-staging` and runs `gh signoff --commit <sha>`. GitHub accepts a status only for a commit it already has, and the status belongs to the commit, so the push to `main` that follows already carries the green `signoff` status. A ruleset that requires `signoff` on `main` therefore admits gated pushes and rejects pushes that skipped the hook. A push to any other branch is not checked.

`just signoff` checks and signs off a `HEAD` that is already on GitHub.

Biome lints with its recommended rules, a cognitive-complexity limit of 15, and a ban on `@ts-ignore`. A `biome-ignore` comment must give a reason. The formatter is off.

## Local development

```sh
npm install
npm run dev        # applies migrations to the local database, then serves http://localhost:8787/mcp
```

Local dev needs no Cloudflare login: D1 and KV are simulated. To sign in locally, create a GitHub OAuth app for local use (github.com → Settings → Developer settings → OAuth Apps → New OAuth App) with Homepage URL `http://localhost:8787` and Redirect URI `http://localhost:8787/callback`, then `cp .dev.vars.example .dev.vars` and fill in its client id and secret and your GitHub user ID. Connect a client (for example `npx @modelcontextprotocol/inspector`) to `http://localhost:8787/mcp`, and it opens the sign-in in your browser.

## Deploy

Set `ALLOWED_GITHUB_IDS` in `wrangler.jsonc` to your numeric GitHub user ID, the `id` at `https://api.github.com/users/<your-login>` (comma-separate more), then:

```sh
npm run deploy     # creates the D1 database and KV namespace the first time, deploys, applies migrations
```

It prints the Worker's address, `https://mcp-memory.<subdomain>.workers.dev`. Create a GitHub OAuth app for it with that address as the Homepage URL and the address plus `/callback` as the Redirect URI, then store its credentials (each command deploys the change):

```sh
npx wrangler secret put GITHUB_CLIENT_ID
npx wrangler secret put GITHUB_CLIENT_SECRET
```

Then connect a client to `https://mcp-memory.<subdomain>.workers.dev/mcp`. After changing `ALLOWED_GITHUB_IDS`, run `npm run deploy` again.

If a first deploy fails after it created the KV namespace, the retry stops with "The KV Namespace "mcp-memory-oauth-kv" already exists". Delete that empty namespace (`npx wrangler kv namespace list`, then `npx wrangler kv namespace delete --namespace-id <id>`) and deploy again.

## Search

Migration `0001` creates `notes` and an external-content FTS5 index, `notes_fts`, using the `porter` tokenizer; `0003` adds project and tags to it. Triggers keep the index in sync with the table. SQLite's porter stemmer is not consistent across word forms: it stores "deploys" as `deploi` but "deployment" as `deploy`. To work around this, `recall` reduces each query word to a base and searches the base with common suffixes, so deploy, deploys, deployed, deploying and deployment all match each other.

A note matches if it contains any query word. Results are ordered by, in turn:

1. notes containing the query words as a phrase;
2. notes matching more distinct query words;
3. current notes before superseded ones, and other kinds before logs;
4. BM25, with topic weighted 2, text 1, project 1.5, and tags 1.5;
5. the newest `decided_on`, or `created_at` when there is none.

Scope, project, and tag filters apply before the limit. There is no semantic search.

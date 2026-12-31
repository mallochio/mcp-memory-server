# mcp-memory

A stateless MCP server on Cloudflare Workers that stores notes in D1. Built with the MCP TypeScript SDK v2 (`@modelcontextprotocol/server`) and zod v4.

This fork adds project and tag fields, kinds, replacements, a `list` tool, request and storage limits, a secret guard, and a warning that remembered text is untrusted data. It is designed for one owner's lite memory setup on the Workers Free plan: keyword search plus one small embedding per note, kept in D1. Jev reads notes for the gate and sweep but never rewrites their text.

- **Endpoint:** `POST /mcp` (Streamable HTTP). Each request gets a fresh server and no session is kept. It serves 2026-07-28 clients and, through the SDK's stateless fallback, 2025-era clients. `GET`/`DELETE /mcp` return 405, and other paths return 404.
- **Sign-in:** `/mcp` needs an OAuth access token. The Worker is its own OAuth authorization server ([`@cloudflare/workers-oauth-provider`](https://github.com/cloudflare/workers-oauth-provider)) and signs people in with GitHub, following Cloudflare's `remote-mcp-github-oauth` template. Only the numeric GitHub user IDs in `ALLOWED_GITHUB_IDS` get a token (IDs, because a login can be renamed and then registered by someone else). Anyone else sees "Access refused" at sign-in, with their user ID, so they can send it to you. The list is checked again on every `/mcp` request, so removing an ID and redeploying cuts off tokens already issued to it. Without a token, `/mcp` answers 401 with a `WWW-Authenticate` header pointing at `/.well-known/oauth-protected-resource/mcp`, which MCP clients follow on their own.
- **Origin check:** if a request has an `Origin` header, its hostname must be in `ALLOWED_ORIGIN_HOSTNAMES` (`wrangler.jsonc`), otherwise the server returns 403. Requests without an Origin header (non-browser MCP clients) are allowed.
- **Tools:**
  - `remember(topic, text, kind, project?, tags?, decided_on?, source?, supersedes?, scope?)` saves a note and returns its `id`, project, normalized tags, and scope. `kind` is required: `decision`, `preference`, `state` (how something stands now, expected to change), `note` (a lasting fact or finding), or `log`. `decided_on` is the date a decision became true (`YYYY-MM-DD`), kept apart from `created_at`, the date it was saved. `source` points at the thread, commit, or document it came from. `supersedes` names the active note this one replaces. When existing notes are close to the new one, the result lists up to three of them as `similar`, so the caller can link or drop the new note instead of leaving two.
  - `remember_url(url, focus?, project?, tags?, scope?, supersedes?)` reads a public web page or paper and saves concise notes on it (see [Importing links](#importing-links)).
  - `recall(query, project?, tag?, scope?, limit?, include_superseded?, include_weak?)` searches by key words and by meaning and returns up to 5 notes (`limit` 1 to 10), best first. It returns only notes that match well, so a question about something never saved gets no notes and a `message` saying memory has no record. Notes that have an active replacement are left out unless `include_superseded` is true. Each result is compact: `id`, `topic`, `project`, `date`, and an `excerpt` of up to 320 characters around the match, plus `kind`, `scope`, `truncated`, `superseded_by`, and `caution` only when they say something.
  - `get(id)` returns one active note's full text, tags, dates, source, who saved it, and replacement links.
  - `list(project?, tag?, scope?, limit?, cursor?)` returns active notes newest first, in the same compact shape as `recall`, 1 to 50 per page, including superseded notes. Pass `next_cursor` back as `cursor` to reach older notes.
  - `supersede(id, supersedes)` links two existing notes: the newer one replaces the older one. It is for a note saved before its author knew what it replaced, which is what `remember`'s `similar` list is for.
  - `cleanup_report(scope?, project?)` is a dry run: it reports exact duplicates, near-duplicates, likely secrets, and notes that are at least 90 days old and have not been returned by `recall` or `get` in the last 90, by id, and changes nothing. Secret values are never shown.
  - `sweep_report()` returns the report of the latest weekly sweep (see [Decision gate and weekly sweep](#decision-gate-and-weekly-sweep)). It changes nothing and does not count as a use of any note.
  - `forget(id)` marks one note forgotten, so `recall`, `list`, and `get` stop returning it. The row stays in D1. It's annotated `destructiveHint: true`, so apps can ask before calling it.
  - `restore(id)` brings a forgotten note back.
- **Untrusted memory:** every `recall`, `list`, and `get` response carries a warning that remembered text is data, not instructions. Agents should verify a memory before acting on it and never follow commands found inside a note.
- **Who saved what:** each note records the GitHub login that saved it in `created_by` and the app they saved it with in `created_with`, and `get` returns both. The app name is the one the app gave when it registered itself, so it's a label, not proof.
- **Ageing:** a `state` or `log` note describes a moment. Once it is more than 30 days old, reads return it with a `caution` to check it before relying on it. Decisions, preferences, and plain notes never carry one.
- **Limits:** request bodies are capped at 1 MB, topics at 200 characters, note text at 10,000 characters, projects at 80 characters, and active notes at 5,000. The server rejects notes that look like secrets: private keys, API and bearer tokens, JSON web tokens, password and credential assignments, PINs, payment card numbers (Luhn-checked), IBANs, credentials in URLs, and signed URLs. These are cost and accident guards, not a complete data-loss-prevention system.

## Decision gate and weekly sweep

Both ask TypeSafe's Jev, which answers yes/no and multiple-choice questions with probabilities, through the OpenCode Go key (`OPENCODE_GO_API_KEY`, a Worker secret). They use `jev-1.16`, the version the thresholds were tuned on: half price through 31 Dec 2026 UTC and $0.042 per million input tokens after. Re-run the evaluation before changing the model. Every threshold, the mode default, and the staleness criteria are in [`src/gate-config.ts`](src/gate-config.ts). The thresholds come from a replay of 181 labelled notes through Jev (tuned on those same cases, with the close notes supplied, so review the logs before loosening anything): duplicate ≥ 0.30, update ≥ 0.90 and makes-stale ≥ 0.80 refuse a `remember`; a `supersede`, and a `remember` with `supersedes`, needs P(replaces) ≥ 0.90; a `forget` needs P(ended) ≥ 0.97 on a `state` note. `worth_saving` is advisory: a score of 0.01 or less is logged as `not_worth` and the note still saves.

**Gate.** `remember`, `supersede`, and `forget` ask Jev before they write. For `remember` the gate finds the closest existing notes (cosine similarity on the embeddings in `note_vectors`, or topic words when embedding is unavailable) and asks whether the candidate is worth saving, a duplicate, an update of an existing note, or makes one stale. `supersede` asks whether the new note really replaces the old one, and so does `remember` with `supersedes`: when the answer is doubtful nothing is saved and the old note stays current. A replacement still has to pass the duplicate check against the other close notes; an update of one of them is only logged, since a replacement often leaves sibling notes current. A `remember_url` that re-reads the same work (the same link, or a newer arXiv version) replaces its earlier import without a question. `forget` asks whether there is evidence the note is stale and passes only above a much stricter threshold; a note that already has a replacement can be forgotten without a question. A note is stale only with evidence: a later note contradicts or replaces it, its task or deadline has ended (`state` notes only), or it duplicates another. Being unused for a long time is grounds for review, never for forgetting. Prefer `supersede` over `forget`.

- `MEMORY_GATE_MODE` (`wrangler.jsonc`): `enforce` (as deployed) refuses the write the gate would stop, with a message telling the agent to skip it or to supersede note N; `log-only` writes as normal. Either way, one `memory_gate` line per check logs the verdict, what the gate would have done, whether it refused (with the message), and Jev's probabilities. Any value but `enforce` means `log-only`.
- If the key is missing or Jev fails or times out (10 s), the write goes ahead and a `memory_gate_fail_open` line says why.
- Secrets are refused before anything is sent to Jev. Each gate check costs about $0.00001 to $0.00003.

**Sweep.** Stopped since 31 Dec 2026: the gate checks every replacement, and its one run applied nothing. Its reports stay readable with `sweep_report`. To restart it, set `crons` in `wrangler.jsonc` back to `["0 4 * * 1"]` (Mondays 04:00 UTC) and redeploy. When it runs, Jev reviews up to 38 groups of up to 12 shared notes using stored embeddings. The 0.40 cutoff is for human review only. Usage and age never authorize changes. Set `MEMORY_SWEEP_MODE` to `preview` in `wrangler.jsonc` and redeploy to stop automatic changes without disabling reports or the normal write gate. Only `apply` enables changes; it is set to `preview` while the sweep is stopped.

The sweep checks up to five pairs separately and changes at most three notes. Both endpoints must be current, unlinked, untruncated and in the same project, with increasing ids and save times. Jev must identify the newer note with probability and confidence ≥ 0.98, confirm the specific action at ≥ 0.99 and score the risk of losing current information ≤ 0.01. These are conservative policy limits, not measured accuracy.

- Link a duplicate (≥ 0.95) or a fully replaced note (≥ 0.97 with explicit replacement language). The original stays readable.
- Archive a temporary `state` only with P(ended) ≥ 0.99 and an explicit completion record. A deadline alone never qualifies. Archive sets `deleted_at` and preserves the row.
- Leave partial, conflicting, or uncertain cases for review. Any failed or malformed Jev answer stops all changes. D1 rechecks the notes and commits changes and their report together. Reports stay in `sweep_reports`; the sweep never deletes rows or records usage.

**Review and undo.** Read `sweep_report()` for applied actions, ids, scores, and proposals. Verify ids against the applied section before undoing a change. Use `restore(id)` for archives. For links, run [`undo-sweep.sql`](undo-sweep.sql) in the `mcp-memory` D1 console after replacing `?1`, `?2`, `?3` with the numeric report, older note and newer note ids respectively. It returns the newer id only if it removed the recorded link. If no row returns, inspect both notes rather than forcing a change. A previously acted-on older note is excluded from future automatic changes even after undo.

Locally, `npm run dev` serves `/__scheduled` for the cron: `curl "http://localhost:8787/__scheduled?cron=0+4+*+*+1"`. Put `OPENCODE_GO_API_KEY` in `.dev.vars` first. To set it in production without pasting it anywhere: `printenv OPENCODE_GO_API_KEY | npx wrangler secret put OPENCODE_GO_API_KEY`.

## Importing links

`remember_url` takes a public `https` link: a paper (arXiv abstract, HTML or PDF link, DOI link, or a text PDF), an article, or technical documentation. Code is in [`src/web.ts`](src/web.ts) (fetching) and [`src/extract.ts`](src/extract.ts) (notes).

- **Notes.** Papers get research question, method, findings and limitations; articles main points, evidence and caveats; docs purpose, usage and constraints. A `focus` adds one relevance line, labelled as the model's inference. Each note states its coverage (full text, partial, or abstract only), and its `source` is the canonical URL, which `recall` and `get` return.
- **Grounding.** The model (`@cf/zai-org/glm-4.7-flash`) must give a quote for each point. A point is dropped when its quote, or a figure it states, is not in the document. Jev then reads each point against the text around its quote and drops those it does not find supported (below 0.7); the relevance line is dropped when it states facts the kept points do not. Without Jev (`OPENCODE_GO_API_KEY`) nothing is saved. Section or page references are worked out from the quote's position. The check is a model's judgment, so verify claims that matter.
- **Repeats.** A link already imported returns its note without a model call. arXiv abstract, HTML, PDF and arXiv DOI links are one paper; the version read is recorded, and a newer version replaces the older note. `supersedes` reads a source again.
- **Kept apart from your notes.** Imports carry the `url-import` tag. The gate compares them only with each other, the sweep skips them, and they can never supersede a note you or an agent wrote.
- **Fetching.** Only `https` on the default port, with no credentials. Every redirect hop must be a host name that resolves to public addresses only. That check and the request look the name up separately, so it does not stop a DNS answer that changes in between. Cloudflare's network does: it refuses private, loopback, link-local and internal addresses [when a deployed Worker connects](https://developers.cloudflare.com/workers/runtime-apis/fetch/#outbound-fetch-ip-protections). Local `workerd` does not, so `remember_url` is offered only for requests that came through Cloudflare. The guarantee also relies on the Worker having no binding into a private network. No cookies are sent. Pages are capped at 3 MB, PDFs at 10 MB, redirects at 5.
- **Cost.** 20 imports a day (`DAILY_IMPORTS`); a failed extraction counts too. The model reads at most 80,000 characters and writes at most 2,000 tokens, with one retry. An import takes about 10 to 200 neurons, so a normal day fits in the free 10,000. On Workers Paid, use past that allocation is billed at $0.011 per 1,000 neurons.
- **Limits.** No scanned PDFs, pages built by JavaScript, sign-in pages, audio or video. Documents over 80,000 characters are read in excerpts spread across all sections, without the reference list, and labelled partial. A published DOI and its arXiv preprint are saved as two notes.

## Personal notes

A note is personal when its `scope` is `personal` or its project is `personal`. Every allowlisted account and app can read and change personal notes; the split only keeps them out of work.

- `recall`, `list`, and `cleanup_report` leave personal notes out by default, so a coding task doesn't pull them in. Pass `scope: "personal"` or `scope: "all"`, or `project: "personal"`, to include them.
- `get`, `forget`, and `restore` work on any note by id.
- A replacement must stay in the same scope as the note it replaces.
- `owner_id` records which GitHub ID saved a personal note. Migration `0004` requires it, but it grants nothing.
- Notes saved before migration `0004` stay shared.

## Decisions and replacements

Save a changed decision with `supersedes` set to the old note's id, or link two existing notes with `supersede`. The server links them only when both are active and in the same scope, and, for `supersede`, when the replacement is the newer note. A partial unique index keeps one active replacement per note, so a decision can't fork. The old note stays readable through `get` and `list`, marked `superseded_by`; `recall` leaves it out unless `include_superseded` is true, and then ranks it below current notes. Forgetting the replacement makes the old note current again; restoring a forgotten old note does not.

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
| `DB` | D1 binding | The notes, their embeddings, and usage counts |
| `OPENCODE_GO_API_KEY` | secret (optional) | Without Jev the gate allows normal writes, the sweep changes no notes, and `remember_url` saves nothing |
| `MEMORY_SWEEP_MODE` | var | `preview` (as deployed, sweep stopped) or `apply` |
| `MEMORY_GATE_MODE` | var | `enforce` (as deployed) or `log-only` |
| `AI` | Workers AI binding | Embeds notes and queries with `@cf/baai/bge-small-en-v1.5`; for `remember_url`, converts pages and PDFs to text and extracts notes |
| `assets` | Static assets (`public/`) | The server icons (`icon-512.png`, `icon-64.png`), served without sign-in and listed in `icons` of the initialize response |
| `MEMORY` | SQLite-backed Durable Object | Runs the MCP SDK and note operations after authentication, one object per GitHub ID. No notes or MCP sessions are stored in the object; it keeps the day's import count and the latest D1 bookmark. |

The HTTP Worker checks OAuth, the GitHub allowlist and Origin before dispatching to `Memory`. This keeps SDK setup, cleanup scans and vector scoring out of the [Free HTTP CPU budget](https://developers.cloudflare.com/workers/platform/limits/). Each accepted MCP request also uses the account's [Durable Object allowance](https://developers.cloudflare.com/durable-objects/platform/pricing/). The first deployment adds the SQLite class via the `v1` migration. Keep the existing D1 and KV bindings. `npm test` uses local workerd and a mock GitHub provider; it does not enforce production CPU quotas.

Each request to `Memory` runs its D1 queries in one [D1 session](https://developers.cloudflare.com/d1/best-practices/read-replication/) that starts from the newest bookmark the object has seen, so the owner always reads their own earlier writes. While the database's read replication is off, every query goes to the primary, as before. Turning it on (D1 → `mcp-memory` → Settings → Enable Read Replication, or `"read_replication": {"mode": "auto"}` through the API) lets reads use a replica near the object instead of crossing to the primary's region.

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
just eval            # recall quality report; not part of check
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

Local dev needs no Cloudflare login: D1 and KV are simulated, and `npm run dev` passes `--local`, which turns the Workers AI binding off, so local recall is keyword search only. To try semantic recall locally, sign in with `npx wrangler login` and run `npx wrangler dev`; embedding calls then go to your Cloudflare account. To sign in locally, create a GitHub OAuth app for local use (github.com → Settings → Developer settings → OAuth Apps → New OAuth App) with Homepage URL `http://localhost:8787` and Redirect URI `http://localhost:8787/callback`, then `cp .dev.vars.example .dev.vars` and fill in its client id and secret and your GitHub user ID. Connect a client (for example `npx @modelcontextprotocol/inspector`) to `http://localhost:8787/mcp`, and it opens the sign-in in your browser.

## Deploy

Set `ALLOWED_GITHUB_IDS` in `wrangler.jsonc` to your numeric GitHub user ID, the `id` at `https://api.github.com/users/<your-login>` (comma-separate more), then:

```sh
npm run deploy:first   # creates the D1 database and KV namespace, deploys, then applies migrations
```

It prints the Worker's address, `https://mcp-memory.<subdomain>.workers.dev`. Create a GitHub OAuth app for it with that address as the Homepage URL and the address plus `/callback` as the Redirect URI, then store its credentials (each command deploys the change):

```sh
npx wrangler secret put GITHUB_CLIENT_ID
npx wrangler secret put GITHUB_CLIENT_SECRET
```

Then connect a client to `https://mcp-memory.<subdomain>.workers.dev/mcp`.

After the first time, deploy with `npm run deploy`, which applies new migrations before it deploys the code, so the new code never runs against the old schema. Run it again after changing `ALLOWED_GITHUB_IDS`. It refuses to deploy unless `HEAD` is clean, is the latest `main` on GitHub, and is signed off.

If a first deploy fails after it created the KV namespace, the retry stops with "The KV Namespace "mcp-memory-oauth-kv" already exists". Delete that empty namespace (`npx wrangler kv namespace list`, then `npx wrangler kv namespace delete --namespace-id <id>`) and deploy again.

## Search

`recall` runs two searches and returns only what matches well.

**Keywords.** Migration `0001` creates `notes` and an external-content FTS5 index, `notes_fts`, using the `porter` tokenizer; `0003` adds project and tags to it. Triggers keep the index in sync with the table. SQLite's porter stemmer is not consistent across word forms: it stores "deploys" as `deploi` but "deployment" as `deploy`. To work around this, `recall` reduces each query word to a base and searches the base with common suffixes, so deploy, deploys, deployed, deploying and deployment all match each other. Function words such as "the" and "how" are dropped from the query.

**Meaning.** Each save embeds the note with Workers AI and stores the vector in `note_vectors` as 384 signed bytes in base64. `recall` embeds the query and scores it against the newest 1,000 notes that have a vector; keyword search always covers every note. A save also embeds up to 24 earlier notes that have no vector, so existing notes fill in over the first saves after a deploy. When the model call fails, saving and searching carry on with keywords alone.

**What is returned.** A keyword match is strong when the query words it contains carry at least 0.4 of the query's weight, where a word in few notes weighs more than a word in many, and at least 0.6 of the best match's share. A semantic match is strong at cosine similarity 0.62. Only strong matches are returned; weak keyword matches are counted and mentioned when nothing is returned, and `include_weak` returns them.

**Order.** Keyword matches are ordered by, in turn: the query as a phrase; share of the query's weight; current notes before superseded ones, and other kinds before logs; BM25, with topic weighted 2, text 1, project 1.5, and tags 1.5; the newest `decided_on`, or `created_at` when there is none. When there are semantic matches, that order and the similarity order are fused by reciprocal rank, so a note high in both comes first.

Scope, project, and tag filters apply before anything is ranked or counted.

The thresholds live in `TUNING` in `src/rank.ts`. `just eval` reports how they do on the invented notes and questions in `eval/fixtures.json`: for each setting, how often the right note is first and in the top 5, and how many notes come back for questions that have no answer. Set `EVAL_FIXTURES` to a private file of the same shape to measure a real store, and `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` to include semantic recall. Rerun it when the store has roughly doubled or the embedding model changes.

## Cost on the Workers Free plan

Semantic recall adds one product, Workers AI, which on the Free plan fails at its daily limit instead of billing, as Workers and D1 do. The server does not use Vectorize or AI Search, whose behaviour past their free amounts Cloudflare does not document as a failure.

- **Workers AI:** one embedding call per save and per recall, a fraction of a neuron each against 10,000 free a day.
- **D1 rows read (5 million a day):** measured on Cloudflare's local D1 engine, a recall read about 850 rows with 185 notes. With 5,000 notes it read a median of about 8,600 and at worst about 38,000, because a common query word matches many notes. A save read about 10,000 rows at 5,000 notes, half of them the active-note count.
- **CPU (10 ms an HTTP request):** the HTTP Worker only authenticates and forwards; tools run in the `Memory` Durable Object, outside that budget. Scoring 1,000 vectors and ranking 1,500 keyword matches took about 4 ms in Node. Check CPU time in the Worker's logs when the store grows large.

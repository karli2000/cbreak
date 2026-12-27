# Deploy notes: hosted Supabase project

Beta operations (inviting friends, shipping updates, pre-publication checklist): [beta.md](beta.md).

- **Project:** `coffeebreak` (the Supabase names were kept when the product became cbreak), ref `meioekkvutvrspfvqgye`, region `eu-central-1` (Frankfurt), free tier, organization `coffeebreak`. Created 2026-11-12.
- **API URL:** `https://meioekkvutvrspfvqgye.supabase.co`
- **Keys:** never committed. Get them with `bunx supabase projects api-keys --project-ref meioekkvutvrspfvqgye`.

## What was done (Task 11)

1. Created the project (Supabase MCP `create_project`).
2. `bunx supabase login` (owner), then `bunx supabase link --project-ref meioekkvutvrspfvqgye`.
3. `bunx supabase db push --remote --yes` applied all 13 migrations (000100 … 000800). The `coffeebreak-purge` pg_cron job is scheduled.
4. Ran the security and performance advisors. Remaining findings are deliberate:
   - `public_profiles` is a security-definer view exposing only `id, nickname, role`.
   - RPCs are executable by `authenticated`; role checks happen inside each RPC.
   - `banned_github_ids` has RLS with no policies (no API access at all).
   - Unused indexes are only unused because the DB is new.
5. `bunx supabase functions deploy github-age --yes`.
6. Integration tests against the hosted project, all 14 passing. They use dedicated `itest-*` rooms and leave nothing behind:
   ```bash
   export SUPABASE_URL=https://meioekkvutvrspfvqgye.supabase.co SUPABASE_ANON_KEY=… SUPABASE_SERVICE_ROLE_KEY=…
   INTEGRATION_ALLOW_REMOTE=1 bun test tests/integration
   ```
7. GitHub login set up by the owner, then verified with spike S3. The owner's profile `karli2000` was set to `admin`.

## Automatic deploys (GitHub Actions)

Merging a pull request into `main` deploys what it changed. Each workflow in `.github/workflows/` runs only when its paths changed, and can also be started by hand (Actions → the workflow → Run workflow):

| Workflow | Runs when a merge changes | Does |
|---|---|---|
| `deploy-database.yml` | `supabase/migrations/**` | Starts a local stack, runs `bun run db:test` (pgTAP), and only if that passes: `supabase db push --remote=meioekkvutvrspfvqgye --skip-vault` (dry run first, so the log lists the migrations). |
| `deploy-functions.yml` | `supabase/functions/**` | `supabase functions deploy github-age --use-api` (bundled server-side, no Docker). Its `GITHUB_TOKEN` secret stays in the dashboard. |
| `deploy-mod-site.yml` | `site/**` and the three files the site imports from outside it (`plugin/hooks/lib/colors.ts`, `plugin/hooks/lib/format.ts`, `plugin/shared/backend.ts`) | The site's headers test, `bun run site:build`, then `bun run site:upload` (Pages project `coffeebreak-mod`, mod.cbreak.dev). The two halves of `site:deploy` are separate steps so that only the upload gets the Cloudflare token. |
| `deploy-homepage.yml` | `web/**` and `plugin/shared/backend.ts` (imported by the `/api/stats` function) | `tests/unit/web.test.ts` and `web-stats.test.ts`, then `bun run web:deploy` (Pages project `cbreak-web`, cbreak.dev: `web/public/` plus the function in `web/functions/`). |

None of them ever runs `supabase config push`. Each deploy job runs in the GitHub environment `production` (created on the first run; add required reviewers there if you ever want to approve deploys by hand), only on `main` (`if: github.ref == 'refs/heads/main'`, so a run started by hand on another branch deploys nothing), and stops with an error naming the missing secret when one is not set. A secret is set on the steps that need it (the check and the command that talks to Supabase or Cloudflare), never for a whole job: `bun install`, the tests and the site build run without it in their environment. That keeps a token out of the reach of code that merely reads its environment; it is not a wall. All steps of a job share one machine, so code run by an earlier step could still change what a later step runs (replace `node_modules/.bin/wrangler`, write to `$GITHUB_PATH`), and the packages wrangler and the Supabase CLI are made of run with the token in any case. A real separation would build in one job and upload from a second one with its own clean install; not done. Recommended: keep the secrets on the `production` environment (`gh secret set NAME --env production`) with a deployment branch policy of `main` only, instead of repository-level secrets, so a workflow file edited on another branch cannot reach them either. Actions are pinned to commit SHAs; `tests/unit/workflows.test.ts` checks the pins, the paths (including every file the site imports from outside `site/`), the project ref, the commands and which steps get a secret.

Repository secrets (GitHub → Settings → Secrets and variables → Actions → New repository secret; or `gh secret set <NAME>` in your own terminal, which prompts for the value; never paste a secret into a chat):

- `SUPABASE_ACCESS_TOKEN`: a personal access token from https://supabase.com/dashboard/account/tokens. If the dashboard lets you scope it, limit it to the project `coffeebreak` with the permissions the CLI lists for these commands: `database_write`, `database_pooling_config_read`, `projects_read`, `branching_production_read`, `edge_functions_write`, `edge_functions_read`. No database password is needed: without one the CLI signs in through a temporary login role (`Initialising login role...`).
- `CLOUDFLARE_API_TOKEN`: Cloudflare dashboard → My Profile → API Tokens → Create Token → Custom token with **Account → Cloudflare Pages → Edit** for your account.
- `CLOUDFLARE_ACCOUNT_ID`: shown by `bunx wrangler@4.161.0 whoami`, or in the dashboard's account overview.

Order: a migration reaches production a few minutes after the merge (the pgTAP job runs first), while a plugin change in the same merge is on `main` at once. When a new helper needs a new database function, merge the migration in its own pull request first and wait for the green deploy, then merge the plugin change.

The pages project `cbreak-web` must exist before the first homepage deploy (`bunx wrangler@4.161.0 pages project create cbreak-web --production-branch main`, once). The manual commands below still work, for example to redeploy without a merge.

## Checks on pull requests

`.github/workflows/checks.yml` runs on every pull request, whatever it changes, and uses no secret and no environment (a pull request from a fork gets none anyway, and its first run waits for the owner's approval). One job, `checks`:

1. `bun install --frozen-lockfile` with the Bun version the helper bundle names.
2. `bun run test:unit`. This includes `tests/unit/helper-bundle.test.ts`, which builds the helper again and compares the result byte for byte with the committed `plugin/dist/cbreakd.js`. The bundle is 270 KB of minified code that nobody can review by eye; with this check a pull request cannot change it without changing the source it is built from.
3. `bunx tsc --noEmit` and `scripts/prepublish-audit.sh` (no secret in a tracked file).
4. In `site/`: `bun install --frozen-lockfile`, `bun test` (it builds the site and checks the headers) and `bunx tsc -p .`.

It does not start a Supabase stack: the pgTAP suite runs in `deploy-database.yml` right before a migration is applied, and the integration tests are run by hand.

`checks` is a required status check of the ruleset `main: pull requests only` (id 27184087; GitHub → Settings → Rules → Rulesets), so a pull request cannot be merged while it is red or has not run. That is why the workflow has no branch or path filter: a required check that never starts blocks the merge for good. To get out of a broken check, the owner removes the status check from the ruleset, merges the fix and adds it again.

What it cannot do: a pull request can change `checks.yml` itself, and the changed file is what runs. That is visible in the diff, so read a change to `.github/workflows/` like one to the deploy workflows. The trigger must stay `pull_request`; `pull_request_target` would run a stranger's code with the repository's token.

A stacked pull request (its base is another branch) is checked like any other. When its base is merged and GitHub points it at `main`, no new run starts; the run it already has counts. Only a pull request whose branch was cut before `checks.yml` existed has no run: push to it, or close and reopen it.

The Bun version is in five workflow files and in line 2 of the bundle. After `bun run helper:bundle` with a new Bun, change `bun-version` in all five (the test compares them).

## Auth configuration (dashboard, set by the owner)

- **GitHub provider:** enabled. It's a GitHub **App** (Client ID `Iv23li…`, named `Coffee Break app`, https://github.com/apps/coffee-break-app) with callback `https://meioekkvutvrspfvqgye.supabase.co/auth/v1/callback` and **Account permissions → Email addresses: Read-only**.
- **The GitHub App must be public.** A GitHub App is registered private ("Only on this account") by default, and GitHub lets only its owner authorize a private app: everyone else gets a 404 page from GitHub when they try to sign in. That is why, from the launch on 2026-11-14 until it was found on 2026-12-27, the owner's was the only account. Make it public under github.com → Settings → Developer settings → GitHub Apps → the app → Advanced → **Make public** (nobody has to install it; "public" only lets other accounts authorize it). `bun run check:signup` checks this from the outside, together with the provider switch, the helper's callback URL and (since 0.3.12) the three settings below that must stay closed; run it after any change to the app or to the Auth settings. The app's name is what people read on GitHub's consent page ("… to continue to Coffee Break app"); renaming it (General → GitHub App name, e.g. `cbreak`) changes neither the Client ID nor the secret.
- **Site URL:** `https://mod.cbreak.dev` (the moderator site's custom domain; set by the owner on 2026-11-14, before that `https://coffeebreak-mod.pages.dev` from 2026-11-12, step 4 in [moderator-site.md](moderator-site.md)). Until then it was the GitHub repo, which is where a sign-in landed when its redirect target was not allow-listed.
- **Access token (JWT) expiry:** 900 s (set by the owner on 2026-11-12). This limits how long a banned client can keep reading its current room on an already-open channel.
- **Redirect URLs:** `http://127.0.0.1:[0-9][0-9][0-9][0-9][0-9]/callback*` (cbreakd's local login callback, `/callback?n=<hex>` on a random five-digit port). **Never use `*` as the port.** Until 2026-12-27 the entries were `http://127.0.0.1:*/callback*` and `http://127.0.0.1:*/callback`, and such a pattern also matches `http://127.0.0.1:x@other-host/callback`: everything before `@` is a user name, so a crafted sign-in link would have sent a finished sign-in to another server. Supabase Auth accepts redirects to a loopback IP by itself, so this entry is only a safety net. `bun run check:signup` fails when a sign-in can leave for another host. Also: `https://coffeebreak-mod.pages.dev/**` and `http://localhost:5173/**` (moderator site; added by the owner on 2026-11-12), `https://mod.cbreak.dev/**` (custom domain, 2026-11-14). A redirect target missing from this list makes Supabase fall back to the Site URL. Remove the `pages.dev` entry before that Pages project is ever deleted: whoever takes the name then receives sign-ins sent there.
- **Providers:** GitHub only. Email, phone and anonymous sign-ins are off (2026-12-27): every account must be a GitHub account. Hosted integration runs sign their test users up by email, so turn Email on for the run and off again.
- **Realtime → Settings → Allow public access:** off (2026-12-27). cbreak uses private channels only; with it on, anyone holding the public key can open channels and use up the connection quota.
- **Do not run `supabase config push`.** It would overwrite these dashboard settings with the local `config.toml`.

## Before the friends beta (owner checks)

1. **Auth → Providers → Email:** keep **Confirm email** ON and do not configure custom SMTP. Otherwise outsiders could sign up with an email address, and bans would not stick (bans are keyed by GitHub id). The hosted integration tests rely on the Email provider being enabled, so leave it enabled.
2. **`GITHUB_TOKEN` secret:** done on 2026-11-12. The owner created a fine-grained GitHub token (public repositories read-only, no permissions) and added it under Edge Functions → Secrets. Fine-grained tokens expire, so renew it before its expiry date. Without it, `github-age` shares GitHub's unauthenticated limit of 60 requests/hour per IP. No redeploy is needed after changing it.
3. **Migration 000900:** applied to the hosted project by the owner on 2026-11-12 (`bunx supabase db push --remote`); the hosted project now has all 14 migrations and the 14 integration tests pass against it.

## Recommended, not done

- Free projects pause after about a week without activity. Unpause from the dashboard if that happens during the beta.

## Moderator site

Build, deploy and owner steps for the static moderator site: see [moderator-site.md](moderator-site.md). Its redirect URLs go into the same dashboard page as above.

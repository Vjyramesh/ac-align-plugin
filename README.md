# Acceptance Criteria Studio

A DA.live library plugin that uses Google Gemini to turn meeting notes into
component/block details, implementation tasks with acceptance criteria, viewport
requirements, design details, and open questions.
The build-free interface uses Adobe Spectrum Web Components (not React Spectrum),
loaded as browser ES modules from esm.sh.
The loader explicitly registers Spectrum's core theme alongside the light color
and medium scale fragments. The surrounding layout uses Spectrum typography,
spacing, and color tokens so native file upload and plugin panels match the controls.

## Jira workspace

The plugin has a desktop sidebar and compact navigation on smaller screens:

- **Overview** is the initial screen. Connect Jira, then choose an accessible
  project in **Settings > Overview scope**. For sprint scope, also choose a board
  and sprint. **Apply scope and refresh** loads issue-count completion, Done,
  In Progress, and To Do totals from Jira. Progress uses status categories, not
  story points or an inferred blocked status. It includes only issues accessible
  to the connected account.
- **Create AC & Jira ticket** on Overview opens the existing PDF/Word upload,
  Gemini generation, draft review, and single Jira issue creation flow in a
  scrollable modal. Close or Escape preserves the draft. Closing is disabled
  while processing; generation can still be cancelled using Cancel.
  **Jira connection settings** opens Settings and Back returns to the modal.
- **Jira work items** shows a paginated Jira list for the configured scope, with
  text/key search and an issue-type filter when metadata is available.
  Selecting a ticket opens its live details in a scrollable modal. Available
  controls include editing, status transitions, comments, refresh, and **Verify
  acceptance criteria**. **Close** or Escape returns to the list; unsaved edits
  require confirmation before being discarded.
  Ticket descriptions preview Jira rich text or AC draft Markdown headings and
  bullet lists rather than displaying raw `#` and `-` markers.
- **AC verification** compares the selected issue description with a rendered
  preview/published page using Cloudflare Browser Rendering and Gemini.
  Reports include a score out of 100, met/missing/incorrect/unverifiable AC lists,
  recommendations, and desktop/mobile screenshot evidence.
- **Page quality** previews Lighthouse categories, SEO, a proposed target of 90,
  and prioritized recommendations.
- The **settings gear** opens the existing Jira connection controls. Back returns
  to the workspace you came from; navigating does not clear the current draft.

Jira screens start empty, not with sample tickets. Refresh explicitly to fetch
external Jira changes; there is no issue polling or push subscription.
Fetched issues, drafts, and workspace scope remain in page memory only. The opaque
application-session handle and Worker origin are saved in tab-scoped `sessionStorage`
so reloading the same plugin origin can resume the existing Jira connection
without another sign-in. No Atlassian OAuth tokens or Gemini keys are stored in
browser storage. Jira OAuth credentials are encrypted in Cloudflare Durable
Object storage. Disconnecting clears the saved handle, selected ticket, fetched
data, and backend session.

The overview reads every search page before showing totals. Missing pagination
metadata, repeated pages, incomplete status data, and scopes exceeding the
10,000-item safety limit produce an error instead of partial progress.

**Page quality remains a design preview.** Its illustrative scores and findings
are not derived from the selected issue or page. The plugin does not run
Lighthouse or post verification findings to Jira.

### Hosted AC verification

1. Deploy the updated Worker with its `BROWSER` binding using the
   [deployment steps below](#cloudflare-deployment). No local verifier, local
   token, Playwright installation, or local-network browser permission is needed
   by plugin users.
2. Connect Jira in Settings. Verification uses the same opaque, origin-bound
   session; neither browser launch nor cancellation is available anonymously.
3. Open a Jira issue and click **Verify acceptance criteria**. Inside DA.live,
   the SDK document context supplies a default main-branch `.aem.page` URL.
   Preview saved changes in DA first. Use the URL override for another branch,
   a custom domain, or standalone mode. **Open selected page** opens that URL.
   Unsaved DA editor changes are not evaluated.
4. Enter a development Gemini key and a model that supports image input and
   structured JSON. The key stays in page memory and is forwarded through the
   Worker to Google's Gemini API for this run; it is not stored in Durable Object
   storage. Confirm permission for Cloudflare to inspect the selected page and
   send the issue description and page DOM/text/screenshots to Gemini.
5. Review the refreshed issue's extracted criteria and the actual captured page
   states. The score is `round(100 × met / all extracted criteria)`. Missing,
   incorrect, and unverifiable ACs earn zero points. The report is AI-assisted,
   not a deterministic certification; review both judgments and extraction
   completeness. No hardcoded findings or fallback scores are used.

The browser starts without saved credentials. It captures the full page at
1440×900 desktop and 390×844 mobile viewports and may click/hover up to four
tabs, disclosure buttons, or details summaries outside forms. It does **not**
submit forms, enter data, follow navigation links, sign in, modify DA content,
or write to Jira. It blocks non-GET/HEAD/OPTIONS network requests, WebSockets,
service workers, and off-origin navigation. Backend authorization, persistence,
authenticated flows, unavailable reference designs, and other untested criteria
must remain unverifiable rather than being assumed to pass or fail.

Only the selected page origin is allowed to load resources by default.
If the page needs external scripts, fonts, or images, explicitly allow their
exact origins through comma-separated `VERIFICATION_ASSET_ORIGINS` in the Worker
configuration and redeploy. Blocking required resources can make checks unverifiable.
Do not allow confidential pages, sensitive data, or production credentials.
`VERIFICATION_PAGE_ORIGINS` lists the exact public HTTPS page origins the browser
may open. Currently only this repository's main `.aem.page` and `.aem.live` origins
are allowed. Add other branches, projects, or custom domains explicitly. This is
separate from `PLUGIN_ORIGINS`, which controls who can call the Worker.

Limits: 32,000 description characters, 50 extracted criteria, four interactions,
16,000-pixel page height, 2 MiB per screenshot, one verification at a time, and
three minutes per service request. `VERIFICATION_DAILY_LIMIT = "3"` limits browser
verification starts across all users to three per UTC day. The count and an
in-flight lease persist across Worker restarts; failed/cancelled starts still
count. Changing this limit requires redeployment. Cloudflare and Gemini quotas
and usage charges apply independently; the app never upgrades the account plan.
Oversized/incomplete/invalid reports fail explicitly without a score.
Cancel sends an authenticated cancellation request to stop the cloud browser and
pending model requests. If cancellation cannot be confirmed, the UI warns that
the remote run may continue until its three-minute deadline.
Reports and screenshots remain in memory and are cleared when the issue/page
changes or Jira disconnects. They are not written to persistent Worker storage.
**Clear all** also clears the verification key. The browser always closes after
the run; no cookies, screenshots, or browser sessions are reused between users.

Development regression tests use local Chromium and mocked Gemini/Jira responses.
Install root dev dependencies and `npx playwright install chromium` only when
running these tests, not when using the hosted plugin:

```sh
node --test test/acgen-verification.test.cjs
cd worker && npm test
```

## Plugin development

The standalone entry point is `/tools/acgen/index.html`. The plugin frontend has
no build step or runtime dependency installation. Serve the repository with the
AEM CLI below, or any local static server for standalone testing. Jira sign-in
also requires the deployed Cloudflare Worker described below; no local backend
server is needed.

1. Open `http://localhost:3000/tools/acgen/index.html` when using the AEM CLI.
   The plugin opens on Overview; click **Create AC & Jira ticket** to open
   the creation workflow.
2. Enter a development Gemini API key and a model ID available to that key
   (the editable initial value is `gemini-2.5-flash`; change it if unavailable).
3. Upload one PDF or Word (`.docx`) meeting-notes file, up to 10 MiB.
   Include design and viewport context in the document. PDFs are sent directly
   to Gemini, including embedded visuals; use a model that supports PDF input.
   Word text is extracted locally with the pinned, integrity-checked Mammoth
   browser reader loaded from jsDelivr. Word images are not included, and extracted
   text is limited to 60,000 characters. Legacy `.doc` files are not supported.
   The plugin does not fetch design links.
4. Confirm permission to send that input to Google and generate a draft.
5. Review the preview, edit the draft if needed, and copy or download it.
   Inside the DA library, insert the reviewed draft at the editor cursor.
   File or title/model changes mark the draft
   as stale and disable insertion until regenerated.

Missing requirements are recorded as open questions/TBDs rather than invented
breakpoints or design specifications. Always review AI-generated output.

### Register in DA.live

After deploying the code, open
`https://da.live/config#/Vjyramesh/ac-align-plugin/` and add a row in the
**library** tab alongside any existing library entries:

| title | path | experience |
| --- | --- | --- |
| Acceptance Criteria | /tools/acgen/index.html | dialog |

The relative path resolves to this site's code origin. Open a document's library
and choose **Acceptance Criteria**. To test local code, add `?ref=local` before the
hash in the DA editor URL, with the AEM CLI running on port 3000. The relative
plugin path then resolves to `http://localhost:3000/tools/acgen/index.html`.
The [DA SDK documentation](https://www.aem.live/docs/ew/developing/apps-plugins)
also describes fullscreen app testing with `ref=local`. In standalone/fullscreen
mode, use copy/download; document insertion requires the editor library host.

### Development-only credentials and data

The API key, selected file, and draft are held only in the current page; they are not
stored in local/session storage or committed. **Clear all** clears them. Requests
go directly to Google's Gemini REST API over HTTPS, using `x-goog-api-key`
rather than a URL parameter. DA authentication tokens are never sent to Google.
Only the entered title and selected file's content are sent, after explicit consent.
PDF bytes are sent inline, not uploaded through Google's persistent Files API.
For Word files, only extracted text is sent; parsing happens in the browser,
not on jsDelivr. Selecting a file alone does not send its contents to Gemini.
Do not use confidential/personal information or a production API key.

A browser API key is visible in developer tools and cannot be kept secret.
Restrict the key to the Gemini API and your development origins, apply quotas,
and revoke it after testing. Review Google's applicable data-handling terms.
Before production, replace the direct request with an authenticated server-side
proxy, secret management, authorization, rate limits, and approved data policies.

### Jira MCP connection in the plugin

Jira uses Atlassian OAuth sign-in, following the architecture of the separate
AC Align app: PKCE, a backend callback, encrypted server-side credentials, and
the official Atlassian MCP SDK. **No email, password, or manually generated API
token is entered in the plugin.** OAuth still requests Jira read, search, and
write permissions through Atlassian's consent screen; these permissions are not
the same as manually creating a scoped token.

The dedicated [Cloudflare Worker](./worker/) connects to
`https://mcp.atlassian.com/v2/mcp?tools=all`. The browser uses its restricted bridge,
not the Atlassian endpoint directly. No local backend server is needed once the
Worker is deployed. The existing AC Align project is unchanged.

This repository's Worker is deployed at
**https://acgen-jira.vjyramesh.workers.dev** and is prefilled in Settings.
Its encryption secret and allowed origins are already configured. Use
**Connect Jira** to authorize your account; deployment does not sign you in
to Atlassian automatically. The deployment instructions below are for setting
up another Worker; do not regenerate the existing secret for normal updates.

1. Use the preconfigured Worker, or deploy your own using
   [Cloudflare deployment](#cloudflare-deployment) below.
   The configured Jira site is `https://vjyramesh.atlassian.net`. No Jira API key,
   client secret, or manually registered OAuth client is required; the MCP SDK
   performs dynamic client registration using Atlassian's advertised configuration.
2. Click the **settings gear**, keep or change the **Jira Cloudflare Worker URL**, and click
   **Connect Jira**. Allow the pop-up, sign in on Atlassian, and approve app access.
   The plugin briefly polls the backend only during sign-in, using a one-use
   proof-bound delivery handshake. This works without third-party cookies or
   retaining a cross-origin window opener in the DA.live iframe. A top-level,
   HttpOnly, SameSite=Lax cookie protects the OAuth callback. **Cancel sign-in**
   stops the local attempt.
3. After sign-in, the backend validates access to the configured site and the
   plugin loads exposed tools and accessible projects. Connecting never writes
   to Jira. Tool availability still depends on Atlassian admin policies, app
   authorization, and account/project permissions. The old MCP API-token
   authentication admin setting is not needed for this OAuth flow.
4. Choose a project or sprint and apply the scope to load Overview and the issue
   list. To create a ticket, click **Back to AC creation** when opened from the creation modal, or return
   to Overview and click **Create AC & Jira ticket**. The connection,
   selected file, draft, and issue fields are preserved when switching views.
   Generate and review your criteria. Select an accessible Jira project from
   the **Select Jira project** dropdown; each option shows its key and name and
   fills the **project key** field. You can still enter the key manually if
   project discovery is unavailable. **Settings > Reload projects** refreshes
   the dropdown and preserves the selected key when it remains available.
   Enter an available **issue type** (for example Task or Story) and a summary.
   The plugin does not assume which project or issue types exist on your site.
5. Confirm the destination and draft, then click **Create Jira issue**.
   The edited draft becomes the description of **one** issue. It does not create
   subtasks, upload the original PDF/Word file, or populate
   custom acceptance-criteria fields.
6. Follow the returned issue link. Within the current page session, creation is locked after a write attempt,
   including failures where the outcome is uncertain. Check Jira for duplicates
   before explicitly allowing another creation. No automatic write retry is made.

The plugin checks the server-advertised schema and reports unsupported required
fields rather than silently dropping them. Jira project-specific required fields
may still cause rejection. Drafts sent to Jira are limited to 32,000 characters.
The browser and Worker share a response parser for Atlassian v2 `data` envelopes
and accessible-site `cloudId` values, with support for legacy direct responses
and `id` fields. The configured Jira site must still match an accessible site;
response parsing does not bypass account or project permissions.

### Updating existing Jira issues

Open a ticket from **Jira work items** to load its current description, status,
assignee, allowed transitions, and paginated comments, subject to exposed tools.
Every write requires confirmation, including a warning that the successful
refresh discards other unsaved edits or comment text:

- **Save changes** sends only modified fields. Summaries are limited to 255
  characters. Description previews preserve Jira rich text, including headings,
  lists, tables, links, code, and text formatting. Attachments and unsupported
  content are labeled for viewing in Jira. Plain-text descriptions retain line
  breaks. The preview is read-only; replacing a
  description requires explicit opt-in and loses rich formatting, tables, and
  mentions. Unchanged rich descriptions are preserved. Replacement descriptions
  are limited to 32,000 characters; dedicated custom AC fields are not mapped.
- **Change status** uses a currently allowed transition, not an arbitrary status.
- **Add comment** posts manually entered text, not automatic verification or
  quality findings.

Before a write, the plugin reloads the issue and checks its `updated` timestamp.
A stale or missing timestamp blocks the operation; refresh and review before
retrying. This is a preflight conflict check, not an atomic conditional update:
another edit can still occur between the check and the write.

There are no automatic write retries. An uncertain write locks further mutations
for that issue in the current connection. Check Jira, refresh the ticket, and
explicitly acknowledge review before unlocking. A successful write followed by a
failed refresh is reported separately so it is not mistaken for a failed write.

### Cloudflare deployment

The frontend remains static/no-build. Cloudflare runs the backend; neither
DA.live nor AEM runs server code. The separate [Worker package](./worker/package.json)
contains its own dependencies and deployment tooling. The entire `worker/`
directory is excluded from AEM delivery by `.hlxignore`.

Use Node.js 22.19 or later for deployment tooling, and a Cloudflare account with
Workers enabled. Run these commands from the repository root:

```sh
cd worker
npm ci
npx wrangler login
npm run deploy
```

The first deployment creates the Worker and its SQLite-backed Durable Object
namespace and prints its HTTPS `workers.dev` URL. It deliberately returns **503**
until the public origin and encryption secret are configured.

1. In [worker/wrangler.toml](./worker/wrangler.toml), set `PUBLIC_ORIGIN` to the
   exact URL printed by deployment, without a path. Set `JIRA_SITE` if needed.
2. Configure allowed plugin environments:
   - `PLUGIN_ORIGINS` lists additional exact origins, currently `https://da.live`.
   - `PLUGIN_AEM_PROJECT = "ac-align-plugin--vjyramesh"` permits all branches
     of this repository on HTTPS `.aem.page`, `.aem.live`, `.preview.da.live`,
     and `.live.da.live`, including the plugin iframe's own origin. For example,
     `https://main--ac-align-plugin--vjyramesh.preview.da.live` is allowed.
     Other repositories and owners are not trusted.
   - `ALLOW_LOCAL_PLUGIN_ORIGINS = "true"` permits HTTP/HTTPS loopback origins
     on any port: `localhost`, `127.0.0.1`, and `[::1]`. For example,
     `http://localhost:4000` works without adding another allowlist entry.
     Set this to `"false"` to disable local development access in production.
   Arbitrary websites, opaque (`null`) origins, and originless browser API
   requests remain rejected. CORS, sign-in initialization, and result polling
   use the same policy; application sessions still bind to their exact origin.
3. Generate and upload a private session-encryption key, then redeploy. Run from
   `worker/`; the generated key goes directly to Cloudflare secret storage:

   ```sh
   openssl rand -base64 32 | npx wrangler secret put SESSION_ENCRYPTION_KEY
   npm run deploy
   ```

   Do this secret-generation step only once. Keep the same secret across
   deployments; changing or losing it invalidates existing sessions. Never put
   the key in the plugin, deployment variables, or committed files.
4. Request `https://YOUR-WORKER.workers.dev/health`; expect HTTP 200 and
   `{"ok":true,"verification":{"available":true,"dailyLimit":3}}` when the browser
   binding and allowed verification origins are configured. This checks
   configuration, not a browser launch or Atlassian account access.
   Enter that Worker origin in the plugin's **Jira Cloudflare Worker URL** field.
   Then connect Jira to authorize your account. The OAuth callback is
   `/oauth/callback`; the SDK registers its complete HTTPS URL.

The `[browser]` binding uses `@cloudflare/playwright` with `nodejs_compat`.
Configure `VERIFICATION_PAGE_ORIGINS`, optional `VERIFICATION_ASSET_ORIGINS`,
and `VERIFICATION_DAILY_LIMIT` before deploying. Public HTTPS origins only are
accepted; local/private hosts and IP literals are rejected. Browser Rendering
is available on Free and Paid plans, subject to account usage limits and charges.
See [Cloudflare Browser Rendering pricing](https://developers.cloudflare.com/browser-rendering/pricing/).

SQLite-backed Durable Objects are supported on Workers Free. The deployment
configuration includes the required binding and initial SQLite migration.
Free-plan CPU, request, storage, and Durable Object limits still apply; this is
not a guarantee of zero cost on every account or workload. See
[Workers limits](https://developers.cloudflare.com/workers/platform/limits/) and
[Durable Object pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/).
Keep the migration history when deploying updates. Apply appropriate Cloudflare
access controls, monitoring, and rate limits for production use; the built-in
per-IP limiter is a basic safeguard, not a substitute for gateway protection.

OAuth access/refresh tokens never go to the plugin, Gemini, or DA. They are stored
with AES-256-GCM encryption in Durable Object storage, using the Worker secret.
A single coordinator serializes session mutations, and persistent write locks
survive Worker restarts. The opaque, origin-bound application session and Worker
origin are kept in tab-scoped `sessionStorage`, never URLs or permanent
`localStorage`. On reload the plugin validates the session with the Worker,
rediscovers the exposed tools and Jira site, and reloads accessible projects.
Restoration never replays Jira writes. The server session still expires after
eight hours; reloads do not extend it. Expired/revoked handles are removed and
require sign-in again. Temporary transport failures retain the handle for a
later reload, and errors are displayed explicitly. Browser contexts that block
session storage show a warning and can connect for the current page only.
Abandoned sign-in records expire after ten minutes;
expired records are rejected immediately on access and pruned using Durable
Object alarms and sign-in cleanup. Previous local-backend sessions are not
migrated; sign in again after switching to the Worker.

**Disconnect Jira** and **Clear all** remove the saved tab handle and delete the
backend session when reachable.
If deletion fails, the UI reports that failure while clearing its local handle;
the server session remains until expiry/cleanup. Disconnect does not revoke the
Atlassian grant; revoke app access in Atlassian when needed.

The bridge checks exact origin, session, configured cloud ID, and an allowlist of
Jira tools. Browser verification has a separate exact-origin allowlist and is not
an arbitrary URL proxy. It also persists write-attempt locks
and requires explicit acknowledgements before uncertain writes can be retried.

Allow browser access to the Worker, `esm.sh` (Spectrum), and `cdn.jsdelivr.net`
(Word reader). Allow the backend to access Atlassian's MCP and advertised OAuth
endpoints. Use approved dependencies and non-sensitive development data.

### Validation

Run the focused automated checks:

```sh
node --test test/acgen.test.cjs test/acgen-jira.test.cjs test/acgen-jira-session.test.cjs
npm test --prefix worker
npx --no-install eslint 'tools/acgen/*.js' 'worker/**/*.js' scripts/jira-mcp.js
npx --no-install stylelint 'tools/acgen/*.css'
```

Tests exercise the real MCP SDK's OAuth discovery, dynamic registration, and
S256 code exchange against mocked HTTP, plus callback validation, one-use delivery,
encrypted sessions, restricted tools/site/origin, and write locks. Worker tests
also dry-run the deployment bundle and exercise OAuth and concurrent writes in
Cloudflare's actual local Workers runtime, including SQLite persistence across
runtime restarts and the Cloudflare-compatible schema validator. Existing
Jira workflow and Gemini/file tests remain in place. Browser checks use mocked
backend responses; real Atlassian consent and Jira writes require verification
with your account and its permissions.

### Plugin validation

```sh
node --test test/acgen.test.cjs test/acgen-jira.test.cjs
npx eslint "tools/acgen/*.js"
npx stylelint "tools/acgen/*.css"
```

## Environments
- Preview: https://main--ac-align-plugin--Vjyramesh.aem.page/
- Live: https://main--ac-align-plugin--Vjyramesh.aem.live/

## Documentation

Before using the aem-boilerplate, we recommend you to go through the documentation on https://www.aem.live/docs/ and more specifically:
1. [Developer Tutorial](https://www.aem.live/developer/tutorial)
2. [The Anatomy of a Project](https://www.aem.live/developer/anatomy-of-a-project)
3. [Web Performance](https://www.aem.live/developer/keeping-it-100)
4. [Markup, Sections, Blocks, and Auto Blocking](https://www.aem.live/developer/markup-sections-blocks)

## Installation

```sh
npm i
```

## Linting

```sh
npm run lint
```

## Local development

1. Create a new repository based on the `aem-boilerplate` template
1. Add the [AEM Code Sync GitHub App](https://github.com/apps/aem-code-sync) to the repository
1. Install the [AEM CLI](https://github.com/adobe/helix-cli): `npm install -g @adobe/aem-cli`
1. Start AEM Proxy: `aem up` (opens your browser at `http://localhost:3000`)
1. Open the `ac-align-plugin` directory in your favorite IDE and start coding :)

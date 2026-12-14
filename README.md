# Acceptance Criteria Studio

A DA.live library plugin that uses Google Gemini to turn meeting notes into
component/block details, implementation tasks with acceptance criteria, viewport
requirements, design details, and open questions.
The build-free interface uses Adobe Spectrum Web Components (not React Spectrum),
loaded as browser ES modules from esm.sh.
The loader explicitly registers Spectrum's core theme alongside the light color
and medium scale fragments. The surrounding layout uses Spectrum typography,
spacing, and color tokens so native file upload and plugin panels match the controls.

## Workspace layout preview

The plugin has a desktop sidebar and compact navigation on smaller screens:

- **Overview** is the initial screen, showing sample issue completion, active
  work, blockers, and next actions. In **Settings > Overview scope**, choose
  the sample project and either the entire project or a sample sprint.
  Changes apply immediately and remain in page memory only. Progress is based
  on issue counts, not story points; no live Jira progress is fetched.
- **Create AC & Jira ticket** on Overview opens the existing PDF/Word upload,
  Gemini generation, draft review, and single Jira issue creation flow in a
  scrollable modal. Close or Escape preserves the draft. Closing is disabled
  while processing; generation can still be cancelled using Cancel.
  **Jira connection settings** opens Settings and Back returns to the modal.
- **Jira work items** starts with a full-width sample ticket list. Selecting a
  ticket opens a scrollable details modal over the list, with **Verify acceptance
  criteria** as the only ticket action. **Close** or Escape dismisses the modal
  and returns focus to the selected ticket without losing the list position.
  Verify closes the modal and opens verification with the selected ticket;
  **Choose sample ticket** returns to the list.
- **AC verification** previews page selection, a score out of 100, criterion-level
  findings, and a future action to send findings to Jira.
- **Page quality** previews Lighthouse categories, SEO, a proposed target of 90,
  and prioritized recommendations.
- The **settings gear** opens the existing Jira connection controls. Back returns
  to the workspace you came from; navigating does not clear the current draft.

Navigation, overview scope configuration, and sample ticket selection are
interactive in the new preview screens. Tickets and progress are fictional,
scores/findings are illustrative, and unavailable
actions are disabled. They do not fetch or update Jira tickets, select/inspect a
DA page, run Lighthouse, or calculate scores. Verification's fixed example report
is independent of the selected sample ticket. No new remote integrations or data
persistence are introduced in this design phase. Live ticket updates, scoring
rules, audit execution, and threshold configuration remain future implementation.

## Plugin development

The standalone entry point is `/tools/acgen/index.html`. There is no build step or
runtime dependency installation. Serve the repository with the AEM CLI below, or
any local static server for standalone testing.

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

The optional Jira panel connects directly to Atlassian's official Streamable HTTP
MCP server, `https://mcp.atlassian.com/v2/mcp?tools=all`, using the browser MCP SDK.
The `tools=all` option exposes paginated tool definitions so the plugin can inspect
the creation schema. It is not a VS Code-only MCP configuration.

1. Ask your Atlassian admin to enable **API token authentication** for the
   Atlassian MCP server. Your account must have access to
   `https://vjyramesh.atlassian.net` and permission to create issues.
2. Follow Atlassian's [scoped MCP token setup guide](https://support.atlassian.com/atlassian-ai-gateway/docs/configure-authentication-via-api-token/).
   Grant the MCP Jira read/write scopes needed by `createJiraIssue`
   (`read:jira:agent-interface` and `write:jira:agent-interface`) and site discovery
   as directed by Atlassian. Do not enter your account password.
3. Click the **workspace settings gear** at the top of the plugin (or **Jira
   connection settings** inside the creation modal). Enter your Atlassian
   email and scoped token in **Atlassian MCP connection**, then click **Connect
   and test Jira**. This only discovers tools and verifies access to the configured
   site; it does not create an issue. Connection errors remain visible in Settings.
4. Click **Back to AC creation** when opened from the creation modal, or return
   to Overview and click **Create AC & Jira ticket**. The connection,
   selected file, draft, and issue fields are preserved when switching views.
   Generate and review your criteria. Enter an existing Jira **project key**,
   an available **issue type** (for example Task or Story), and a summary.
   The plugin does not assume which project or issue types exist on your site.
5. Confirm the destination and draft, then click **Create Jira issue**.
   The edited draft becomes the description of **one** issue. It does not create
   subtasks, update existing issues, upload the original PDF/Word file, or populate
   custom acceptance-criteria fields.
6. Follow the returned issue link. Within the current page session, creation is locked after a write attempt,
   including failures where the outcome is uncertain. Check Jira for duplicates
   before explicitly allowing another creation. No automatic write retry is made.

The plugin checks the server-advertised schema and reports unsupported required
fields rather than silently dropping them. Jira project-specific required fields
may still cause rejection. Drafts sent to Jira are limited to 32,000 characters.

Jira credentials are held only in page memory, never saved to browser storage or
sent to Gemini or DA. The token field clears after connection; the connection
holds its authorization header in memory until disconnected. **Disconnect and
clear Jira credentials** and **Clear all** remove the local connection. They do
not revoke the token on Atlassian; revoke development tokens after testing.
Never paste credentials into source code or chat. This direct-token mode is for
development only. Use OAuth and approved credential handling for production.

Allow access to `esm.sh` (Spectrum and MCP modules), `cdn.jsdelivr.net` (Word
reader), and `mcp.atlassian.com` in your development network/CSP. These browser
libraries execute within the plugin; use only approved dependencies and
non-sensitive development data. Atlassian's browser CORS, network/IP policies,
MCP scopes, and admin permissions must permit the connection.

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

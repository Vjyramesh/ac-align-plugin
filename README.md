# Acceptance Criteria Studio

A DA.live library plugin that uses Google Gemini to turn meeting notes into
component/block details, implementation tasks with acceptance criteria, viewport
requirements, design details, and open questions.

## Plugin development

The standalone entry point is `/tools/acgen/index.html`. There is no build step or
runtime dependency installation. Serve the repository with the AEM CLI below, or
any local static server for standalone testing.

1. Open `http://localhost:3000/tools/acgen/index.html` when using the AEM CLI.
2. Enter a development Gemini API key and a model ID available to that key
   (the editable initial value is `gemini-2.5-flash`; change it if unavailable).
3. Paste meeting notes and optional design/viewport context. Design links are
   references only: the plugin does not fetch links or inspect design files.
4. Confirm permission to send that input to Google and generate a draft.
5. Review the preview, edit the draft if needed, and copy or download it.
   Inside the DA library, you can also import the selected document text and
   insert the reviewed draft at the editor cursor. Input changes mark the draft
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

The API key, notes, and draft are held only in the current page; they are not
stored in local/session storage or committed. **Clear all** clears them. Requests
go directly to Google's Gemini REST API over HTTPS, using `x-goog-api-key`
rather than a URL parameter. DA authentication tokens are never sent to Google.
Only the entered title, notes, and design context are sent, after explicit consent.
Do not use confidential/personal information or a production API key.

A browser API key is visible in developer tools and cannot be kept secret.
Restrict the key to the Gemini API and your development origins, apply quotas,
and revoke it after testing. Review Google's applicable data-handling terms.
Before production, replace the direct request with an authenticated server-side
proxy, secret management, authorization, rate limits, and approved data policies.

### Plugin validation

```sh
node --test test/acgen.test.cjs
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

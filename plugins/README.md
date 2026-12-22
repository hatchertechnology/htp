# HTP ChatGPT plugin

The private HTP plugin is saved to the owner's ChatGPT account and verified in
the Installed plugins list:

[HTP in ChatGPT](https://chatgpt.com/plugins/plugins_6ae543b9ac44819199c48c1c6c6cf351)

- Plugin ID: `plugins_6ae543b9ac44819199c48c1c6c6cf351`
- Version: `1.2.0` (published 2026-12-22 from the plugin page's Edit view; its
  release ID was not read back)
- Visibility: private, personal account
- Components verified in saved release: one managed App dependency and three skills

Source is in `htp/`. The account service normalizes the publisher to the verified
creator, Kerry Hatcher; the local manifest follows that saved identity.

## Use

HTP binds to the managed App created on 2026-12-22 for the API's current
address (`https://htp-api.hatchtech.dev/mcp/secured`). Its connection plugin is
named **HTP connection**; the App inside it keeps its creation name,
**HTP data connection**. The earlier App pointed at the retired Fly host, could
not be re-addressed, and was deleted on 2026-12-22 after release 1.2.0 moved
the plugin to the new App. A `list_websites` call from a ChatGPT chat returned
both websites through the new App.

- App ID: `asdk_app_6b2a262893d88191a4cdc569fed34891`
- Connection plugin: `plugin_asdk_app_6b2a262893d88191a4cdc569fed34891`
- [Connection settings](https://chatgpt.com/plugins/plugin_asdk_app_6b2a262893d88191a4cdc569fed34891)
- Existing HTP skill plugin identity is unchanged.

Complete **Connect HTP connection** in ChatGPT, then approve access on HTP.
After authorization, select HTP in a fresh chat and verify `list_websites` and
`website_saved_data` before claiming evidence coverage.

Version 1.0.0 uploaded a portable MCP declaration but did not provision the
managed ChatGPT App connection. Its skills loaded while data tools were absent.
A desktop `codex mcp login` signs in a separate desktop connection and does not
repair that cloud binding. Version 1.0.1 replaces the unactivated direct MCP
entry with the verified App dependency. The App owns the existing remote
endpoint, dynamic OAuth client registration, PKCE and refresh-token settings.
No credentials are included in the package.

After the owner completed browser authorization on October 30, 2026
(America/New_York), the managed ChatGPT connection exposed its MCP tools.
Authenticated `list_websites` calls traversed both pages and returned all four
websites. Live `website_saved_data` calls read source inventories (15 for
`www.civpulse.org`, 15 for `www.dreamcleanmacon.com`, 12 for `www.joinjulia.com`,
and 14 for `www.kerryhatcher.com`), a full saved analytics snapshot for each,
and profile-change history (currently empty). Repository-history calls also
succeeded for every website. This verifies connection and data access; it is
not a completed SEO review or an exhaustive traversal of every history page.
The endpoint's separate OAuth and data tests are described in
`../docs/mcp-seo.md`.

## Update

For a small change, open the plugin page, choose **Edit** from the menu, change
the file under **Advanced**, then **Save and publish**; the service picks the
next version. Release 1.2.0 was made this way.

For a full package, take the contents of `htp/` as one plugin, excluding this
README. Validate its JSON, skill frontmatter, contained references, and assets;
inspect the archive. Use Plugin Creator's update flow with the existing plugin
ID and a freshly read current release ID. Preserve private visibility and do
not create a duplicate.
The server stores compatibility manifests automatically alongside the portable
root manifest and MCP configuration.


## Website management release 1.1.0

Private release `pluginrel_6ae69545088481919a3ec8450b356222` adds the
`website-management` skill and updates SEO guidance for Bing and Seosmith.
The original managed App dependency, private audience, presentation and plugin
identity are preserved. Source read-back confirmed all three skills and the App
binding. The API exposes 18 protected tools: website CRUD, GA4 and Business Profile
bindings, report registration, Seosmith history/detail/import, provider connection
status/disconnection, indexed URL inspection, and the original saved-data and
repository tools. OAuth consent remains interactive. Hosts caching MCP discovery
may need a new chat or connection refresh to display the new tools.


Deployment verification (2026-11-01 UTC): API image
`deployment-01M6ABDT1EFGZEJRQV0GK6Q6DB` and web image
`deployment-01M6ABDX9NT9M1C975W9J51TK4` passed Fly health checks. An existing
non-production test account authenticated normally; all website data changes
went through the live protected MCP endpoint. Discovery returned 18 tools.
Disposable-record create/read/rename/delete, duplicate conflicts, GA4 link/unlink,
empty audit history and invalid-import handling passed, as did both provider
connection status reads. The disposable record was deleted and its absence
verified. No provider was disconnected. These checks confirm live server behavior;
this already-open chat's cached connector tool inventory was not refreshed.

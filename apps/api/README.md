# API provider operations

MCP provider tools and the REST provider connection routes share one path:
native provider management in this API. The former web management bridge, which
forwarded the owner's bearer token to the dashboard host, was removed (#138).
No setting selects a web host any more.

While `HTP_ROLLOUT_PROVIDER_OAUTH` is not `true`, provider connection status,
disconnect and URL inspection answer `provider_unavailable` (HTTP 503) for a
signed-in caller and `unauthorized` (401) otherwise. No request leaves the API.

Native Google/Bing consent migration is opt-in and held by default. See
[PROVIDER-OAUTH.md](PROVIDER-OAUTH.md) for the static-browser contract, required
Fly callback registrations, matching legacy grant keys, and handshake routing
limits before activation.

With `HTP_ROLLOUT_PROVIDER_OAUTH=true`, provider status/disconnect and Google
owner URL Inspection use Rust directly for REST and MCP. The held gate refuses
them as described above. See [PROVIDER-OAUTH.md](PROVIDER-OAUTH.md) for native contracts,
legacy-cookie migration, the required consent-fence migration, and remaining
singleton/no-auto-stop qualification. Rollout and Fly configuration remain held.

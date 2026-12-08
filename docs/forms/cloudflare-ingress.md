# Cloudflare tunnel Forms ingress

Visitor submissions reach the API directly: browser → Cloudflare → Cloudflare
Tunnel → ingress controller → API. There is no forwarder Worker and no shared
secret. The API takes the visitor address from `CF-Connecting-IP`.

## Configuration

```sh
FORMS_INGRESS_MODE=cloudflare
FORMS_TRUST_CLOUDFLARE_TUNNEL=verified
```

Both are required. `FORMS_TRUST_CLOUDFLARE_TUNNEL=verified` is the operator's
assertion that the deployment below holds, like `FORMS_TRUST_FLY_PROXY=verified`
for Fly. It isn't checked automatically. With the mode set but the assertion
missing, or with an unknown mode, ingress fails closed (opaque 503). The Fly
assertion never selects this mode, and this mode never reads `Fly-Client-IP`,
`X-HTP-Client-IP`, `X-Forwarded-For` or `X-Real-IP`. A missing, repeated or
unparsable `CF-Connecting-IP` fails closed. At startup the API logs a line
saying that it trusts `CF-Connecting-IP`.

## Why the header can be trusted here

The [forwarder](forwarder.md) analysis rejected `CF-Connecting-IP` because the
API then ran on Fly, which anyone could reach directly. Behind a tunnel the
premise is different:

- **The origin is reachable only through Cloudflare.** The API has no public
  address. Its route accepts connections only from the tunnel's connector pods
  (an IP allowlist kept equal to the ready connectors), and a network policy
  admits only the ingress controller to the API.
- **Cloudflare sets the header at its edge** for requests to the proxied
  hostname ([Cloudflare HTTP headers](https://developers.cloudflare.com/fundamentals/reference/http-headers/)).
  A client-supplied `CF-Connecting-IP` never reaches the origin: in the
  December 8, 2026 check, Cloudflare rejected every such request with
  `error code: 1000` (HTTP/1.1 and HTTP/2, IPv4 and IPv6).
- **Other Cloudflare customers' Workers can't choose the value.** For
  cross-zone Worker subrequests, Cloudflare sets `CF-Connecting-IP` to the
  fixed Worker address `2a06:98c0:3600::103`. All such traffic shares one
  rate-limit key. Only Workers in this zone could set the header, and they are
  under the owner's control.
- **The address is only a rate-limit key.** It is hashed with
  `FORMS_IP_HASH_KEY` and never used for authorization. Per-form and global
  limits, origin checks and CORS apply as in every other mode.

## Requirements before and during use

1. There is no other path to the API: no public load balancer, NodePort, host
   port or second ingress route without the connector-only allowlist. If one is
   added, switch this mode off first.
2. The hostname stays proxied (orange cloud). A DNS-only record would bypass
   Cloudflare.
3. No other CDN or proxy sits in front of Cloudflare for this hostname.
4. After enabling, post to an invalid form id (it charges the client window,
   then returns 404 without creating a submission). Check that a plain request
   charges the window for your real address, and that a request with a forged
   `CF-Connecting-IP` is rejected by Cloudflare or charges your real address,
   never the forged one.

If any of these stops holding, unset `FORMS_INGRESS_MODE`; ingress then fails
closed.

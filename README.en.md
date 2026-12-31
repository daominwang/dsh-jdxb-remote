# dsh-jdxb · Private remote access plugin for DeepSeek Harness

[中文 README](README.md) · [Android client](https://github.com/daominwang/dsh-jdxb-remote-app) · [Architecture](docs/architecture.md)

`dsh-jdxb` is a **single-owner, private remote-access plugin** for [DeepSeek Harness (DSH)](https://github.com/deepseek-ai). It exposes the DSH web service running on your computer through one controlled ingress protected by your own access key and signed session cookie, so you can keep using that DSH from a phone or another computer.

> **Status: experimental preview, published on npm as [`dsh-jdxb`](https://www.npmjs.com/package/dsh-jdxb) (`beta` tag).** This repository is a fork of the MIT-licensed upstream [dsh-uumit-remote](https://github.com/uumit-ai/dsh-uumit-remote) that uses 节点小宝 (NodeBabyLink, formerly referred to internally as JDXB) as its default remote-access path. The npm package name and internal configuration keys remain `dsh-jdxb` / `jdxb` for compatibility. Read the [security model](#security-model) and [known limitations](#known-limitations) before deploying it.

## Features

- **Single owner, private by design.** One high-entropy access key grants full remote control of this DSH. There are no multi-user accounts, invitations, per-person grants or public mode.
- **Two ingress modes**
  - `loopback` (default): listens only on `127.0.0.1:<ingressPort>`; you provide HTTPS at an external gateway or mapping layer.
  - `jdxb-mesh` (explicit opt-in): binds `0.0.0.0:<ingressPort>` for access over a private virtual-network IPv4 address in `100.64.0.0/10` (for example, a NodeBabyLink / 节点小宝 mesh). No direct public port mapping is required.
- **Managed from the local plugin details page.** View and copy the actual login URL, set or randomly generate the access key, and change the listening port.
- **No UUMit dependency by default.** The default mode does not contact the UUMit control plane, does not load frp, and does not inject the old pairing/invitation/sharing UI. No mesh IP is hard-coded in plugin code.
- **Plain JavaScript, zero runtime dependencies.** Node.js and a compatible DSH host are all you need.

NodeBabyLink (节点小宝) is only the transport you provide. This project does not call any of its APIs, does not need its AppKey/Token, and is not affiliated with or endorsed by DeepSeek, UUMit or NodeBabyLink.

## Architecture

```text
Phone / other computer (browser or Android app)
  │ HTTPS external mapping, or HTTP inside the virtual network
  ▼
JdxbCarrier (src/carrier/jdxb)
  │ Node http.Server: 127.0.0.1 only in loopback mode; 0.0.0.0 in mesh mode
  ▼
JdxbIngress (src/ingress/jdxb)
  │ access key → signed session cookie; only /__jdxb/login and /__jdxb/session are reachable unauthenticated
  │ strips spoofed forwarding/identity headers; proxy gate validates Origin after auth
  ▼
Upstream LoopbackProxy + InnerAuth + gate (src/proxy)
  │ authenticates to local DSH with DSH's own internal credentials
  ▼
Local DSH web origin (loopback only)
```

See [docs/architecture.md](docs/architecture.md) for module boundaries.

## Requirements

| Item | Requirement |
| --- | --- |
| Node.js | `^22.19.0 || >=24.0.0` |
| DSH | Declares `>=0.2.1-rc.2`. The settings cards rely on DSH 0.3 capabilities such as `configForms` and `configEditor`; older hosts fail closed. |
| Network | Loopback mode needs an HTTPS entry you provide in front of the local loopback port. Mesh mode needs every device on the same private virtual network. |
| Build | None. No runtime or development dependencies. |

## Installation

The plugin is published on npm as `dsh-jdxb`; the current preview is available under the `beta` tag. Install it through the DSH Desktop plugin manager, or build/load it from source. Plugin command syntax differs between DSH versions — the following are examples only; check your DSH documentation or plugin manager.

```bash
# Example: install the npm preview
dsh plugin --profile web add dsh-jdxb@beta

# Or install from source: clone the repository, then link the working tree
git clone https://github.com/daominwang/dsh-jdxb-remote.git
cd dsh-jdxb-remote
dsh plugin --profile web add link:<absolute-path-to-this-repository>
# Restart dsh web, or reload the plugin in DSH Desktop
```

The bundled [cordis.patch.yml](cordis.patch.yml) inserts only this plugin with `mode: jdxb`.

## Quick start

1. **Choose and prepare the ingress.**
   - **Loopback (default):** point your own HTTPS gateway/reverse proxy at `127.0.0.1:<ingressPort>`. The plugin does not terminate TLS.
   - **Mesh:** join the computer and phone to the same NodeBabyLink private network, then explicitly enable `jdxb-mesh`.

2. **Configure the local entry.** Replace every placeholder with your own value; never commit real keys or addresses. Example profile configuration (the plugin id remains the upstream `uumit-remote`):

   ```yaml
   - id: uumit-remote
     name: 'dsh-jdxb'
     config:
       mode: jdxb
       jdxb:
         network: jdxb-mesh
         ingressHost: '0.0.0.0'
         ingressPort: 18443
         publicUrl: 'http://<your-computer-mesh-ip>:18443'
         sessionTtlSec: 43200
   ```

   Environment variables `JDXB_NETWORK`, `JDXB_INGRESS_HOST`, `JDXB_INGRESS_PORT`, `JDXB_PUBLIC_URL` and `JDXB_SESSION_TTL_SEC` override the corresponding fields when non-empty. When `JDXB_INGRESS_PORT` or `JDXB_PUBLIC_URL` is non-empty, the port controls in the details page become read-only and runtime ignores edits there.

   - Set a fixed non-zero `ingressPort` for real use. The code default `0` requests an ephemeral port and exists only for tests and legacy compatibility.
   - `publicUrl` must be the origin the browser actually visits: `https://…`, or in `jdxb-mesh` mode only `http://<canonical IPv4 in 100.64.0.0/10>:<same port>`. Do not use the desktop's own loopback origin.

3. **Open the plugin details page in local DSH.** Under Plugins → 节点小宝 Remote Access (`dsh-jdxb`), view or copy the effective login URL (`publicUrl + /__jdxb/login`). On a fresh install with no key source at all, a random high-entropy key is generated and persisted through DSH configuration. You can also enter one or generate another. Remote pages can only submit the key to sign in; they cannot read it or edit ingress settings.

4. **Sign in remotely.** Open the full login URL from the details page on the phone or other computer and enter the access key. Sessions last 12 hours by default.

## Access key and ingress port

- **Key precedence:** non-empty managed `jdxb.managedAccessSecret` > non-empty `JDXB_ACCESS_SECRET` > non-empty `JDXB_ACCESS_SECRET_FILE` > `accessSecretFile` > inline `accessSecret`. If a source exists but is invalid, startup fails closed; it is never silently replaced or regenerated.
- **Strength policy:** at least 32 Unicode code points, no whitespace/control characters, at least 8 distinct characters and Shannon entropy of at least 100 bits. Random generation uses 32 CSPRNG bytes encoded as 64 lowercase hex characters.
- **Storage:** the managed key is written by DSH `configEditor` into the active profile's Cordis YAML as `jdxb.managedAccessSecret`. It is stored in **plaintext**, protected only by your user-directory permissions. Do not sync, commit or share your profile configuration.
- **Rotation:** saving a new key takes effect immediately; the old key and old signed sessions fail on their next request. Already-established, continuously active WebSockets/long-lived connections are not guaranteed to be cut immediately.
- **Port changes:** the details page accepts a decimal port `1..65535`. One atomic save updates `ingressPort` and `publicUrl` (same scheme/host, new port only); the host stops the old listener and rebuilds on the new port. If the port is occupied, it fails closed without falling back or retrying. After freeing the port, save the same port again to trigger one controlled retry.

See [docs/access-key.md](docs/access-key.md) and [docs/ingress-port.md](docs/ingress-port.md) (Chinese).

## Configuration reference

| Key (`jdxb.*`) | Environment | Default | Notes |
| --- | --- | --- | --- |
| `network` | `JDXB_NETWORK` | `loopback` | `loopback` or `jdxb-mesh` only |
| `ingressHost` | `JDXB_INGRESS_HOST` | `127.0.0.1` for loopback; `0.0.0.0` for mesh when omitted | Loopback accepts only the literal `127.0.0.1`; mesh accepts `0.0.0.0` or `127.0.0.1` |
| `ingressPort` | `JDXB_INGRESS_PORT` | Code default `0` (ephemeral; tests/compatibility only) | Startup schema accepts integers `0..65535`; use a fixed `1..65535` for real ingress |
| `publicUrl` | `JDXB_PUBLIC_URL` | None (required when ingress is enabled) | Must be an origin with no path/query/hash/userinfo; plain `http://` only for loopback or mesh private IPv4 |
| `sessionTtlSec` | `JDXB_SESSION_TTL_SEC` | `43200` | Integer `1..2592000` seconds |
| `managedAccessSecret` | — | Generated on fresh install with no source | Managed from the details page; never put it in docs or logs |
| `accessSecret` | `JDXB_ACCESS_SECRET` | None | Legacy inline source; not recommended |
| `accessSecretFile` | `JDXB_ACCESS_SECRET_FILE` | None | Legacy file source; POSIX requires owner-only mode such as `0600`. Windows only checks for a regular file; ACL strength is not verified |

Unknown ordinary `jdxb` keys are ignored. Permission-related keys such as `mode`, `tier`, `visibility` and `allowPublic` accept only omission or `private`; other values and related environment variables are rejected. Legacy UUMit/frp settings (`apiBase`, `serviceName`, `autoConnect`, `UUMIT_*`) do not belong to the default mode.

## Security model

- **Single-owner authorization.** Unauthenticated requests never reach the proxy or DSH. Successful sign-in sets a signed `HttpOnly; SameSite=Strict; Path=/` session cookie with `Secure` on HTTPS (not on mesh HTTP, because browsers do not send Secure cookies over plain HTTP).
- **Minimal unauthenticated surface.** Only the login page and `POST /__jdxb/session` are reachable before authentication. Remote `x-uumit-*`, `Forwarded`, `X-Forwarded-*`, `X-Real-IP`, `Via`, `Proxy-*` and similar headers are stripped. After authentication, only single-value `private/owner` compatibility metadata is synthesized; remote cookies/identities are not forwarded to DSH.
- **DSH credentials stay local.** The reused proxy authenticates to DSH on loopback with DSH's own credentials. Remote clients only hold the plugin's session cookie.
- **Management data is local-only.** `/jdxb-remote/api/status` and `/jdxb-remote/api/access-key` are readable only by the local owner, send `no-store`, and are rejected (403/401) through the remote ingress.
- **Loopback is the safe default.** The carrier binds `127.0.0.1` only; plain HTTP is allowed only for loopback hosts. Use HTTPS for public mappings.
- **Mesh is an explicit relaxation.** Binding `0.0.0.0` makes the listener visible on every local interface, not only the virtual adapter. With plain HTTP, the access key and cookie are not encrypted on the plugin's listener hop; confidentiality depends on the private network and its members. Use the host firewall to restrict the ingress port to mesh sources where possible. Do not use this over untrusted shared networks and never expose the plain-HTTP listener directly to the public internet.
- **Fail closed.** Invalid configuration, missing host capabilities or an occupied port never downgrade to unauthenticated access or fall back to UUMit/frp.
- **Legacy mode.** Only an explicit `mode: uumit` loads the upstream control plane, proxy and old UI. It may read legacy credentials and contact remote services. It is not the default, is not validated by this fork and is not recommended for new deployments.

## Known limitations

- **Experimental preview.** APIs, configuration and documentation may change. Provided as-is, without warranty.
- **Real external networks are your acceptance test.** Automated tests use local loopback, mock gateways and isolated subprocesses. They do not prove that a particular NodeBabyLink public mapping, DNS/TLS setup or real phone-to-desktop path works. Test it in your own environment.
- **Known upstream defect DEFECT-JDXB-UPSTREAM-01.** If DSH disconnects after sending response headers, the reused upstream `LoopbackProxy` does not promptly tear down the downstream response and the client may hang until its own timeout. Later requests still work. This fork does not fix it.
- **One owner only.** No multi-user accounts, invitations, per-person grants or revocation. The access key equals full owner authority. Rotation does not force-close active long-lived connections.
- **No TLS termination.** Your external gateway must provide HTTPS. Do not use mesh HTTP on untrusted networks.
- **Plaintext key at rest.** `managedAccessSecret` lives in a user-profile YAML file, not a hardware vault. Protect the local account and profile directory. Windows ACL strength for secret files is not verified.
- **Separate Android app.** See [dsh-jdxb-remote-app](https://github.com/daominwang/dsh-jdxb-remote-app). Its signed APKs are distributed only from that repository's GitHub Releases.

## Development and tests

Requires Node.js 22.19+ or 24+. Tests use only Node built-ins:

```bash
npm test                 # unit and integration tests
npm run test:jdxb        # isolated subprocess end-to-end tests for 节点小宝
npm run selfcheck:jdxb   # local simulated-link self-check
node scripts/check-compat.mjs
```

`npm run test:frps` is an optional legacy frp protocol test requiring an external frps binary. Run the main tests, compatibility check and `npm pack --dry-run` locally on Node.js 22.19 and 24; this repository does not ship CI/workflow configuration. Passing local simulations is not a substitute for real-network acceptance.

## License and attribution

Modified from [dsh-uumit-remote](https://github.com/uumit-ai/dsh-uumit-remote), Copyright © 2026 UUMit, under the MIT License. The upstream copyright and permission notice are retained in [LICENSE](LICENSE) and [NOTICE](NOTICE). The Android client is a separate repository with its own versioning and license.
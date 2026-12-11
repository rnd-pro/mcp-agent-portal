# Model pool provider

The `model-pool` plugin connects the portal to a model pool gateway (repository `rnd-pro/model-pool-gateway-poc`): a local OpenAI-compatible service that answers virtual models such as `pool/free` from named pools of routes across providers (OpenRouter, NVIDIA NIM, other compatible APIs), with free or owner-authorized paid policies, capability routing, budgets, rate windows and failover. The gateway knows nothing about projects or tasks; providers, credential references and pools live in its own config (see the gateway README).

The pools reach the portal in two ways:

- Agentic chats and Resource Groups: the plugin publishes the gateway's virtual models as OpenCode models `model-pool/<virtual model>` (for example `model-pool/pool/free`). OpenCode, run by Agent Pool, owns the tool loop and talks to the gateway as a standard compatible provider; the gateway sends turns that carry tools only to routes known to support tool calling. They appear in the OpenCode model lists of the chat composer and Resource Groups.
- The adapter type `model-pool`: one prompt in, one completion out, no tools or session. Anything that takes an adapter type can use it: `POST /api/adapter/run`, the Telegram plugin's `adapterType`, and other plugins through `portalAPI.adapterPool`.

## Configuration

In the portal config (`~/.agent-portal/agent-portal.json`, or `PORTAL_CONFIG_PATH`):

```json
{
  "plugins": {
    "model-pool": {
      "url": "http://127.0.0.1:4120",
      "model": "workspace/free-auto",
      "tokenEnv": "MPG_TENANT_HARNESS_TOKEN",
      "timeoutMs": 120000,
      "service": {
        "entry": "/path/to/model-pool-gateway-poc/src/index.js",
        "config": "/path/to/gateway.json"
      }
    }
  }
}
```

- Every key is optional; the values above (without `service`) are the defaults.
- Without `service` the plugin only attaches to a gateway someone started (`node src/index.js --config ...` in the gateway repository). It never stops a gateway it did not start.
- With `service` the plugin starts the gateway when nothing answers at `url` (loopback URL with a port only), with `--state` and `--ledger` in `<settings dir>/model-pool/` unless `service.state` / `service.ledger` say otherwise, and stops it on shutdown. The gateway also stops itself when the backend that started it is gone. Backends that share the settings file (desktop app, terminal portal) share that one gateway.
- The gateway's own config (`gateway.json`) holds the providers, pools, routes and the tenant limits; see the gateway README. A tenant with `"pools": ["free", "agentic"]` gets the virtual models `pool/free` and `pool/agentic`.
- When the gateway answers, the plugin writes `<settings dir>/model-pool/provider.json`: the gateway URL, the token env name and each virtual model with its tool support and smallest known context. It holds no token. It is refreshed on every status request and removed when the plugin stops. The Agent Pool runner reads it, declares the provider in its process-local OpenCode config with an `{env:...}` key reference, passes the token only in the child environment and runs OpenCode with `--standalone`.

## Credentials

- Tenant token: `tokenEnv` from the backend environment, else `<settings dir>/model-pool/tenant-token`. When the plugin starts the gateway and neither exists, it creates that file (random, 0600, directory 0700) and hands the token to the gateway in its environment only. To run the gateway yourself with the same token, export the file's content as `MPG_TENANT_HARNESS_TOKEN` in that shell.
- Provider keys never pass through the portal. The gateway config names them by reference (`credential.env`, `credential.keychain`), one per provider shared by every pool, and the gateway reads them from its environment (inherited from the backend when the plugin starts it) or from the macOS Keychain.

## Status

The OpenCode card in Settings shows "Model pool connected" with the number of published models and how many support tool calling.

`GET /api/model-pool/status` (loopback only) shows the gateway mode (`owned`, `attached`, `unavailable`), its pid, where the token comes from (`env`, `file`, `missing`, never the value), and the gateway's pool view: each route admitted or the reason it is not (`not_free`, `free_unproven`, `credential_missing`, `tools_unknown`, ...), route health and backoff, provider windows and the tenant's usage today.

A run result carries the route provenance: `provenance.routeProvider`, `routeModel`, `attempts`, `fallback` and the gateway's provenance `id`, which matches the gateway ledger line.

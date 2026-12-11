# Model pool provider

The `model-pool` plugin connects the portal to a model pool gateway (repository `rnd-pro/model-pool-gateway-poc`): a local OpenAI-compatible service that answers a virtual model such as `workspace/free-auto` from a pool of free-only routes, with $0 admission, budgets, rate windows and failover. The plugin registers the adapter type `model-pool`, so anything that takes an adapter type can use the pool: `POST /api/adapter/run`, the Telegram plugin's `adapterType`, and other plugins through `portalAPI.adapterPool`.

The adapter is one prompt in, one completion out: no tools, no session, no MCP. It is meant for summaries, classification, drafts and replies. Agentic chats keep using the CLI providers of Agent Pool; `model-pool` is not offered in the chat composer for that reason.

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
- The gateway's own config (`gateway.json`) holds the providers, pools, routes and the tenant limits; see the gateway README.

## Credentials

- Tenant token: `tokenEnv` from the backend environment, else `<settings dir>/model-pool/tenant-token`. When the plugin starts the gateway and neither exists, it creates that file (random, 0600, directory 0700) and hands the token to the gateway in its environment only. To run the gateway yourself with the same token, export the file's content as `MPG_TENANT_HARNESS_TOKEN` in that shell.
- Provider keys never pass through the portal. The gateway reads them from its environment (inherited from the backend when the plugin starts it) or from the macOS Keychain (`keychainService` in the gateway config).

## Status

`GET /api/model-pool/status` (loopback only) shows the gateway mode (`owned`, `attached`, `unavailable`), its pid, where the token comes from (`env`, `file`, `missing`, never the value), and the gateway's pool view: each route admitted or the reason it is not (`not_free`, `credential_missing`, ...), route health and backoff, provider windows and the tenant's usage today.

A run result carries the route provenance: `provenance.routeProvider`, `routeModel`, `attempts`, `fallback` and the gateway's provenance `id`, which matches the gateway ledger line.

# mcp-wrap — any web MCP server as REST + a typed TS SDK

**Status:** v1 (authless + static-header upstreams). OAuth upstreams documented below, not implemented.
**Prior art:** kestrel ADR-0034 — the Robinhood broker face is "OAuth + REST via the connected Robinhood MCP"; its ruling is that an MCP is a fine *transport behind* a typed seam, never the seam itself. mcp-wrap generalizes that ruling into an apis.do-module primitive (studio issue #6: integrates.do wraps aggregator platforms; direct API > Composio > Zapier are faces of one G3 integration abstraction — a web MCP is one more face).

## What it does

Given a web-based (streamable-HTTP) MCP server, the `mcpWrap` convention discovers its tools (`initialize` + `tools/list`, lazily, cached per isolate with a TTL) and projects them as:

| Face | Route | Notes |
|---|---|---|
| Wrap info | `GET /` | upstream, serverInfo, tool count, links |
| Discovery | `GET /tools` | tool name, `operationId` (= tool name), camelCase `opName`, input/output JSON Schemas, REST route |
| REST | `POST /tools/{toolName}` | body = tool arguments; result envelope carries `content` blocks + `structured` when the upstream returns `structuredContent` |
| OpenAPI | `GET /openapi.json` | OpenAPI 3.1; one operation per tool, `operationId` = tool name, requestBody schema = the tool's `inputSchema` |
| Typed TS SDK | `GET /sdk.ts` | generated, dependency-free client; interfaces derived from each tool's JSON Schemas; methods are camelCase tool names hitting the REST face |

```typescript
import { API } from '@dotdo/api'

export default API({
  name: 'my-api',
  mcpWrap: {
    '/cloudflare-docs': { upstream: 'https://docs.mcp.cloudflare.com/mcp' },
  },
})
```

Fail-closed: an unreachable upstream or JSON-RPC error → typed `502` envelope; a tool-level `isError` → `422`; unknown tool → `404` pointing at `GET /tools`. A failed discovery never poisons the cache — the next request retries.

## Where it sits (G-ladder)

The wrap is a **G3 primitive**: transport adaptation (MCP ⇄ REST/SDK), no product opinion. Products (G4 projections — apis.ax, per-domain properties) mount it under their own prefix and add auth, pricing, and taste. The same primitive is the rail integrates.do uses to wrap aggregator platforms that white-label as MCP (Zapier, Composio): the upstream URL differs; the seam does not.

## The auth story (documented, NOT implemented in v1)

Three upstream auth classes:

1. **Authless** (v1, implemented) — the demo class. No credential; wrap freely. Example: Cloudflare docs MCP.
2. **Static credential the deployer holds** (v1, implemented) — `upstream.headers: { authorization: 'Bearer …' }` sourced from a Worker secret. The wrap forwards the header on every upstream request; it never mints, refreshes, or exchanges anything. This covers API-key MCPs and pre-provisioned service tokens.
3. **OAuth / user-consent MCPs** (v2, documented only) — the Robinhood shape from ADR-0034, and the general connections-v1 ceremony (the vin pattern, per the studio issue #6 ruling):

   ```
   link_…  →  user-interactive auth ceremony at the provider  →  conn_…  →  posted evidence
   ```

   - The **connections service** (not the wrap) runs the ceremony: it issues a `link_…` token, walks the user through the provider's OAuth consent, stores the grant, and mints a durable `conn_…` connection id with posted evidence of the grant's scope.
   - The wrap's config gains `connection: { service, connId }`. Per request, the wrap resolves a **live short-lived access credential** from the connections service by `conn_…` id and attaches it to the upstream MCP call. The wrap **never stores a refresh token and never sees the ceremony** — it is a credential *consumer*, exactly as the kestrel live gate consumes a client-granted OAuth session without holding custody of it.
   - MCP-specific wrinkle: many OAuth MCPs implement the [MCP authorization spec] (OAuth 2.1 + resource-server metadata at `/.well-known/oauth-protected-resource`). The connections-v1 ceremony maps onto it directly: discovery of the auth server is part of link-time ceremony; the `conn_…` grant stores the token endpoint + refresh grant; per-request resolution returns a bearer for the MCP endpoint.
   - Failure posture is inherited from ADR-0034: an expired/revoked `conn_…` is a **loud typed error** (`CONNECTION_REVOKED`), never a silent anonymous retry.

   In v1, passing `connection` **throws at construction** (`CONNECTION_AUTH_NOT_IMPLEMENTED`) — fail closed rather than pretend.

## Non-goals

- **Not an MCP server** — `@dotdo/api` already has the `mcp` convention for serving tools; mcp-wrap is the inverse (consuming a remote server). The two compose: a worker can wrap an upstream MCP *and* re-serve selected tools through its own `/mcp` endpoint, but that re-serving is a product decision, not this primitive.
- **No re-shaping of tool semantics** — the wrap is a transmitter, never a re-pricer (ADR-0034 language): tool names, schemas, and results pass through unmodified; the allowlist (`tools: [...]`) can narrow, never rewrite.
- **No stdio/local MCPs** — web-based (streamable-HTTP) upstreams only; a stdio server needs a host process, which is out of scope for a Worker-mounted primitive.

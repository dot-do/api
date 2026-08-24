/**
 * Example: wrapping a remote MCP server as REST + a typed TS SDK (mcp-wrap convention)
 *
 * Demo upstream: the official Cloudflare docs MCP server — free, authless, web-based,
 * listed in the official MCP registry (registry.modelcontextprotocol.io entry
 * `com.cloudflare.mcp/mcp`, remote https://docs.mcp.cloudflare.com/mcp).
 *
 * Deploy this worker and you get, with zero handwritten routes:
 *
 *   GET  /cloudflare-docs                 → wrap info (upstream server, tool count)
 *   GET  /cloudflare-docs/tools           → discovered tools + their REST routes
 *   GET  /cloudflare-docs/openapi.json    → OpenAPI 3.1 (operationId = tool name)
 *   GET  /cloudflare-docs/sdk.ts          → generated dependency-free typed TS client
 *   POST /cloudflare-docs/tools/search_cloudflare_documentation
 *        { "query": "durable objects" }   → the tool's result envelope
 *
 * OAuth-ceremony MCPs (e.g. a brokerage MCP per kestrel ADR-0034) are NOT wired in v1:
 * they arrive via the connections-v1 ceremony — see docs/mcp-wrap.md.
 */

import { API } from '@dotdo/api'

export default API({
  name: 'mcp-wrap-example',
  description: 'Cloudflare docs MCP wrapped as REST + typed TS SDK',
  mcpWrap: {
    '/cloudflare-docs': {
      name: 'Cloudflare Docs',
      upstream: 'https://docs.mcp.cloudflare.com/mcp',
    },
  },
})

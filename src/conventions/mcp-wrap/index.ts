/**
 * # mcp-wrap — expose a remote MCP server's tools as REST routes + a typed TS SDK
 *
 * The G3 integration primitive extracted from kestrel ADR-0034: there, the Robinhood
 * broker face is "OAuth + REST via the connected Robinhood MCP" — an MCP is a fine
 * TRANSPORT behind a typed seam, but it must sit behind one, never replace it. This
 * convention generalizes that ruling: given any web-based (streamable-HTTP) MCP server,
 * the wrap discovers its tools and projects them as
 *
 *   1. **REST** — `POST /tools/{toolName}` per tool (operationId = tool name), plus
 *      `GET /tools` (discovery), `GET /openapi.json` (OpenAPI 3.1 where every tool is
 *      an operation), and `GET /` (wrap info).
 *   2. **A typed TS SDK** — `GET /sdk.ts` serves a generated, dependency-free client
 *      whose method types are derived from each tool's declared JSON Schemas.
 *
 * Discovery (initialize + tools/list) is lazy and cached per isolate with a TTL, so a
 * cold wrap costs one upstream handshake and warm calls cost exactly one upstream
 * tools/call. Fail-closed: an unreachable upstream, an RPC error, or a tool error each
 * surface as a typed error envelope — never a silent 200.
 *
 * ## Auth story (documented, NOT implemented in v1)
 *
 * v1 wraps FREE/AUTHLESS MCPs, or MCPs whose credential the deployer already holds as a
 * static secret (`upstream.headers` — e.g. `{ authorization: 'Bearer …' }` from a Worker
 * secret). OAuth-ceremony MCPs (the Robinhood shape) follow the connections-v1 grammar
 * (studio issue #6 ruling): `link_…` token → user-interactive auth ceremony at the
 * provider → durable `conn_…` connection id → posted evidence. Under that ceremony this
 * convention gains a `connection` config (`{ service, connId }`) and resolves a LIVE
 * short-lived credential per request from the connections service — the wrap never
 * stores a refresh token and never sees the ceremony itself. Passing `connection` in v1
 * throws at construction (fail closed) rather than pretending. See docs/mcp-wrap.md.
 */

import { Hono } from 'hono'
import type { Context } from 'hono'
import type { ApiEnv } from '../../types'
import { McpHttpClient, McpUpstreamError } from './client'
import type { McpHttpClientOptions, McpServerInfo, McpToolDescriptor } from './client'
import { generateSdkSource, toOpName } from './sdk'

export type { McpToolDescriptor, McpServerInfo, McpToolCallResult, McpHttpClientOptions } from './client'
export { McpHttpClient, McpUpstreamError } from './client'
export { generateSdkSource, schemaToType, toOpName, toTypeName } from './sdk'

export interface McpWrapUpstream {
  /** Streamable-HTTP MCP endpoint, e.g. https://docs.mcp.cloudflare.com/mcp */
  url: string
  /** Static headers for every upstream request (deployer-held credential; see auth story). */
  headers?: Record<string, string>
  /** MCP protocol version to negotiate (default 2025-03-26). */
  protocolVersion?: string
}

export interface McpWrapConnectionConfig {
  /** connections-v1 service binding/URL (NOT implemented in v1 — documented seam). */
  service: string
  /** Durable connection id (`conn_…`) minted by the connections-v1 ceremony. */
  connId: string
}

export interface McpWrapConfig {
  /** Display name of the wrap (defaults to the upstream host). */
  name?: string
  /** The wrapped MCP server. A bare string is shorthand for `{ url }`. */
  upstream: McpWrapUpstream | string
  /** Tool-list cache TTL in ms (default 5 minutes). 0 disables caching. */
  cacheTtlMs?: number
  /** Only expose these tools (allowlist by upstream tool name). Default: all. */
  tools?: string[]
  /** RESERVED (v1 throws): OAuth MCPs via the connections-v1 ceremony. See module doc. */
  connection?: McpWrapConnectionConfig
  /** Injectable fetch for tests. */
  fetchImpl?: typeof fetch
}

interface Discovery {
  serverInfo: McpServerInfo
  tools: McpToolDescriptor[]
  at: number
}

export function mcpWrapConvention(config: McpWrapConfig): Hono<ApiEnv> {
  if (config.connection) {
    throw new McpUpstreamError(
      'CONNECTION_AUTH_NOT_IMPLEMENTED',
      'mcp-wrap v1 wraps authless/static-header MCPs only. OAuth MCPs arrive via the connections-v1 ceremony (link_ → auth ceremony → conn_) — see docs/mcp-wrap.md. Remove `connection` or hold the credential as a static upstream header.',
    )
  }

  const upstream: McpWrapUpstream = typeof config.upstream === 'string' ? { url: config.upstream } : config.upstream
  const name = config.name ?? new URL(upstream.url).host
  const cacheTtlMs = config.cacheTtlMs ?? 5 * 60_000
  const allowlist = config.tools ? new Set(config.tools) : undefined

  const clientOptions: McpHttpClientOptions = {
    url: upstream.url,
    headers: upstream.headers,
    protocolVersion: upstream.protocolVersion,
    fetchImpl: config.fetchImpl,
  }

  // Per-isolate lazy discovery cache. A fresh client per discovery keeps session state coherent.
  let client = new McpHttpClient(clientOptions)
  let discovery: Promise<Discovery> | undefined

  const discover = (): Promise<Discovery> => {
    discovery ??= (async () => {
      const serverInfo = await client.initialize()
      const all = await client.listTools()
      const tools = allowlist ? all.filter((t) => allowlist.has(t.name)) : all
      return { serverInfo, tools, at: Date.now() }
    })().catch((err) => {
      // A failed discovery must not poison the cache — the next request retries.
      discovery = undefined
      client = new McpHttpClient(clientOptions)
      throw err
    })
    return discovery.then((d) => {
      if (cacheTtlMs > 0 && Date.now() - d.at > cacheTtlMs) {
        discovery = undefined
        client = new McpHttpClient(clientOptions)
        return discover()
      }
      return d
    })
  }

  const app = new Hono<ApiEnv>()

  const upstreamErrorResponse = (c: Context<ApiEnv>, err: unknown) => {
    if (err instanceof McpUpstreamError) {
      const status = err.code === 'TOOL_ERROR' ? 422 : 502
      return c.var.respond({
        error: { code: err.code, message: err.message, status, details: err.detail ? { detail: err.detail } : undefined },
        status,
      })
    }
    throw err
  }

  // Wrap info
  app.get('/', async (c) => {
    try {
      const d = await discover()
      return c.var.respond({
        data: {
          name,
          upstream: upstream.url,
          server: d.serverInfo,
          toolCount: d.tools.length,
        },
        links: {
          tools: new URL('tools', c.req.url.endsWith('/') ? c.req.url : c.req.url + '/').toString(),
          openapi: new URL('openapi.json', c.req.url.endsWith('/') ? c.req.url : c.req.url + '/').toString(),
          sdk: new URL('sdk.ts', c.req.url.endsWith('/') ? c.req.url : c.req.url + '/').toString(),
        },
      })
    } catch (err) {
      return upstreamErrorResponse(c, err)
    }
  })

  // Tool discovery (REST face of tools/list)
  app.get('/tools', async (c) => {
    try {
      const d = await discover()
      return c.var.respond({
        data: d.tools.map((t) => ({
          name: t.name,
          operationId: t.name,
          opName: toOpName(t.name),
          description: t.description,
          method: 'POST',
          path: `/tools/${t.name}`,
          inputSchema: t.inputSchema,
          outputSchema: t.outputSchema,
        })),
      })
    } catch (err) {
      return upstreamErrorResponse(c, err)
    }
  })

  // OpenAPI 3.1 projection — operationId = tool name
  app.get('/openapi.json', async (c) => {
    try {
      const d = await discover()
      const paths: Record<string, unknown> = {}
      for (const t of d.tools) {
        paths[`/tools/${t.name}`] = {
          post: {
            operationId: t.name,
            summary: t.description?.split('\n')[0]?.slice(0, 120),
            description: t.description,
            requestBody: {
              required: true,
              content: { 'application/json': { schema: t.inputSchema ?? { type: 'object' } } },
            },
            responses: {
              '200': {
                description: 'Tool result envelope',
                content: {
                  'application/json': {
                    schema: {
                      type: 'object',
                      properties: {
                        data: {
                          type: 'object',
                          properties: {
                            content: { type: 'array', items: { type: 'object' } },
                            ...(t.outputSchema ? { structured: t.outputSchema } : {}),
                          },
                        },
                      },
                    },
                  },
                },
              },
              '422': { description: 'Tool-level error (upstream tool returned isError)' },
              '502': { description: 'Upstream MCP unreachable or returned a protocol error' },
            },
          },
        }
      }
      return c.json({
        openapi: '3.1.0',
        info: { title: name, description: `REST projection of the MCP server at ${upstream.url}`, version: d.serverInfo.version ?? '0.0.0' },
        paths,
      })
    } catch (err) {
      return upstreamErrorResponse(c, err)
    }
  })

  // Generated typed TS SDK
  app.get('/sdk.ts', async (c) => {
    try {
      const d = await discover()
      const baseUrl = c.req.url.replace(/\/sdk\.ts(\?.*)?$/, '')
      const source = generateSdkSource(d.tools, { name, upstream: upstream.url, baseUrl })
      return c.text(source, 200, { 'content-type': 'application/typescript; charset=utf-8' })
    } catch (err) {
      return upstreamErrorResponse(c, err)
    }
  })

  // Tool invocation (REST face of tools/call) — operationId = tool name
  app.post('/tools/:tool', async (c) => {
    const toolName = c.req.param('tool')
    let args: unknown = {}
    const contentType = c.req.header('content-type') ?? ''
    if (contentType.includes('application/json')) {
      try {
        args = await c.req.json()
      } catch {
        return c.var.respond({ error: { code: 'BAD_REQUEST', message: 'Invalid JSON body', status: 400 }, status: 400 })
      }
    }
    try {
      const d = await discover()
      const tool = d.tools.find((t) => t.name === toolName)
      if (!tool) {
        return c.var.respond({
          error: { code: 'UNKNOWN_TOOL', message: `Unknown tool: ${toolName}. GET /tools lists the wrapped tools.`, status: 404 },
          status: 404,
        })
      }
      const result = await client.callTool(toolName, args)
      return c.var.respond({
        data: {
          content: result.content,
          ...(result.structuredContent !== undefined ? { structured: result.structuredContent } : {}),
        },
        meta: { upstream: upstream.url, tool: toolName },
      })
    } catch (err) {
      return upstreamErrorResponse(c, err)
    }
  })

  return app
}

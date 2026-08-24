import { describe, it, expect } from 'vitest'
import { API } from '../src/index'
import { mcpWrapConvention, McpHttpClient, McpUpstreamError, generateSdkSource, schemaToType, toOpName } from '../src/conventions/mcp-wrap'

// ─── Mock upstream: a minimal streamable-HTTP MCP server as a fetch impl ────────

const echoTool = {
  name: 'echo_message',
  description: 'Echo the message back.',
  inputSchema: {
    type: 'object',
    properties: { message: { type: 'string', description: 'What to echo' }, times: { type: 'integer' } },
    required: ['message'],
  },
  outputSchema: {
    type: 'object',
    properties: { echoed: { type: 'string' } },
    required: ['echoed'],
  },
}

const failTool = { name: 'always_fails', inputSchema: { type: 'object', properties: {} } }

function makeMockUpstream(opts?: { sse?: boolean; sessionId?: string }) {
  const calls: Array<{ method: string; params?: unknown; headers: Record<string, string> }> = []
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init)
    const body = (await req.json()) as { jsonrpc: string; id?: number; method: string; params?: { name?: string; arguments?: unknown } }
    const headers: Record<string, string> = {}
    req.headers.forEach((v, k) => (headers[k] = v))
    calls.push({ method: body.method, params: body.params, headers })

    const respond = (result: unknown) => {
      const message = JSON.stringify({ jsonrpc: '2.0', id: body.id, result })
      const responseHeaders: Record<string, string> = opts?.sessionId ? { 'mcp-session-id': opts.sessionId } : {}
      if (opts?.sse) {
        return new Response(`event: message\ndata: ${message}\n\n`, {
          headers: { 'content-type': 'text/event-stream', ...responseHeaders },
        })
      }
      return new Response(message, { headers: { 'content-type': 'application/json', ...responseHeaders } })
    }

    switch (body.method) {
      case 'initialize':
        return respond({ protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'mock-mcp', version: '1.2.3' } })
      case 'notifications/initialized':
        return new Response(null, { status: 202 })
      case 'tools/list':
        return respond({ tools: [echoTool, failTool] })
      case 'tools/call': {
        if (body.params?.name === 'always_fails') {
          return respond({ content: [{ type: 'text', text: 'it broke' }], isError: true })
        }
        const args = body.params?.arguments as { message: string }
        return respond({
          content: [{ type: 'text', text: args.message }],
          structuredContent: { echoed: args.message },
        })
      }
      default:
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'Method not found' } }), {
          headers: { 'content-type': 'application/json' },
        })
    }
  }) as typeof fetch
  return { fetchImpl, calls }
}

// ─── McpHttpClient ──────────────────────────────────────────────────────────────

describe('McpHttpClient', () => {
  it('initializes, lists tools, and calls a tool (JSON framing)', async () => {
    const { fetchImpl, calls } = makeMockUpstream()
    const client = new McpHttpClient({ url: 'https://mock.example/mcp', fetchImpl })

    const tools = await client.listTools()
    expect(tools.map((t) => t.name)).toEqual(['echo_message', 'always_fails'])

    const result = await client.callTool('echo_message', { message: 'hi' })
    expect(result.structuredContent).toEqual({ echoed: 'hi' })
    // initialize ran exactly once across listTools + callTool
    expect(calls.filter((c) => c.method === 'initialize')).toHaveLength(1)
  })

  it('parses SSE-framed responses and carries mcp-session-id', async () => {
    const { fetchImpl, calls } = makeMockUpstream({ sse: true, sessionId: 'sess-42' })
    const client = new McpHttpClient({ url: 'https://mock.example/mcp', fetchImpl })

    const result = await client.callTool('echo_message', { message: 'sse' })
    expect(result.structuredContent).toEqual({ echoed: 'sse' })
    const lastCall = calls[calls.length - 1]
    expect(lastCall.headers['mcp-session-id']).toBe('sess-42')
  })

  it('throws a typed error on tool isError', async () => {
    const { fetchImpl } = makeMockUpstream()
    const client = new McpHttpClient({ url: 'https://mock.example/mcp', fetchImpl })
    await expect(client.callTool('always_fails', {})).rejects.toMatchObject({ code: 'TOOL_ERROR', message: 'it broke' })
  })

  it('throws a typed error on upstream HTTP failure', async () => {
    const fetchImpl = (async () => new Response('nope', { status: 503 })) as typeof fetch
    const client = new McpHttpClient({ url: 'https://mock.example/mcp', fetchImpl })
    await expect(client.listTools()).rejects.toMatchObject({ code: 'UPSTREAM_HTTP_ERROR', status: 503 })
  })
})

// ─── The convention via the API() factory ───────────────────────────────────────

describe('mcpWrap convention', () => {
  const makeApp = () => {
    const { fetchImpl } = makeMockUpstream()
    return API({
      name: 'wrap-test',
      mcpWrap: { '/mock': { name: 'Mock MCP', upstream: 'https://mock.example/mcp', fetchImpl } },
    })
  }

  it('GET /mock reports wrap info', async () => {
    const res = await makeApp().request('http://localhost/mock')
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.server.name).toBe('mock-mcp')
    expect(body.data.toolCount).toBe(2)
  })

  it('GET /mock/tools lists tools with REST routes and opNames', async () => {
    const res = await makeApp().request('http://localhost/mock/tools')
    const body = await res.json()
    const echo = body.data.find((t: { name: string }) => t.name === 'echo_message')
    expect(echo.operationId).toBe('echo_message')
    expect(echo.opName).toBe('echoMessage')
    expect(echo.path).toBe('/tools/echo_message')
    expect(echo.inputSchema.required).toEqual(['message'])
  })

  it('POST /mock/tools/echo_message round-trips through the upstream', async () => {
    const res = await makeApp().request('http://localhost/mock/tools/echo_message', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'round trip' }),
    })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.structured).toEqual({ echoed: 'round trip' })
    expect(body.data.content[0].text).toBe('round trip')
  })

  it('tool-level errors surface as 422, unknown tools as 404', async () => {
    const app = makeApp()
    const fail = await app.request('http://localhost/mock/tools/always_fails', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    expect(fail.status).toBe(422)
    expect((await fail.json()).error.code).toBe('TOOL_ERROR')

    const unknown = await app.request('http://localhost/mock/tools/nope', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    expect(unknown.status).toBe(404)
    expect((await unknown.json()).error.code).toBe('UNKNOWN_TOOL')
  })

  it('unreachable upstream surfaces as 502, and the next request retries', async () => {
    let fail = true
    const good = makeMockUpstream()
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (fail) throw new Error('connection refused')
      return good.fetchImpl(input, init)
    }) as typeof fetch
    const app = API({ name: 'retry-test', mcpWrap: { '/mock': { upstream: 'https://mock.example/mcp', fetchImpl } } })

    const res1 = await app.request('http://localhost/mock/tools')
    expect(res1.status).toBe(502)
    expect((await res1.json()).error.code).toBe('UPSTREAM_UNREACHABLE')

    fail = false
    const res2 = await app.request('http://localhost/mock/tools')
    expect(res2.status).toBe(200)
  })

  it('GET /mock/openapi.json projects each tool as an operation (operationId = tool name)', async () => {
    const res = await makeApp().request('http://localhost/mock/openapi.json')
    const spec = await res.json()
    expect(spec.openapi).toBe('3.1.0')
    const op = spec.paths['/tools/echo_message'].post
    expect(op.operationId).toBe('echo_message')
    expect(op.requestBody.content['application/json'].schema.required).toEqual(['message'])
  })

  it('GET /mock/sdk.ts serves a typed SDK derived from the schemas', async () => {
    const res = await makeApp().request('http://localhost/mock/sdk.ts')
    expect(res.headers.get('content-type')).toContain('typescript')
    const src = await res.text()
    expect(src).toContain('export interface EchoMessageInput')
    expect(src).toContain('message: string')
    expect(src).toContain('times?: number')
    expect(src).toContain('async echoMessage(input: EchoMessageInput): Promise<EchoMessageOutput>')
    expect(src).toContain('"echo_message"')
  })

  it('tool allowlist narrows the surface', async () => {
    const { fetchImpl } = makeMockUpstream()
    const app = API({ name: 'allow-test', mcpWrap: { '/mock': { upstream: 'https://mock.example/mcp', fetchImpl, tools: ['echo_message'] } } })
    const body = await (await app.request('http://localhost/mock/tools')).json()
    expect(body.data.map((t: { name: string }) => t.name)).toEqual(['echo_message'])
    const res = await app.request('http://localhost/mock/tools/always_fails', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    expect(res.status).toBe(404)
  })

  it('connection config fails closed in v1', () => {
    expect(() =>
      mcpWrapConvention({ upstream: 'https://mock.example/mcp', connection: { service: 'CONNECTIONS', connId: 'conn_123' } }),
    ).toThrow(McpUpstreamError)
  })
})

// ─── SDK codegen unit coverage ──────────────────────────────────────────────────

describe('sdk codegen', () => {
  it('toOpName camelCases tool names', () => {
    expect(toOpName('search_cloudflare_documentation')).toBe('searchCloudflareDocumentation')
    expect(toOpName('users.create')).toBe('usersCreate')
    expect(toOpName('kebab-case-tool')).toBe('kebabCaseTool')
  })

  it('schemaToType covers the common JSON Schema subset', () => {
    expect(schemaToType({ type: 'string' })).toBe('string')
    expect(schemaToType({ enum: ['a', 'b'] })).toBe('"a" | "b"')
    expect(schemaToType({ type: ['string', 'null'] })).toBe('string | null')
    expect(schemaToType({ type: 'array', items: { type: 'integer' } })).toBe('Array<number>')
    expect(schemaToType({ anyOf: [{ type: 'string' }, { type: 'number' }] })).toBe('string | number')
    const obj = schemaToType({ type: 'object', properties: { a: { type: 'string' } }, required: ['a'] })
    expect(obj).toContain('a: string')
  })

  it('generateSdkSource emits compilable-shaped source with provenance', () => {
    const src = generateSdkSource([echoTool], { name: 'Mock', upstream: 'https://mock.example/mcp', baseUrl: 'https://wrap.example/mock' })
    expect(src).toContain('upstream: https://mock.example/mcp')
    expect(src).toContain('export function createClient(baseUrl = "https://wrap.example/mock")')
  })
})

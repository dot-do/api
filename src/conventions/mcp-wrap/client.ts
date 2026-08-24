/**
 * Minimal streamable-HTTP MCP client — the upstream face of the mcp-wrap convention.
 *
 * Speaks JSON-RPC 2.0 over a single POST endpoint (the MCP "streamable HTTP" transport,
 * protocol 2025-03-26). Handles both response framings a conformant server may use:
 * plain `application/json` bodies and `text/event-stream` bodies carrying one JSON-RPC
 * message per `data:` line. Carries the `mcp-session-id` header when the server issues
 * one (stateless servers never do; both work).
 *
 * Fail-closed by design (kestrel ADR-0034 prior art): a non-2xx response, an unparseable
 * body, or a JSON-RPC error object each throw a typed {@link McpUpstreamError} — never a
 * silent empty result.
 */

export interface McpToolDescriptor {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
  outputSchema?: Record<string, unknown>
}

export interface McpServerInfo {
  name?: string
  version?: string
}

export interface McpToolCallResult {
  /** Raw MCP content blocks (`{ type: 'text', text }`, images, etc.). */
  content: Array<Record<string, unknown>>
  /** Parsed `structuredContent` when the server returns one (outputSchema-conformant). */
  structuredContent?: unknown
  isError?: boolean
}

export class McpUpstreamError extends Error {
  readonly code: string
  readonly status?: number
  readonly detail?: unknown
  constructor(code: string, message: string, opts?: { status?: number; detail?: unknown }) {
    super(message)
    this.name = 'McpUpstreamError'
    this.code = code
    this.status = opts?.status
    this.detail = opts?.detail
  }
}

export interface McpHttpClientOptions {
  /** The MCP server's streamable-HTTP endpoint, e.g. https://docs.mcp.cloudflare.com/mcp */
  url: string
  /** Static headers sent on every request (e.g. a bearer token the caller already holds). */
  headers?: Record<string, string>
  /** MCP protocol version to negotiate. */
  protocolVersion?: string
  /** Injectable fetch (tests); defaults to globalThis.fetch. */
  fetchImpl?: typeof fetch
  /** Client identity reported to the upstream. */
  clientInfo?: { name: string; version: string }
}

interface JsonRpcResponse {
  jsonrpc: '2.0'
  id?: string | number | null
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
}

export class McpHttpClient {
  readonly url: string
  #headers: Record<string, string>
  #protocolVersion: string
  #fetch: typeof fetch
  #clientInfo: { name: string; version: string }
  #sessionId?: string
  #nextId = 0
  #initialized?: Promise<McpServerInfo>

  constructor(options: McpHttpClientOptions) {
    this.url = options.url
    this.#headers = options.headers ?? {}
    this.#protocolVersion = options.protocolVersion ?? '2025-03-26'
    this.#fetch = options.fetchImpl ?? ((...args: Parameters<typeof fetch>) => fetch(...args))
    this.#clientInfo = options.clientInfo ?? { name: 'mcp-wrap', version: '0.1.0' }
  }

  /** Initialize once per client instance (concurrent callers share the same handshake). */
  initialize(): Promise<McpServerInfo> {
    this.#initialized ??= this.#doInitialize()
    return this.#initialized
  }

  async #doInitialize(): Promise<McpServerInfo> {
    const result = (await this.#rpc('initialize', {
      protocolVersion: this.#protocolVersion,
      capabilities: {},
      clientInfo: this.#clientInfo,
    })) as { serverInfo?: McpServerInfo }
    // Stateless servers ignore this; session-ful servers require it. Failure is non-fatal.
    try {
      await this.#post({ jsonrpc: '2.0', method: 'notifications/initialized' }, { expectResponse: false })
    } catch {
      /* notification delivery is best-effort */
    }
    return result.serverInfo ?? {}
  }

  async listTools(): Promise<McpToolDescriptor[]> {
    await this.initialize()
    const tools: McpToolDescriptor[] = []
    let cursor: string | undefined
    do {
      const page = (await this.#rpc('tools/list', cursor ? { cursor } : {})) as {
        tools?: McpToolDescriptor[]
        nextCursor?: string
      }
      tools.push(...(page.tools ?? []))
      cursor = page.nextCursor
    } while (cursor)
    return tools
  }

  async callTool(name: string, args: unknown): Promise<McpToolCallResult> {
    await this.initialize()
    const result = (await this.#rpc('tools/call', { name, arguments: args ?? {} })) as McpToolCallResult
    if (result?.isError) {
      const text = Array.isArray(result.content)
        ? result.content
            .map((c) => (typeof c.text === 'string' ? c.text : ''))
            .filter(Boolean)
            .join('\n')
        : ''
      throw new McpUpstreamError('TOOL_ERROR', text || `Tool ${name} returned an error`, { detail: result })
    }
    return result
  }

  async #rpc(method: string, params: unknown): Promise<unknown> {
    const id = ++this.#nextId
    const response = await this.#post({ jsonrpc: '2.0', id, method, params }, { expectResponse: true })
    if (!response) throw new McpUpstreamError('EMPTY_RESPONSE', `Upstream returned no JSON-RPC message for ${method}`)
    if (response.error) {
      throw new McpUpstreamError('RPC_ERROR', `${method}: ${response.error.message}`, { detail: response.error })
    }
    return response.result
  }

  async #post(
    body: Record<string, unknown>,
    opts: { expectResponse: boolean },
  ): Promise<JsonRpcResponse | undefined> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': this.#protocolVersion,
      ...this.#headers,
    }
    if (this.#sessionId) headers['mcp-session-id'] = this.#sessionId

    let res: Response
    try {
      res = await this.#fetch(this.url, { method: 'POST', headers, body: JSON.stringify(body) })
    } catch (err) {
      throw new McpUpstreamError('UPSTREAM_UNREACHABLE', `MCP upstream unreachable: ${String(err)}`)
    }

    const sessionId = res.headers.get('mcp-session-id')
    if (sessionId) this.#sessionId = sessionId

    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new McpUpstreamError('UPSTREAM_HTTP_ERROR', `MCP upstream returned ${res.status}`, {
        status: res.status,
        detail: text.slice(0, 2000),
      })
    }
    if (!opts.expectResponse) return undefined

    const contentType = res.headers.get('content-type') ?? ''
    const raw = await res.text()
    const messages = contentType.includes('text/event-stream') ? parseSseMessages(raw) : parseJsonMessages(raw)
    const wantId = body.id as string | number | undefined
    const match = messages.find((m) => m.id === wantId) ?? messages.find((m) => m.result !== undefined || m.error !== undefined)
    if (!match) {
      throw new McpUpstreamError('UNPARSEABLE_RESPONSE', 'No JSON-RPC response message in upstream body', {
        detail: raw.slice(0, 2000),
      })
    }
    return match
  }
}

function parseJsonMessages(raw: string): JsonRpcResponse[] {
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : [parsed]
  } catch {
    return []
  }
}

function parseSseMessages(raw: string): JsonRpcResponse[] {
  const messages: JsonRpcResponse[] = []
  for (const line of raw.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue
    const payload = line.slice(5).trim()
    if (!payload) continue
    try {
      messages.push(JSON.parse(payload))
    } catch {
      /* non-JSON data line — skip */
    }
  }
  return messages
}

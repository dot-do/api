/**
 * Typed TS SDK generation for a wrapped MCP server.
 *
 * Given the tool descriptors discovered from an upstream MCP server, emit a
 * self-contained TypeScript source file: one interface per tool input (derived
 * from its JSON Schema) and a `createClient(baseUrl)` factory whose methods are
 * the tools (camelCase op name → POST /tools/{toolName}). The generated file has
 * zero dependencies — plain fetch.
 *
 * The schema→type printer intentionally covers the common JSON Schema subset
 * (object/properties/required, string/number/integer/boolean/null, enum, const,
 * array/items, anyOf/oneOf, additionalProperties) and falls back to `unknown`
 * loudly-in-comment for anything else — a wrap must never invent a narrower type
 * than the upstream declared.
 */

import type { McpToolDescriptor } from './client'

/** camelCase an MCP tool name: `search_cloudflare_documentation` → `searchCloudflareDocumentation`, `users.create` → `usersCreate`. */
export function toOpName(toolName: string): string {
  const parts = toolName.split(/[^A-Za-z0-9]+/).filter(Boolean)
  const [head, ...rest] = parts
  if (!head) return 'tool'
  const op = head + rest.map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join('')
  return /^[A-Za-z_$]/.test(op) ? op : `_${op}`
}

/** PascalCase type name for a tool: `search_cloudflare_documentation` → `SearchCloudflareDocumentationInput`. */
export function toTypeName(toolName: string, suffix: string): string {
  const op = toOpName(toolName)
  return op.charAt(0).toUpperCase() + op.slice(1) + suffix
}

type Schema = Record<string, unknown>

/** Render a JSON Schema (common subset) as a TypeScript type expression. */
export function schemaToType(schema: unknown, indent = ''): string {
  if (schema === true || schema == null) return 'unknown'
  if (schema === false) return 'never'
  const s = schema as Schema

  if (Array.isArray(s.enum)) return s.enum.map((v) => JSON.stringify(v)).join(' | ')
  if (s.const !== undefined) return JSON.stringify(s.const)
  const variants = (s.anyOf ?? s.oneOf) as unknown[] | undefined
  if (Array.isArray(variants) && variants.length > 0) {
    return variants.map((v) => schemaToType(v, indent)).join(' | ')
  }

  const type = Array.isArray(s.type) ? s.type : [s.type]
  if (type.length > 1) return type.map((t) => schemaToType({ ...s, type: t }, indent)).join(' | ')

  switch (type[0]) {
    case 'string':
      return 'string'
    case 'number':
    case 'integer':
      return 'number'
    case 'boolean':
      return 'boolean'
    case 'null':
      return 'null'
    case 'array':
      return `Array<${schemaToType(s.items, indent)}>`
    case 'object': {
      const props = (s.properties ?? {}) as Record<string, unknown>
      const required = new Set(Array.isArray(s.required) ? (s.required as string[]) : [])
      const inner = indent + '  '
      const lines = Object.entries(props).map(([key, prop]) => {
        const p = prop as Schema
        const doc = typeof p.description === 'string' ? `${inner}/** ${p.description.replace(/\*\//g, '*\\/').replace(/\s+/g, ' ').trim()} */\n` : ''
        const safeKey = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? key : JSON.stringify(key)
        return `${doc}${inner}${safeKey}${required.has(key) ? '' : '?'}: ${schemaToType(prop, inner)}`
      })
      const extra = s.additionalProperties === true ? [`${inner}[key: string]: unknown`] : []
      const body = [...lines, ...extra]
      if (body.length === 0) return s.additionalProperties === false ? 'Record<string, never>' : 'Record<string, unknown>'
      return `{\n${body.join('\n')}\n${indent}}`
    }
    default:
      return 'unknown'
  }
}

export interface SdkSourceOptions {
  /** Wrap display name (used in the generated header comment). */
  name: string
  /** Upstream MCP endpoint (provenance comment only — the SDK talks to the wrap, not the upstream). */
  upstream: string
  /** Default base URL baked into `createClient()` (the wrap's mount point). */
  baseUrl?: string
}

/** Emit the full TypeScript SDK source for a set of discovered tools. */
export function generateSdkSource(tools: McpToolDescriptor[], options: SdkSourceOptions): string {
  const header = [
    `/**`,
    ` * ${options.name} — typed client for the mcp-wrap REST face.`,
    ` *`,
    ` * GENERATED from the tool list of the wrapped MCP server:`,
    ` *   upstream: ${options.upstream}`,
    ` * Each method POSTs to /tools/{toolName} on the wrap (operationId = tool name).`,
    ` * Do not edit by hand — refetch /sdk.ts after the upstream's tools change.`,
    ` */`,
    ``,
  ]

  const typeBlocks: string[] = []
  const methodBlocks: string[] = []
  for (const tool of tools) {
    const inputType = toTypeName(tool.name, 'Input')
    const outputType = toTypeName(tool.name, 'Output')
    typeBlocks.push(`export interface ${inputType} ${objectBody(schemaToType(tool.inputSchema ?? { type: 'object' }))}`)
    if (tool.outputSchema) {
      typeBlocks.push(`export interface ${outputType} ${objectBody(schemaToType(tool.outputSchema))}`)
    } else {
      typeBlocks.push(`export type ${outputType} = unknown`)
    }
    const doc = tool.description
      ? `  /** ${tool.description.replace(/\*\//g, '*\\/').replace(/\s+/g, ' ').trim().slice(0, 300)} */\n`
      : ''
    methodBlocks.push(
      `${doc}  async ${toOpName(tool.name)}(input: ${inputType}): Promise<${outputType}> {\n` +
        `    return call<${outputType}>(baseUrl, ${JSON.stringify(tool.name)}, input)\n` +
        `  },`,
    )
  }

  const runtime = [
    `async function call<T>(baseUrl: string, tool: string, input: unknown): Promise<T> {`,
    `  const res = await fetch(\`\${baseUrl}/tools/\${encodeURIComponent(tool)}\`, {`,
    `    method: 'POST',`,
    `    headers: { 'content-type': 'application/json' },`,
    `    body: JSON.stringify(input ?? {}),`,
    `  })`,
    `  const envelope = (await res.json()) as { data?: { structured?: T; content?: unknown }; error?: { message?: string } }`,
    `  if (!res.ok || envelope.error) throw new Error(envelope.error?.message ?? \`\${tool} failed with \${res.status}\`)`,
    `  const data = envelope.data`,
    `  return (data && data.structured !== undefined ? data.structured : data) as T`,
    `}`,
    ``,
    `export function createClient(baseUrl${options.baseUrl ? ` = ${JSON.stringify(options.baseUrl)}` : ': string'}) {`,
    `  return {`,
    ...methodBlocks.map((b) => b.replace(/^/gm, '  ').replace(/^\s+$/gm, '')),
    `  }`,
    `}`,
  ]

  return [...header, ...typeBlocks.flatMap((t) => [t, '']), ...runtime, ''].join('\n')
}

/** Ensure a type expression can follow `interface X` (wrap non-object expressions). */
function objectBody(typeExpr: string): string {
  if (typeExpr.startsWith('{')) return typeExpr
  return `{ /* upstream schema was not a plain object (${typeExpr.replace(/\s+/g, ' ').slice(0, 80)}) */ [key: string]: unknown }`
}

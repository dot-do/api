/**
 * Live round-trip QA for the mcp-wrap convention against a real upstream:
 * the official Cloudflare docs MCP (registry entry com.cloudflare.mcp/mcp,
 * remote https://docs.mcp.cloudflare.com/mcp — free, authless).
 *
 * Run: pnpm --config.verify-deps-before-run=false exec tsx qa/examples/mcp-wrap/live-roundtrip.ts
 * Exercises: wrap info → tool discovery → OpenAPI → SDK source → a real tools/call.
 * Network-dependent by design; not part of the vitest suite.
 */

// Import the convention + middleware directly (not src/index) so tsx never touches
// the `cloudflare:workers` DO modules, which only resolve inside workerd/vitest-alias.
import { Hono } from 'hono'
import type { ApiEnv } from '../../../src/types'
import { responseMiddleware } from '../../../src/response'
import { contextMiddleware } from '../../../src/middleware'
import { mcpWrapConvention } from '../../../src/conventions/mcp-wrap'

const app = new Hono<ApiEnv>()
app.use('*', contextMiddleware())
app.use('*', responseMiddleware({ name: 'mcp-wrap-live-qa' }))
app.route(
  '/cloudflare-docs',
  mcpWrapConvention({ name: 'Cloudflare Docs', upstream: 'https://docs.mcp.cloudflare.com/mcp' }),
)

const base = 'http://localhost/cloudflare-docs'

const info = await (await app.request(base)).json()
console.log('[info]', JSON.stringify(info.data))

const tools = await (await app.request(`${base}/tools`)).json()
console.log('[tools]', tools.data.map((t: { name: string; opName: string }) => `${t.name} → ${t.opName}`).join(', '))

const openapi = await (await app.request(`${base}/openapi.json`)).json()
console.log('[openapi]', openapi.openapi, 'operations:', Object.keys(openapi.paths).join(', '))

const sdkRes = await app.request(`${base}/sdk.ts`)
const sdk = await sdkRes.text()
console.log('[sdk.ts]', sdk.length, 'bytes; has createClient:', sdk.includes('export function createClient'))

const callRes = await app.request(`${base}/tools/search_cloudflare_documentation`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ query: 'durable objects websocket hibernation' }),
})
const call = await callRes.json()
const text = call.data?.content?.[0]?.text ?? ''
console.log('[call]', callRes.status, 'content blocks:', call.data?.content?.length, 'first block starts:', JSON.stringify(String(text).slice(0, 120)))

if (callRes.status !== 200 || !call.data?.content?.length) {
  console.error('LIVE ROUND-TRIP FAILED')
  process.exit(1)
}
console.log('LIVE ROUND-TRIP OK')

// Persist the generated SDK next to this script's invocation for compile-checking.
if (process.env.SDK_OUT) {
  const { writeFileSync } = await import('node:fs')
  writeFileSync(process.env.SDK_OUT, sdk)
  console.log('[sdk written]', process.env.SDK_OUT)
}

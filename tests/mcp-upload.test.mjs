import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { test } from "node:test"
import { exportJWK, generateKeyPair, SignJWT } from "jose"

const require = createRequire(import.meta.url)
const { build } = require(
  require.resolve("esbuild", { paths: [require.resolve("wrangler")] }),
)
const state = {
  rows: [],
  objects: new Map(),
  deletes: [],
  failDb: false,
  failR2: false,
  schemaCalls: 0,
  puts: 0,
}
globalThis.__mcpUploadTest = state
const bundle = await build({
  entryPoints: ["src/mcp.server.ts"],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  plugins: [
    {
      name: "test-bindings",
      setup(builder) {
        builder.onResolve({ filter: /^@\/db$/ }, () => ({
          path: "db",
          namespace: "mock",
        }))
        builder.onResolve({ filter: /^@\/lib\/uploads.server$/ }, () => ({
          path: "schema",
          namespace: "mock",
        }))
        builder.onResolve({ filter: /^@\/lib\/r2-budget.server$/ }, () => ({
          path: "budget",
          namespace: "mock",
        }))
        builder.onLoad({ filter: /.*/, namespace: "mock" }, ({ path }) => ({
          contents:
            path === "db"
              ? `
      const state = globalThis.__mcpUploadTest;
      export const db = {
        insert: () => ({ values: async (row) => { if (state.failDb) throw new Error('private database details'); state.rows.push(row); } }),
        query: { uploads: { findFirst: async () => state.rows.at(-1) } },
      };
    `
              : path === "schema"
                ? `export async function ensureSchema() { globalThis.__mcpUploadTest.schemaCalls++; }`
                : `
      export class R2BudgetExceededError extends Error {}
      export async function guardedR2Get(key) {
        const object = globalThis.__mcpUploadTest.objects.get(key);
        return object ? { size: object.bytes.length, arrayBuffer: async () => object.bytes.buffer, httpMetadata: object.options.httpMetadata } : null;
      }
    `,
        }))
      },
    },
  ],
})
const { handleMcp } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
)
const { privateKey, publicKey } = await generateKeyPair("RS256")
const jwk = await exportJWK(publicKey)
jwk.kid = "upload-test"
const env = {
  MCP_ACCESS_TEAM_DOMAIN: "https://upload-test.cloudflareaccess.com",
  MCP_UPLOAD_OWNER_HASH: Buffer.from(
    await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(
        JSON.stringify([
          "https://upload-test.cloudflareaccess.com",
          "upload-aud",
          "test-owner",
        ]),
      ),
    ),
  ).toString("base64"),
  MCP_ACCESS_AUDIENCE: "upload-aud",
  MCP_RATE_LIMIT: { limit: async () => ({ success: true }) },
  BUCKET: {
    put: async (key, bytes, options) => {
      state.puts++
      if (state.failR2) throw new Error("private bucket details")
      state.objects.set(key, { bytes: new Uint8Array(bytes), options })
      return { size: bytes.byteLength }
    },
    delete: async (key) => {
      state.deletes.push(key)
      state.objects.delete(key)
    },
  },
}
async function token(
  audience = env.MCP_ACCESS_AUDIENCE,
  subject = "test-owner",
) {
  return new SignJWT({})
    .setProtectedHeader({ alg: "RS256", kid: jwk.kid })
    .setIssuer(env.MCP_ACCESS_TEAM_DOMAIN)
    .setAudience(audience)
    .setSubject(subject)
    .setExpirationTime("5m")
    .sign(privateKey)
}
const jwt = await token()
const bytes = Buffer.from("small synthetic media fixture")
const input = {
  filename: "撮影画像.png",
  contentType: "image/png",
  dataBase64: bytes.toString("base64"),
  title: " Test ",
  width: 30,
  height: 20,
  socialEnabled: false,
}
let id = 0
async function rpc(method, params, options = {}) {
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2025-03-26",
  }
  if (options.auth !== null)
    headers["Cf-Access-Jwt-Assertion"] = options.auth ?? jwt
  const request = new Request("https://capture.example/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: ++id,
      method,
      ...(params ? { params } : {}),
    }),
  })
  const response = await handleMcp(request, options.env ?? env, {
    waitUntil() {},
  })
  const raw = await response.text()
  let result
  try {
    result = JSON.parse(raw)
  } catch {
    const data = raw.split("\n").find((line) => line.startsWith("data: "))
    if (data) result = JSON.parse(data.slice(6))
  }
  return { response, result, raw }
}
function reset() {
  state.rows.length = 0
  state.objects.clear()
  state.deletes.length = 0
  state.failDb = false
  state.failR2 = false
  state.schemaCalls = 0
  state.puts = 0
}

// One serial test keeps the JWKS fetch override and storage state scoped.
test("MCP upload protocol, authentication, validation, and persistence failures", async (t) => {
  const oldFetch = globalThis.fetch
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ keys: [jwk] }), {
      headers: { "content-type": "application/json" },
    })
  try {
    await t.test(
      "only the configured Access subject can discover or call upload",
      async () => {
        reset()
        for (const options of [
          { env: { ...env, MCP_UPLOAD_OWNER_HASH: undefined } },
          { env: { ...env, MCP_UPLOAD_OWNER_HASH: " " } },
          { env: { ...env, MCP_UPLOAD_OWNER_HASH: "*" } },
          { auth: await token(env.MCP_ACCESS_AUDIENCE, "other-member") },
        ]) {
          const list = await rpc("tools/list", {}, options)
          assert.equal(list.result.result.tools.length, 5)
          assert.ok(
            list.result.result.tools.every(
              (tool) => tool.name !== "upload_capture",
            ),
          )
          const call = await rpc(
            "tools/call",
            { name: "upload_capture", arguments: input },
            options,
          )
          assert.ok(call.result.error || call.result.result?.isError)
          assert.equal(state.puts, 0)
          assert.equal(state.schemaCalls, 0)
          assert.equal(state.rows.length, 0)
        }
      },
    )
    await t.test(
      "initialize and tools/list advertise the non-idempotent upload tool",
      async () => {
        const init = await rpc("initialize", {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "test", version: "1" },
        })
        assert.equal(init.response.status, 200)
        assert.equal(init.result.result.serverInfo.name, "screendrop")
        const list = await rpc("tools/list")
        const upload = list.result.result.tools.find(
          (tool) => tool.name === "upload_capture",
        )
        assert.equal(upload.annotations.readOnlyHint, false)
        assert.equal(upload.annotations.idempotentHint, false)
        assert.equal(list.result.result.tools.length, 6)
      },
    )
    await t.test(
      "missing/wrong JWT and rate limiting do not write",
      async () => {
        reset()
        for (const auth of [null, "invalid", await token("wrong-aud")]) {
          assert.equal(
            (
              await rpc(
                "tools/call",
                { name: "upload_capture", arguments: input },
                { auth },
              )
            ).response.status,
            401,
          )
        }
        assert.equal(
          (
            await rpc(
              "tools/call",
              { name: "upload_capture", arguments: input },
              {
                env: {
                  ...env,
                  MCP_RATE_LIMIT: { limit: async () => ({ success: false }) },
                },
              },
            )
          ).response.status,
          429,
        )
        assert.equal(state.puts, 0)
        assert.equal(state.schemaCalls, 0)
      },
    )
    await t.test(
      "uploads image, reads matching metadata and image bytes",
      async () => {
        reset()
        const upload = await rpc("tools/call", {
          name: "upload_capture",
          arguments: input,
        })
        assert.equal(upload.result.result.isError, undefined)
        const saved = JSON.parse(upload.result.result.content[0].text)
        assert.equal(saved.filename, input.filename)
        assert.equal(saved.size, bytes.length)
        assert.match(saved.url, /^https:\/\/capture.example\/[a-f0-9]{8}$/)
        const row = state.rows[0]
        assert.equal(row.title, "Test")
        assert.equal(row.mediaType, "image")
        assert.equal(row.socialEnabled, false)
        assert.equal(row.width, 30)
        assert.deepEqual(Buffer.from(state.objects.get(row.r2Key).bytes), bytes)
        assert.match(row.r2Key, /^uploads\/[a-f0-9-]{36}\/original$/)
        for (const [options, expected] of [
          [{}, { canUpload: true }],
          [{ auth: await token(undefined, "another") }, { canUpload: false }],
          [
            { env: { ...env, MCP_UPLOAD_OWNER_HASH: undefined } },
            { canUpload: false, fingerprint: env.MCP_UPLOAD_OWNER_HASH },
          ],
        ]) {
          const view = await rpc(
            "tools/call",
            { name: "get_capture", arguments: { id: saved.id } },
            options,
          )
          assert.deepEqual(
            JSON.parse(view.result.result.content[0].text).viewer,
            expected,
          )
        }
        const meta = await rpc("tools/call", {
          name: "get_capture",
          arguments: { id: saved.id },
        })
        assert.equal(
          JSON.parse(meta.result.result.content[0].text).id,
          saved.id,
        )
        const image = await rpc("tools/call", {
          name: "get_image",
          arguments: { id: saved.id },
        })
        assert.equal(image.result.result.content[0].data, input.dataBase64)
      },
    )
    await t.test(
      "video upload and repeated calls create distinct captures",
      async () => {
        reset()
        for (let n = 0; n < 2; n++) {
          const result = await rpc("tools/call", {
            name: "upload_capture",
            arguments: {
              ...input,
              filename: "clip.mp4",
              contentType: "video/mp4",
              duration: 1.5,
            },
          })
          assert.equal(result.result.result.isError, undefined)
        }
        assert.equal(state.rows[0].mediaType, "video")
        assert.equal(state.rows[0].duration, 1.5)
        assert.notEqual(state.rows[0].id, state.rows[1].id)
        assert.notEqual(state.rows[0].r2Key, state.rows[1].r2Key)
      },
    )
    await t.test(
      "invalid names, MIME, metadata and Base64 are rejected before storage",
      async () => {
        for (const bad of [
          { filename: "../bad.png" },
          { filename: ".." },
          { filename: "a\nb.png" },
          { filename: "あ".repeat(86) },
          { contentType: "image/svg+xml" },
          { contentType: "text/html" },
          { width: -1 },
          { height: 1.5 },
          { duration: -1 },
          { dataBase64: "" },
          { dataBase64: "a=== " },
          { dataBase64: "AA" },
          { dataBase64: "AB==" },
          { dataBase64: "data:image/png;base64,AAAA" },
          { dataBase64: Buffer.alloc(3000 * 1024 + 1).toString("base64") },
        ]) {
          reset()
          const result = await rpc("tools/call", {
            name: "upload_capture",
            arguments: { ...input, ...bad },
          })
          assert.ok(
            result.result.error || result.result.result?.isError,
            JSON.stringify(bad).slice(0, 100),
          )
          assert.equal(state.puts, 0)
          assert.equal(state.schemaCalls, 0)
        }
      },
    )
    await t.test("3000 KiB boundary is accepted", async () => {
      reset()
      const result = await rpc("tools/call", {
        name: "upload_capture",
        arguments: {
          ...input,
          dataBase64: Buffer.alloc(3000 * 1024).toString("base64"),
        },
      })
      assert.equal(result.result.result.isError, undefined)
      assert.equal(state.rows[0].size, 3000 * 1024)
    })
    await t.test(
      "oversized streamed body is rejected with absent or misleading Content-Length",
      async () => {
        for (const length of [null, "1"]) {
          reset()
          let canceled = false
          const chunk = new Uint8Array(1024 * 1024)
          const body = new ReadableStream({
            pull(controller) {
              controller.enqueue(chunk)
            },
            cancel() {
              canceled = true
            },
          })
          const headers = {
            "Cf-Access-Jwt-Assertion": jwt,
            "content-type": "application/json",
            ...(length === null ? {} : { "content-length": length }),
          }
          const response = await handleMcp(
            new Request("https://capture.example/mcp", {
              method: "POST",
              headers,
              body,
              duplex: "half",
            }),
            env,
            { waitUntil() {} },
          )
          assert.equal(response.status, 413)
          assert.equal(canceled, true)
          assert.equal(state.puts, 0)
        }
      },
    )
    await t.test(
      "R2 failure does not insert; DB failure removes only new R2 data",
      async () => {
        reset()
        state.failR2 = true
        let result = await rpc("tools/call", {
          name: "upload_capture",
          arguments: input,
        })
        assert.equal(result.result.result.isError, true)
        assert.equal(state.rows.length, 0)
        assert.doesNotMatch(result.raw, /private bucket/)
        reset()
        state.objects.set("uploads/existing/original", { bytes })
        state.failDb = true
        result = await rpc("tools/call", {
          name: "upload_capture",
          arguments: input,
        })
        assert.equal(result.result.result.isError, true)
        assert.equal(state.rows.length, 0)
        assert.equal(state.deletes.length, 1)
        assert.equal(state.objects.size, 1)
        assert.ok(state.objects.has("uploads/existing/original"))
        assert.doesNotMatch(result.raw, /private database/)
      },
    )
  } finally {
    globalThis.fetch = oldFetch
  }
})

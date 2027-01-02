import { z } from "zod"
import { db } from "@/db"
import { uploads } from "@/db/schema"
import { ensureSchema } from "@/lib/uploads.server"

export const MAX_MCP_UPLOAD_BYTES = 3000 * 1024
export const MAX_MCP_REQUEST_BYTES = 4 * 1024 * 1024
const MAX_BASE64_LENGTH = 4 * Math.ceil(MAX_MCP_UPLOAD_BYTES / 3)

export const mcpUploadInput = {
  filename: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .refine(
      (name) =>
        name !== "." &&
        name !== ".." &&
        !/[\\/]/.test(name) &&
        ![...name].some(
          (character) =>
            character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
        ) &&
        new TextEncoder().encode(name).byteLength <= 255,
      "Invalid filename",
    ),
  contentType: z.enum([
    "image/png",
    "image/jpeg",
    "image/webp",
    "image/gif",
    "image/avif",
    "video/mp4",
    "video/webm",
    "video/quicktime",
  ]),
  dataBase64: z.string().min(4).max(MAX_BASE64_LENGTH),
  title: z.string().trim().max(200).optional(),
  width: z.number().int().positive().max(100000).optional(),
  height: z.number().int().positive().max(100000).optional(),
  duration: z.number().nonnegative().max(86400).optional(),
  socialEnabled: z.boolean().optional(),
}

export class McpUploadError extends Error {}

function decodeBase64(data: string): Uint8Array {
  // Avoid a repeated-group regex over multi-megabyte strings. atob alone is
  // permissive about whitespace and padding; require canonical standard Base64.
  if (
    data.length > MAX_BASE64_LENGTH ||
    data.length % 4 !== 0 ||
    /[^A-Za-z0-9+/=]/.test(data)
  )
    throw new McpUploadError("Invalid Base64 data")
  let binary: string
  try {
    binary = atob(data)
  } catch {
    throw new McpUploadError("Invalid Base64 data")
  }
  if (binary.length === 0 || binary.length > MAX_MCP_UPLOAD_BYTES)
    throw new McpUploadError("Upload must be between 1 byte and 3000 KiB")
  if (btoa(binary) !== data) throw new McpUploadError("Invalid Base64 data")
  const bytes = new Uint8Array(binary.length)
  for (let offset = 0; offset < binary.length; offset++)
    bytes[offset] = binary.charCodeAt(offset)
  return bytes
}

export async function uploadMcpCapture(
  input: z.infer<z.ZodObject<typeof mcpUploadInput>>,
  env: Env,
  origin: string,
) {
  const bytes = decodeBase64(input.dataBase64)
  await ensureSchema()
  const id = crypto.randomUUID().split("-")[0]
  // The storage key must not collide when an eight-character share ID does.
  const r2Key = `uploads/${crypto.randomUUID()}/original`
  await env.BUCKET.put(r2Key, bytes, {
    httpMetadata: { contentType: input.contentType },
    customMetadata: { originalName: input.filename },
  })
  try {
    await db.insert(uploads).values({
      id,
      filename: input.filename,
      contentType: input.contentType,
      size: bytes.byteLength,
      width: input.width ?? null,
      height: input.height ?? null,
      duration: input.duration ?? null,
      title: input.title || null,
      socialEnabled: input.socialEnabled ?? true,
      mediaType: input.contentType.startsWith("video/") ? "video" : "image",
      r2Key,
    })
  } catch (error) {
    try {
      await env.BUCKET.delete(r2Key)
    } catch {
      // Do not log request content, identity, or internal storage identifiers.
      console.error("MCP upload cleanup failed")
    }
    throw error
  }
  return {
    id,
    url: new URL(`/${id}`, origin).toString(),
    filename: input.filename,
    size: bytes.byteLength,
  }
}

// Bound the entire JSON-RPC body before the SDK buffers/parses it, including
// chunked requests or callers that lie about Content-Length.
export async function boundedMcpRequest(
  request: Request,
): Promise<Request | null> {
  if (request.method !== "POST" || !request.body) return request
  const reader = request.body.getReader()
  const chunks: Array<Uint8Array> = []
  let size = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_MCP_REQUEST_BYTES) {
        await reader.cancel()
        return null
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const body = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    body.set(chunk, offset)
    offset += chunk.byteLength
  }
  const headers = new Headers(request.headers)
  headers.delete("content-length")
  return new Request(request.url, {
    method: request.method,
    headers,
    body,
    signal: request.signal,
  })
}

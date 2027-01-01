/** LRU of compressed immutable blocks. Decoded buffers belong to the current scene. */
export class GeometryCache {
  #entries = new Map()
  bytes = 0
  constructor(limit = 48 * 1024 * 1024) { this.limit = limit }
  get(key) {
    const value = this.#entries.get(key)
    if (value) {
      this.#entries.delete(key)
      this.#entries.set(key, value)
    }
    return value
  }
  put(key, value) {
    if (value.byteLength > this.limit || !value.byteLength) return
    this.drop(key)
    while (this.bytes + value.byteLength > this.limit) this.drop(this.#entries.keys().next().value)
    this.#entries.set(key, value)
    this.bytes += value.byteLength
  }
  drop(key) {
    this.bytes -= this.#entries.get(key)?.byteLength || 0
    this.#entries.delete(key)
  }
}

export const sharedCache = new GeometryCache()

export async function inflate(data, max, signal) {
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('gzip'), { signal })
  const reader = stream.getReader()
  const parts = []
  let length = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    length += value.byteLength
    if (length > max) {
      await reader.cancel()
      throw Error('Geometry size exceeds declared size')
    }
    parts.push(value)
  }
  const bytes = new Uint8Array(length)
  let offset = 0
  for (const part of parts) {
    bytes.set(part, offset)
    offset += part.length
  }
  return bytes.buffer
}

export function decodeBlock(block, data, versionId, modelBounds) {
  if (data.byteLength !== block.bytes) throw Error('Truncated geometry block')
  let offset = 0
  const items = block.items.map(({ positions, indices, ...item }) => {
    if (![positions, indices].every(n => Number.isSafeInteger(n) && n >= 0 && n % 3 === 0)) {
      throw Error('Invalid geometry lengths')
    }
    if (positions) item.positions = new Float32Array(data, offset, positions)
    offset += positions * 4
    if (indices) {
      item.indices = new Uint32Array(data, offset, indices)
      if (item.indices.some(i => i >= positions / 3)) throw Error('Invalid geometry index')
    }
    offset += indices * 4
    return { ...item, modelVersionId: versionId, modelBounds }
  })
  if (offset !== data.byteLength) throw Error('Unexpected geometry bytes')
  return items
}

export function priorityOrder(blocks, versionId, selection) {
  const guids = new Set(), numbers = new Set()
  for (const entry of selection || []) {
    if (entry?.modelVersionId && entry.modelVersionId !== versionId) continue
    if (entry?.guid) guids.add(entry.guid)
    else numbers.add(entry?.elNum ?? entry)
  }
  const first = [], rest = []
  blocks.forEach(({ items }, index) => {
    const hit = items.some(x => guids.has(x.guid) || numbers.has(x.elNum))
    ;(hit ? first : rest).push(index)
  })
  return first.concat(rest)
}

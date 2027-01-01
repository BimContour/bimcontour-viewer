import { decodeBlock, inflate, priorityOrder, sharedCache } from './blocks.js'

/** Works with Storage directly or a BI proxy. A missing v2 manifest means a legacy publication. */
export async function loadVersionGeometry({
  baseUrl = 'http://127.0.0.1:8788', versionId, fetchImpl = globalThis.fetch,
  pageSize = 2000, signal, onProgress, onChunk, onReset, onFallback,
  selection = [], binary = true, cache = sharedCache, assetUrl, legacyPage,
} = {}) {
  if (!versionId) throw new Error('versionId обязателен')
  const root = String(baseUrl || '').replace(/\/+$/, '') + '/api/versions/' + encodeURIComponent(versionId) + '/geometry'
  const asset = assetUrl || (part => root + '/v2/' + part)
  const items = []
  async function emit(batch, total, bounds) {
    signal?.throwIfAborted()
    for (const item of batch) items.push(item)
    await onChunk?.(batch, { bounds, loaded: items.length, total })
    signal?.throwIfAborted()
    onProgress?.({ loaded: items.length, total })
  }
  signal?.throwIfAborted()
  if (binary && typeof DecompressionStream === 'function') {
    const response = await fetchImpl(asset('manifest'), { signal })
    if (response.ok && response.headers?.get('content-type')?.includes('application/gzip')) {
      let manifest
      try {
        const raw = await inflate(await response.arrayBuffer(), 128 * 1024 * 1024, signal)
        manifest = JSON.parse(new TextDecoder().decode(raw))
        if (manifest.format !== 2 || manifest.versionId !== versionId || manifest.units !== 'm' ||
            !Array.isArray(manifest.blocks) || manifest.blocks.reduce((n, b) => n + b.items.length, 0) !== manifest.total) {
          throw Error('Invalid geometry manifest')
        }
        const order = priorityOrder(manifest.blocks, versionId, selection)
        // Publish the priority block immediately, then amortize scene updates.
        let batchBytes = 0, pending = []
        for (const index of order) {
          signal?.throwIfAborted()
          const block = manifest.blocks[index]
          if (!Number.isSafeInteger(block.bytes) || block.bytes < 0 || block.bytes > 64 * 1024 * 1024) throw Error('Invalid block size')
          const url = asset(index)
          const key = url + '#' + block.hash
          const hit = cache?.get(key)
          let compressed = hit, batch
          try {
            if (!compressed) {
              const r = await fetchImpl(url, { signal })
              if (!r.ok) throw Error('Geometry HTTP ' + r.status)
              compressed = await r.arrayBuffer()
            }
            const data = await inflate(compressed, block.bytes, signal)
            if (globalThis.crypto?.subtle) {
              const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data))
              const hash = Array.from(digest, v => v.toString(16).padStart(2, '0')).join('')
              if (hash !== block.hash) throw Error('Geometry digest mismatch')
            }
            batch = decodeBlock(block, data, versionId, manifest.bounds)
            if (!hit) cache?.put(key, compressed)
          } catch (error) {
            cache?.drop(key)
            throw error
          }
          for (const item of batch) pending.push(item)
          batchBytes += block.bytes
          if (!items.length || batchBytes >= 16 * 1024 * 1024 || items.length + pending.length === manifest.total) {
            await emit(pending, manifest.total, manifest.bounds)
            pending = []
            batchBytes = 0
          }
        }
        return { versionId, total: manifest.total, items }
      } catch (error) {
        signal?.throwIfAborted()
        if (items.length && onChunk && !onReset) throw error
        onFallback?.(error)
        items.length = 0
        onReset?.()
      }
    } else if (!response.ok && ![404, 405, 501].includes(response.status)) {
      throw Error('Geometry manifest HTTP ' + response.status)
    }
  }
  async function readPage(offset) {
    const query = new URLSearchParams({ offset: String(offset), limit: String(pageSize) })
    const response = await fetchImpl(root + '?' + query, { headers: { Accept: 'application/json' }, signal })
    if (!response.ok) {
      let message = 'BimContour Storage HTTP ' + response.status
      try { message = (await response.json()).error?.message || message } catch { /* HTTP status */ }
      throw Error(message)
    }
    return response.json()
  }
  let total
  do {
    signal?.throwIfAborted()
    const page = await (legacyPage || readPage)(items.length, pageSize, signal)
    total ??= Number(page.total)
    if (!Number.isSafeInteger(total) || total < 0 || Number(page.total) !== total ||
        !Array.isArray(page.items) || items.length + page.items.length > total ||
        (!page.items.length && items.length < total)) throw Error('Неполная геометрия модели')
    await emit(page.items.map(item => ({ ...item, modelVersionId: versionId })), total)
  } while (items.length < total)
  return { versionId, total, items }
}

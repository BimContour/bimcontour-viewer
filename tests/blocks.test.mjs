import test from 'node:test'
import assert from 'node:assert/strict'
import { gzipSync } from 'node:zlib'
import { createHash } from 'node:crypto'
import { GeometryCache, decodeBlock } from '../src/core/blocks.js'
import { loadVersionGeometry } from '../src/core/storage.js'
import { isItemSelected } from '../src/core/geometry.js'

function fixture() {
  const calls = []
  const data = [1,2].map(n => new Float32Array([0,0,0, 1,0,0, 0,n,0]))
  const blocks = data.map((bytes, i) => ({
    bytes: bytes.byteLength, hash: createHash('sha256').update(bytes).digest('hex'),
    items: [{ guid: 'e' + i, elNum: i, positions: 9, indices: 0, triangles: 1 }],
  }))
  const manifest = { format: 2, units: 'm', versionId: 'v', total: 2, blocks }
  const options = {
    versionId: 'v', cache: new GeometryCache(1024), selection: [{ modelVersionId: 'v', elNum: 1 }],
    fetchImpl: async url => {
      const part = url.split('/').pop()
      calls.push(part)
      return new Response(gzipSync(part === 'manifest' ? JSON.stringify(manifest) : data[Number(part)]),
        { headers: { 'Content-Type': 'application/gzip' } })
    },
  }
  return { calls, manifest, options }
}

test('selected block arrives first, both buffers survive, cached payloads avoid second download', async () => {
  const { calls, options } = fixture()
  const progress = []
  const { items } = await loadVersionGeometry({ ...options, onChunk: chunk => progress.push(chunk[0].elNum) })
  assert.deepEqual(progress, [1,0])
  assert.equal(items[0].positions[7], 2)
  assert.ok(items[1].positions instanceof Float32Array)
  await loadVersionGeometry(options)
  assert.deepEqual(calls, ['manifest','1','0','manifest'])
  assert.equal(isItemSelected(items[0], [{ guid:'e1', modelVersionId:'other' }]), false)
})

test('abort during first batch stops remaining downloads', async () => {
  const { calls, options } = fixture()
  const controller = new AbortController()
  await assert.rejects(loadVersionGeometry({ ...options, signal:controller.signal,
    onChunk: () => controller.abort() }), { name: 'AbortError' })
  assert.deepEqual(calls,['manifest','1'])
})

test('corrupt second block resets partial scene then falls back to complete v1 data', async () => {
  const { manifest, options } = fixture()
  manifest.blocks[0].hash = 'bad'
  const scene = []
  await loadVersionGeometry({ ...options, onChunk: batch => scene.push(...batch),
    onReset: () => { scene.length = 0 },
    legacyPage: async () => ({total:1,items:[{guid:'legacy'}]}) })
  assert.deepEqual(scene,[{guid:'legacy',modelVersionId:'v'}])
})

test('legacy server and empty intermediate page cannot produce silent partial success', async () => {
  await assert.rejects(loadVersionGeometry({ versionId:'v', fetchImpl:async () => new Response(null,{status:404}),
    legacyPage: async () => ({total:5,items:[]}) }), /Неполная/)
})

test('LRU promotes hits and respects byte budget', () => {
  const cache = new GeometryCache(5)
  for (const key of ['a','b']) cache.put(key,new ArrayBuffer(2))
  cache.get('a')
  cache.put('c',new ArrayBuffer(3))
  assert.equal(cache.get('b'),undefined)
  assert.equal(cache.bytes,5)
  cache.put('d',new ArrayBuffer(8))
  assert.equal(cache.bytes,5)
})

test('index decoder rejects out-of-range references and truncated data', () => {
  const block = {bytes:48,items:[{positions:9,indices:3}]}
  const data = new ArrayBuffer(48)
  const indices = new Uint32Array(data,36)
  indices.set([0,1,2])
  assert.deepEqual(decodeBlock(block,data,'v')[0].indices,indices)
  indices[2] = 3
  assert.throws(() => decodeBlock(block,data,'v'), /index/)
  assert.throws(() => decodeBlock(block,new ArrayBuffer(4),'v'), /Truncated/)
})

test('progressive snapshots only construct new meshes and keep the first camera fit', async () => {
  const { BimContourScene } = await import('../src/core/scene.js')
  const scene = Object.create(BimContourScene.prototype)
  const built = []
  let fits = 0
  Object.assign(scene, { items: [], footprints: [], root: {}, modelBounds: null,
    setMeasuring() {}, clearMeshes() {}, addMesh: item => built.push(item.guid), fit: () => fits++,
    applyVisibility() {}, setLevels() {}, onReady() {} })
  const { options, manifest } = fixture()
  manifest.bounds = { min:[0,0,0], max:[1,2,0] }
  const snapshots = []
  await loadVersionGeometry({ ...options, onChunk: chunk => {
    snapshots.push(...chunk)
    scene.syncItems(snapshots.slice())
  } })
  scene.syncItems(snapshots)
  assert.deepEqual(built,['e1','e0'])
  assert.equal(fits,1)
})

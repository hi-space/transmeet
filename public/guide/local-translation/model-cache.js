// WebKit profiles without OPFS can store ArrayBuffers in IndexedDB even when
// storing a Blob fails. Fixed-size chunks also avoid per-record size limits.
const chunkSize = 4 * 1024 * 1024

// The async wllama reader requests bounded slices on the main thread. Satisfy those
// from IndexedDB directly so WebKit never has to stage another full copy of a model.
function fileRange(readChunk, start, end) {
  const size = end - start
  function offset(value) {
    return value < 0 ? Math.max(size + value, 0) : Math.min(size, value)
  }
  return {
    size,
    slice(from = 0, to = size) {
      const first = start + offset(from)
      return fileRange(readChunk, first, Math.max(first, start + offset(to)))
    },
    async arrayBuffer() {
      const output = new Uint8Array(size)
      for (let position = start; position < end; ) {
        const index = Math.floor(position / chunkSize)
        const chunk = await readChunk(index)
        const within = position % chunkSize
        const length = Math.min(end - position, chunk.length - within)
        if (length <= 0) throw new Error('Incomplete model file')
        output.set(chunk.subarray(within, within + length), position - start)
        position += length
      }
      return output.buffer
    },
  }
}

export async function browserCache(useRangeReads = () => false) {
  const db = await new Promise((resolve, reject) => {
    const open = indexedDB.open('transmeet-local-model-chunks-v1', 1)
    open.onupgradeneeded = () => {
      open.result.createObjectStore('chunks')
      open.result.createObjectStore('sizes')
    }
    open.onsuccess = () => resolve(open.result)
    open.onerror = () => reject(open.error)
  })
  const range = (key, version) =>
    IDBKeyRange.bound(
      version ? [key, version, 0] : [key],
      version ? [key, version, Number.MAX_SAFE_INTEGER] : [key, []]
    )
  function change(stores, write) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(stores, 'readwrite')
      tx.oncomplete = () => resolve()
      tx.onabort = () => reject(tx.error)
      write(tx)
    })
  }
  function all(store, keyRange, map) {
    return new Promise((resolve, reject) => {
      const entries = []
      const request = db.transaction(store).objectStore(store).openCursor(keyRange)
      request.onerror = () => reject(request.error)
      request.onsuccess = () => {
        const cursor = request.result
        if (!cursor) {
          resolve(entries)
          return
        }
        entries.push(map(cursor))
        cursor.continue()
      }
    })
  }
  function remove(key) {
    return change(['chunks', 'sizes'], (tx) => {
      tx.objectStore('chunks').delete(range(key))
      tx.objectStore('sizes').delete(key)
    })
  }
  return {
    isSupported: () => true,
    async getSize(key) {
      const [size] = await all('sizes', IDBKeyRange.only(key), (c) => c.value)
      return size?.bytes ?? -1
    },
    list() {
      return all('sizes', null, (c) => ({ key: c.key, size: c.value.bytes }))
    },
    async read(key) {
      const [file] = await all('sizes', IDBKeyRange.only(key), (c) => c.value)
      if (!file) return null
      const part = async (index) => {
        const bytes = await new Promise((resolve, reject) => {
          const request = db
            .transaction('chunks')
            .objectStore('chunks')
            .get([key, file.version, index])
          request.onsuccess = () => resolve(request.result)
          request.onerror = () => reject(request.error)
        })
        if (!bytes) throw new Error('Incomplete model file')
        return new Uint8Array(bytes)
      }
      if (file.bytes <= chunkSize) {
        return new Blob(file.bytes ? [await part(0)] : [])
      }
      if (useRangeReads()) return fileRange(part, 0, file.bytes)
      // A Blob composed of hundreds of JS-backed parts can exceed Safari's
      // memory budget during WASM startup. Materialize one disk-backed response.
      const staging = await caches.open('transmeet-model-read')
      const url = new URL(
        './cached-model/' + encodeURIComponent(key) + '/' + crypto.randomUUID(),
        location.href
      )
      let offset = 0
      const stream = new ReadableStream({
        async pull(controller) {
          if (offset >= file.bytes) {
            controller.close()
            return
          }
          const bytes = await part(Math.floor(offset / chunkSize))
          offset += bytes.byteLength
          controller.enqueue(bytes)
        },
      })
      try {
        await staging.put(url, new Response(stream))
        const response = await staging.match(url)
        const blob = await response.blob()
        return blob.size === file.bytes ? blob : null
      } finally {
        await staging.delete(url)
      }
    },
    async write(key, stream) {
      const reader = stream.getReader()
      const version = crypto.randomUUID()
      let buffer = new Uint8Array(chunkSize),
        used = 0,
        index = 0,
        total = 0
      const flush = async () => {
        const bytes = used === chunkSize ? buffer.buffer : buffer.slice(0, used).buffer
        await change('chunks', (tx) => tx.objectStore('chunks').put(bytes, [key, version, index++]))
        buffer = new Uint8Array(chunkSize)
        used = 0
      }
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          for (let pos = 0; pos < value.length; ) {
            const length = Math.min(chunkSize - used, value.length - pos)
            buffer.set(value.subarray(pos, pos + length), used)
            pos += length
            used += length
            total += length
            if (used === chunkSize) await flush()
          }
        }
        if (used) await flush()
        // Only complete immutable model files are visible to the loader.
        await change(['chunks', 'sizes'], (tx) => {
          const sizes = tx.objectStore('sizes')
          const old = sizes.get(key)
          old.onsuccess = () => {
            if (old.result) tx.objectStore('chunks').delete(range(key, old.result.version))
            sizes.put({ bytes: total, version }, key)
          }
        })
      } catch (error) {
        await reader.cancel().catch(() => {})
        await change('chunks', (tx) => tx.objectStore('chunks').delete(range(key, version)))
        throw error
      } finally {
        reader.releaseLock()
      }
    },
    delete: remove,
  }
}

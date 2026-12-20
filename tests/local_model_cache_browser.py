"""Test the preview's WebKit storage fallback against a running static export."""
import asyncio
import os

from playwright.async_api import async_playwright


async def main():
    base = os.environ.get("TRANSMEET_TEST_URL", "http://127.0.0.1:3187").rstrip("/")
    async with async_playwright() as playwright:
        for engine in (playwright.chromium, playwright.webkit):
            browser = await engine.launch()
            try:
                page = await browser.new_page()
                await page.goto(base + "/guide/local-translation/index.html")
                await page.evaluate("""async () => {
                    const cache = await (await import('./model-cache.js')).browserCache()
                    const bytes = new Uint8Array(4 * 1024 * 1024 + 7)
                    bytes[bytes.length - 1] = 123
                    await cache.write('fixture', new Response(bytes).body)
                    const broken = new ReadableStream({start(c) { c.error(new Error('cancelled')) }})
                    try { await cache.write('fixture', broken) } catch {}
                }""")
                await page.reload()
                result = await page.evaluate("""async () => {
                    const cache = await (await import('./model-cache.js')).browserCache()
                    const file = await cache.read('fixture')
                    const ranges = await (await import('./model-cache.js')).browserCache(() => true)
                    const range = await ranges.read('fixture')
                    const edge = await range.slice(4 * 1024 * 1024 - 2).slice(-8).arrayBuffer()
                    if (edge.byteLength !== 8 || new Uint8Array(edge)[7] !== 123) throw Error('bad range')
                    const last = new Uint8Array(await file.slice(-1).arrayBuffer())[0]
                    const size = await cache.getSize('fixture')
                    await cache.delete('fixture')
                    return [size, last, await cache.read('fixture')]
                }""")
                assert result == [4 * 1024 * 1024 + 7, 123, None], result
                print(engine.name, "chunked write, interrupted replacement, reload and deletion passed", flush=True)
            finally:
                await browser.close()


if __name__ == "__main__":
    asyncio.run(main())

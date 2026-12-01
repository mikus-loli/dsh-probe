"""Screenshot every probe page at one viewport, for the UI review.

Usage (inside the browser container, which has chromium and websockets):
    /lsiopy/bin/python3 scripts/screenshots.py 1440 1100 pc
    /lsiopy/bin/python3 scripts/screenshots.py 390 844 ph

It logs in with the account named at the top, walks the console and writes PNGs
to /tmp/shots2, then prints the horizontal-overflow measurement — the one
number that decides whether a layout is broken at that width.
"""
import asyncio, base64, json, sys, urllib.request
import websockets

PORT = 9223
ORIGIN = "http://127.0.0.1:3080"
OUT = "/tmp/shots2"
TABS = ["Remote", "Terminal", "Files", "Latency", "Alerts", "Audit", "Settings"]

async def main(width, height, tag):
    pages = json.load(urllib.request.urlopen(f"http://127.0.0.1:{PORT}/json"))
    async with websockets.connect(pages[0]["webSocketDebuggerUrl"], max_size=128*1024*1024) as ws:
        seq = 0
        async def call(m, p=None):
            nonlocal seq; seq += 1
            await ws.send(json.dumps({"id": seq, "method": m, "params": p or {}}))
            while True:
                msg = json.loads(await ws.recv())
                if msg.get("id") == seq:
                    if "error" in msg: raise RuntimeError(f"{m}: {msg['error']}")
                    return msg.get("result", {})
        async def ev(e):
            r = await call("Runtime.evaluate", {"expression": e, "awaitPromise": True, "returnByValue": True})
            res = r.get("result", {})
            if res.get("subtype") == "error": raise RuntimeError(str(res.get("description"))[:400])
            return res.get("value")
        async def shot(name):
            r = await call("Page.captureScreenshot", {"format": "png", "captureBeyondViewport": True})
            path = f"{OUT}/{tag}-{name}.png"
            open(path, "wb").write(base64.b64decode(r["data"]))
            print(path)
        def click(selector_js):
            return ev(f"""(() => {{ const b = {selector_js}; if (!b) return false; b.click(); return true; }})()""")

        await call("Page.enable"); await call("Runtime.enable")
        await call("Emulation.setDeviceMetricsOverride", {"width": width, "height": height, "deviceScaleFactor": 1, "mobile": width < 700})
        await call("Page.navigate", {"url": ORIGIN + "/"}); await asyncio.sleep(5)
        await ev("""fetch('/auth/login',{method:'POST',headers:{'content-type':'application/json'},credentials:'same-origin',body:JSON.stringify({username:'probe-shots',password:'Shots-2026-Dec!'})}).then(r=>r.status)""")
        await call("Page.navigate", {"url": ORIGIN + "/"}); await asyncio.sleep(6)

        await click("""[...document.querySelectorAll('a,button,div[role=button],li')].find(x => (x.textContent||'').trim().toLowerCase() === 'probe')""")
        await asyncio.sleep(4)
        await shot("01-wall")

        # Node detail modal.
        opened = await click("""[...document.querySelectorAll('[data-dsh-probe-view] *')].find(x => /本机/.test(x.textContent||'') && x.className && /node|card|item/i.test(x.className))""")
        await asyncio.sleep(3)
        await shot("02-detail")
        if opened:
            await click("""[...document.querySelectorAll('button')].find(x => (x.textContent||'').trim() === '×')""")
            await asyncio.sleep(1)

        # Dark theme, same wall.
        await click("""[...document.querySelectorAll('button')].find(x => /theme/i.test(x.className||''))""")
        await asyncio.sleep(2)
        await shot("03-wall-dark")
        await click("""[...document.querySelectorAll('button')].find(x => /theme/i.test(x.className||''))""")
        await asyncio.sleep(2)

        # The console, opened by the gear.
        gear = await click("""[...document.querySelectorAll('button')].find(x => (x.title||'') === 'Probe settings')""")
        print("gear:", gear)
        await asyncio.sleep(3)
        await shot("04-hosts")

        for index, label in enumerate(TABS, start=5):
            await click(f"""[...document.querySelectorAll('button')].find(x => (x.textContent||'').trim() === {json.dumps(label)})""")
            await asyncio.sleep(2.5)
            await shot(f"{index:02d}-{label.lower()}")

        overflow = await ev("""(() => {
          const de = document.documentElement;
          const bad = [...document.querySelectorAll('[data-dsh-probe-view] *')]
            .filter(el => el.scrollWidth > el.clientWidth + 2 && el.clientWidth > 0 && getComputedStyle(el).overflowX === 'visible');
          return {doc: de.scrollWidth + '>' + de.clientWidth, count: bad.length,
                  sample: bad.slice(0,6).map(el => (typeof el.className === 'string' ? el.className : el.tagName) + ':' + el.scrollWidth + '>' + el.clientWidth)};
        })()""")
        print("OVERFLOW", json.dumps(overflow))

asyncio.run(main(int(sys.argv[1]), int(sys.argv[2]), sys.argv[3]))

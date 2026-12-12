# Renders brand/src/<name>.html to brand/<name>.png. Usage: python3 render.py name:w:h:outw:outh ...
import asyncio, sys, pathlib
from playwright.async_api import async_playwright
from PIL import Image
here = pathlib.Path(__file__).parent
jobs = [a.split(':') for a in sys.argv[1:]]
async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch(executable_path="/usr/bin/google-chrome", args=["--no-sandbox"])
        for name, w, h, ow, oh in jobs:
            pg = await b.new_page(viewport={'width': int(w), 'height': int(h)}, device_scale_factor=2)
            errs = []; pg.on('pageerror', lambda e: errs.append(str(e)))
            await pg.goto(f'file://{here}/{name}.html')
            await pg.wait_for_function('window.DONE===1', timeout=15000)
            await pg.wait_for_timeout(250)
            await pg.screenshot(path='/tmp/_r.png')
            Image.open('/tmp/_r.png').convert('RGB').resize((int(ow), int(oh)), Image.LANCZOS).save(here.parent / f'{name}.png')
            print(name, 'ok', errs)
        await b.close()
asyncio.run(main())

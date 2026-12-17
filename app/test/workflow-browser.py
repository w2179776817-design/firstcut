"""Run with python3 test/workflow-browser.py after npm run build.

Requires Python Playwright, a local Chromium executable and ffmpeg. All app state is
temporary. A fresh backend process receives an explicit environment allowlist.
"""
import argparse
import asyncio
from contextlib import asynccontextmanager
import io
import os
from pathlib import Path
import re
import shutil
import socket
import struct
import subprocess
import tempfile
import wave
import zlib
from urllib.parse import urlsplit

try:
    from playwright.async_api import async_playwright, expect
except ImportError:
    async_playwright = None

APP = Path(__file__).resolve().parents[1]
WF = "/api/workflow"
TIMEOUT = 10000


def png_bytes():
    """Write a deterministic, decodable 16×12 RGB PNG with stdlib only."""
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
    rows = b"".join(b"\x00" + bytes([15, 115, 180]) * 16 for _ in range(12))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 16, 12, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(rows)) + chunk(b"IEND", b""))


def make_media(root):
    image = root / "青色样片.png"
    video = root / "红色短片.mp4"
    image.write_bytes(png_bytes())
    subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i",
                    "color=c=red:s=32x24:r=5", "-t", "0.4", "-threads", "1", "-pix_fmt",
                    "yuv420p", "-c:v", "libx264", str(video)], check=True)
    return image, video


@asynccontextmanager
async def local_server(root, *, offline=True, fixture_preload=None):
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
    data = root / "fixture"
    if not (APP / "web/dist/index.html").exists():
        raise RuntimeError("Run npm run build before the browser acceptance test")
    stub = root / "provider-stub"
    stub.write_text("#!/bin/sh\nprintf '%s\\n' \"$1\" >> \"$(dirname \"$0\")/cli-calls\"\nprintf '{}'\n")
    stub.chmod(0o700)
    env = {
        "HOME": str(root), "TMPDIR": str(root), "PATH": os.environ["PATH"],
        "PORT": str(port), "HOST": "127.0.0.1", "NODE_ENV": "production", "STUDIO_LOCAL_HTTP_PREVIEW": "1",
        "STUDIO_DATA_DIR": str(data), "STUDIO_OFFLINE": "1" if offline else "0", "FFMPEG_PATH": shutil.which("ffmpeg"),
        "FFPROBE_PATH": shutil.which("ffprobe"),
        "XYQ_CLI": str(stub), "STUDIO_PASSWORD": "test-only-studio-password",
    }
    proc = await asyncio.create_subprocess_exec(
        shutil.which("node"), *(["--import", fixture_preload.as_uri()] if fixture_preload else []),
        "--import", "tsx", "server/src/index.ts", cwd=APP, env=env,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT)
    try:
        for _ in range(160):
            if proc.returncode is not None:
                raise RuntimeError((await proc.stdout.read()).decode(errors="replace"))
            try:
                _, writer = await asyncio.open_connection("127.0.0.1", port)
                writer.close()
                await writer.wait_closed()
                break
            except OSError:
                await asyncio.sleep(0.1)
        else:
            raise RuntimeError("Disposable server did not become ready")
        yield f"http://127.0.0.1:{port}", data
    finally:
        if proc.returncode is None:
            proc.terminate()
            await proc.wait()


async def state(page, path):
    response = await page.request.get(WF + path)
    assert response.ok, f"{response.status} {await response.text()}"
    return await response.json()


async def create(page, path, title):
    response = await page.request.post(WF + path, data={"title": title})
    assert response.ok, await response.text()
    return (await response.json())["id"]


async def until_state(page, path, condition):
    for _ in range(90):
        value = await state(page, path)
        if condition(value):
            return value
        await asyncio.sleep(0.1)
    raise AssertionError(f"{path} did not reach expected state: {value}")


async def no_overflow(page, label):
    dimensions = await page.evaluate("""() => ({
      viewport:document.documentElement.clientWidth, page:document.documentElement.scrollWidth,
      body:document.body.scrollWidth
    })""")
    assert max(dimensions["body"], dimensions["page"]) <= dimensions["viewport"] + 1, (label, dimensions)


async def shot(page, folder, name):
    if folder:
        await page.screenshot(path=str(folder / (name + ".png")), animations="disabled")


async def goto_hash(page, fragment):
    await page.evaluate("(fragment) => {location.hash = fragment}", fragment)
    await page.wait_for_url("**#" + fragment)


async def assert_ime_safe(page, field, text, submits):
    before = len(submits)
    # A WebView offers the composing flag and keyCode 229 while its IME candidate is pending.
    await field.fill(text)
    await field.dispatch_event("compositionstart", {"data": "zhong"})
    await field.dispatch_event("keydown", {"key": "Enter", "code": "Enter", "keyCode": 229, "isComposing": True})
    await field.dispatch_event("compositionend", {"data": "中"})
    await field.press("Enter")
    assert len(submits) == before, "IME Return unexpectedly submitted a message"


class ResponseGate:
    """Hold a real browser POST immediately before or just after the loopback backend."""
    def __init__(self, before):
        self.before = before
        self.entered = asyncio.Event()
        self.release = asyncio.Event()
        self.finished = asyncio.Event()

    async def route(self, route):
        if route.request.method != "POST":
            return await route.continue_()
        try:
            if self.before:
                self.entered.set()
                await self.release.wait()
                # Let the browser send its own request: interception does not carry a file upload's body.
                return await route.continue_()
            response = await route.fetch()
            self.entered.set()
            await self.release.wait()
            await route.fulfill(response=response)
        finally:
            self.finished.set()


async def assert_no_service_controls(page):
    assert await page.locator('a[href^="#/settings"], input[type="password"], input[type="url"]').count() == 0
    labels = await page.locator("button,a,label,legend,[aria-label]").evaluate_all("""nodes => nodes.flatMap(el => [
      el.getAttribute('aria-label'), el.matches('button,a,label,legend') && el.textContent
    ].filter(Boolean))""")
    config_label = re.compile(r"工作室设置|导演类型|服务预设|接口地址|服务地址|供应商设置|凭据|密钥|API[ _-]?Key|Base[ _-]?URL|保存设置", re.I)
    assert not [label for label in labels if config_label.search(label)]


async def browser_case(browser, base, data, width, evidence, image, video):
    mobile = width < 760
    context = await browser.new_context(base_url=base, viewport={"width": width, "height": 780},
                                        is_mobile=mobile, has_touch=mobile, device_scale_factor=1,
                                        reduced_motion="reduce", locale="zh-CN", service_workers="block")
    page = await context.new_page()
    page.set_default_timeout(TIMEOUT)
    external, errors, submissions, settings_requests = [], [], [], []
    def observe_request(request):
        path = urlsplit(request.url).path
        if re.match(r"^/api/settings(?:/|$)", path):
            settings_requests.append((request.method, path))
        if request.method == "POST" and path.endswith("/messages"):
            submissions.append(request.url)
    def matches(response, path, status):
        return urlsplit(response.url).path == path and response.status == status
    async def local_only(route):
        if route.request.url.startswith(base + "/"):
            return await route.continue_()
        external.append(route.request.url)
        await route.abort()
    await context.route("http**://**/*", local_only)
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("request", observe_request)
    try:
        async with page.expect_response(lambda res: matches(res, "/api/health", 401)):
            await page.goto("/#/settings")
        await page.get_by_label("访问密码").fill("test-only-studio-password")
        async with page.expect_response(lambda res: matches(res, "/api/health", 200)), \
                   page.expect_response(lambda res: matches(res, "/api/login", 200)):
            await page.get_by_role("button", name="进入工作室").click()
        await page.wait_for_url("**#/")
        tabs = page.get_by_role("navigation", name="主导航").get_by_role("link")
        await expect(tabs).to_have_text(["首页", "项目", "素材库", "音乐库"])
        current_tab = page.get_by_role("link", name="首页", exact=True)
        assert await current_tab.evaluate("""el => getComputedStyle(el).color !== getComputedStyle(el).backgroundColor"""), "current navigation label is invisible"
        await assert_no_service_controls(page)
        await goto_hash(page, "/projects")
        await expect(page.locator("#project-search")).to_be_visible()
        await page.locator("button.status-trigger").click()
        await expect(page.locator("#studio-status")).to_be_visible()
        assert await page.locator("#studio-status input,#studio-status select,#studio-status form").count() == 0
        await assert_no_service_controls(page)
        await page.evaluate("location.hash='/settings'")
        await page.wait_for_url("**#/")
        await assert_no_service_controls(page)
        title = page.get_by_role("heading", name="What’s next?")
        await expect(title).to_be_visible()
        assert await title.evaluate("""el => {
          const range = document.createRange(); range.selectNodeContents(el);
          return range.getClientRects().length === 1;
        }"""), "headline wrapped"
        await no_overflow(page, "home")
        await shot(page, evidence, f"{width}-home")
        timing = await page.evaluate("""() => ({
          navigationMs: Math.round(performance.getEntriesByType('navigation')[0].duration),
          firstPaintMs: Math.round(performance.getEntriesByName('first-contentful-paint')[0]?.startTime || 0)
        })""")
        print(f"Local Chromium {width}px startup: {timing}", flush=True)
        await home_and_projects(page, width, evidence, image, video, submissions)
        await music_recovery(page, width)
        assert not settings_requests, settings_requests
        await assert_no_service_controls(page)
        assert not external, external
        assert not errors, errors
        journal = data.parent / "cli-calls"
        calls = journal.read_text().splitlines() if journal.exists() else []
        assert all(call in {"status", "get-credit-balance"} for call in calls), calls
        print(f"PASS Chromium {width}px · authenticated public UI, zero settings requests, home box opens a work with words + files, IME + creation/upload races, project page manages only, viewport", flush=True)
    except Exception:
        print(f"FAIL Chromium {width}px at {page.url}\n{(await page.locator('body').inner_text())[:1500]}", flush=True)
        await shot(page, evidence, f"{width}-failure")
        raise
    finally:
        await context.close()

async def start_work(page, text, files=(), previous=None):
    """The home box opens a new work: words and attached files, then one send."""
    await goto_hash(page, "/")
    box = page.get_by_label("想做的视频")
    await box.fill(text)
    if files:
        await page.locator('input[aria-label="选择图片或视频文件"]').set_input_files(list(files))
        await expect(page.locator(".sea-attached")).to_be_visible()
    old = page.url
    await page.get_by_role("button", name="开始创作", exact=True).click()
    await page.wait_for_function("old => location.href !== old && /^#\\/trial\\/projects\\//.test(location.hash)", arg=old)
    work = page.url.split("/")[-1]
    assert work != previous
    await expect(page.get_by_label("制作需求")).to_be_visible()
    return work


async def music_recovery(page, width):
    pattern = "**/api/music"
    # A proxy can send a 200 response with incomplete JSON. The music screen must offer recovery.
    await page.route(pattern, lambda route: route.fulfill(status=200, content_type="application/json", body="["))
    await goto_hash(page, "/music")
    retry = page.get_by_role("button", name="重新读取")
    await expect(retry).to_be_visible()
    await expect(page.get_by_role("alert")).to_contain_text("工作室返回的资料不完整")
    await page.unroute(pattern)
    await retry.click()
    await expect(page.get_by_text("还没有导入背景音乐。", exact=False)).to_be_visible()
    track = f"acceptance-{width}.wav"
    audio = io.BytesIO()
    with wave.open(audio, "wb") as wav:
        wav.setparams((1, 2, 8000, 0, "NONE", ""))
        wav.writeframes(b"\x00\x00" * 8000)
    await page.locator('input[type="file"]').set_input_files({
        "name": track, "mimeType": "audio/wav", "buffer": audio.getvalue()})
    await expect(page.get_by_role("heading", name=track, exact=True)).to_be_visible()
    await page.wait_for_function("""() => document.querySelector('audio')?.duration === 1""")
    remove = page.get_by_role("button", name="删除 " + track, exact=True)
    await remove.click()
    confirm = page.get_by_role("dialog", name="删除这首配乐？")
    await confirm.get_by_role("button", name="取消", exact=True).click()
    await expect(confirm).to_have_count(0)
    await expect(remove).to_be_visible()
    await remove.click()
    await confirm.get_by_role("button", name="删除配乐", exact=True).click()
    await expect(remove).to_have_count(0)
    await no_overflow(page, "music")
    print(f"PASS Chromium {width}px · corrupted read, retry, WAV upload, decoded duration, cancel and confirm deletion", flush=True)


async def home_and_projects(page, width, evidence, image, video, submits):
    other = await create(page, "/projects", f"验收项目 B {width}")
    library_name = f"library-{width}.png"
    library = await page.request.post("/api/assets", multipart={"file": {
        "name": library_name, "mimeType": "image/png", "buffer": image.read_bytes()}})
    assert library.ok and (await library.json())[0]["ok"], await library.text()

    # A pending IME candidate in the home box must not open a work.
    await goto_hash(page, "/")
    box = page.get_by_label("想做的视频")
    owners = []
    page.on("request", lambda r: owners.append(r.url) if r.method == "POST" and r.url.endswith("/api/trial/owners/projects") else None)
    idea = f"用这两份素材做一段咖啡馆早晨的短片 {width}"
    await box.fill(idea)
    await box.dispatch_event("compositionstart", {"data": "zhong"})
    await box.dispatch_event("keydown", {"key": "Enter", "code": "Enter", "keyCode": 229, "isComposing": True})
    await box.evaluate("el => el.form.requestSubmit()")
    await box.dispatch_event("compositionend", {"data": "中"})
    await asyncio.sleep(0.1)
    assert not owners, "IME Return unexpectedly opened a work"
    await no_overflow(page, "home")

    first = await start_work(page, idea, [image, video])
    path = "/projects/" + first
    # Her words are sent at once: shown as her message, answered with a proposal that names its cost.
    await expect(page.locator(".trial-talk")).to_have_text(idea)
    await expect(page.locator(".trial-proposal").get_by_role("button", name=re.compile(r"^确认参考图并开拍 · \d+ 积分$"))).to_be_visible()
    await expect(page.get_by_text("实际扣费可能超过预计积分上限", exact=False)).to_be_visible()
    limits = page.locator("summary").filter(has_text="明细与预计积分上限")
    await limits.click()
    cap = page.get_by_role("spinbutton", name="预计积分上限", exact=True)
    estimate = await cap.input_value()
    assert int(estimate) > 0
    await cap.fill("0")
    submit = page.locator(".trial-proposal").get_by_role("button", name=re.compile(r"^确认参考图并开拍 ·"))
    await expect(submit).to_be_disabled()
    await cap.fill(estimate)
    await expect(submit).to_be_enabled()
    await limits.click()
    assert await page.get_by_label("制作需求").input_value() == ""
    uploaded = await until_state(page, path, lambda s: len(s["assets"]) == 2)
    assert {a["name"] for a in uploaded["assets"]} == {image.name, video.name}
    await expect(page.locator(".trial-write .trial-drawer-trigger").first).to_contain_text("2 份")
    await no_overflow(page, "studio with home files")
    await shot(page, evidence, f"{width}-studio")

    # A creation reply that arrives after she went elsewhere must not pull her back.
    gate = ResponseGate(before=False)
    pattern = "**/api/trial/owners/projects"
    await page.route(pattern, gate.route)
    await goto_hash(page, "/")
    await page.get_by_label("想做的视频").fill("迟到的新作品")
    await page.get_by_role("button", name="开始创作", exact=True).click()
    await asyncio.wait_for(gate.entered.wait(), 8)
    await goto_hash(page, "/assets")
    gate.release.set()
    await asyncio.wait_for(gate.finished.wait(), 8)
    await page.unroute(pattern)
    await asyncio.sleep(0.2)
    assert page.url.endswith("#/assets"), page.url

    # Delay a real multipart request before delivery and open another work meanwhile.
    await goto_hash(page, "/trial/projects/" + first)
    upload_gate = ResponseGate(before=True)
    pattern = "**" + WF + path + "/assets"
    await page.route(pattern, upload_gate.route)
    await page.get_by_label("上传本次素材").set_input_files(video)
    await asyncio.wait_for(upload_gate.entered.wait(), 8)
    second = await start_work(page, "第二个作品", previous=first)
    upload_gate.release.set()
    await asyncio.wait_for(upload_gate.finished.wait(), 12)
    await page.unroute(pattern)
    assert len((await until_state(page, path, lambda s: len(s["assets"]) == 3))["assets"]) == 3
    assert (await state(page, "/projects/" + second))["assets"] == []
    await expect(page.locator(".trial-studio").get_by_text(video.name)).to_have_count(0)

    # The projects page starts a named work the same way, and the studio returns to it.
    await goto_hash(page, "/projects")
    await page.get_by_role("button", name="新建作品").click()
    await page.get_by_label("作品名称（选填）").fill(f"验收作品 {width}")
    await page.get_by_role("button", name="开始创作").click()
    await page.wait_for_url("**#/trial/projects/*")
    await expect(page.locator(".trial-top h1")).to_have_text(f"验收作品 {width}")
    await page.get_by_role("button", name="返回").click()
    await page.wait_for_url("**#/projects")
    await shot(page, evidence, f"{width}-projects")

    # The project page manages files and drafts; making the film happens in the studio.
    response = await page.request.post(WF + path + "/drafts", data={"title": "脚本草稿", "text": "早晨开门，咖啡特写", "requestId": f"draft-{width}"})
    assert response.ok, await response.text()
    row = page.locator(".trial-project-row").filter(has_text=idea)
    await row.get_by_role("link", name="项目资料").click()
    await page.wait_for_url("**#/p/" + first)
    await expect(page.get_by_role("link", name="继续创作")).to_have_attribute("href", "#/trial/projects/" + first)
    assert await page.locator("#project-prompt").count() == 0
    assert await page.get_by_role("button", name=re.compile("发送项目消息|核对制作清单|用作制作提示词")).count() == 0
    await page.locator("summary").filter(has_text="脚本草稿").click()
    edited = "项目内修改的脚本：" + str(width)
    await page.get_by_label("草稿正文").fill(edited)
    await page.get_by_role("button", name="保存修改").click()
    await until_state(page, path, lambda s: s["drafts"][0]["text"] == edited)
    await page.get_by_role("button", name="从素材库选择").click()
    await page.get_by_role("checkbox", name="从素材库选择 " + library_name).check()
    assert len((await state(page, path))["assets"]) == 3
    await page.get_by_role("button", name="确认加入此项目").click()
    await until_state(page, path, lambda s: len(s["assets"]) == 4)
    await page.get_by_label("上传项目图片或视频").set_input_files(image)
    await until_state(page, path, lambda s: len(s["assets"]) == 5)
    await expect(page.locator(".project-files li")).to_have_count(5)
    await no_overflow(page, "project page")
    await shot(page, evidence, f"{width}-project")
    assert not submits, submits
    untouched = await state(page, "/projects/" + other)
    assert untouched["assets"] == untouched["runs"] == untouched["messages"] == []


async def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--dom", action="store_true", help="Run the offline React DOM workflow without Chromium")
    mode.add_argument("--unconfigured-ui", action="store_true",
                      help="Verify React DOM upload and draft behavior with no language service key")
    parser.add_argument("--evidence", type=Path, help="Write screenshots of synthetic data to this directory")
    parser.add_argument("--width", type=int, action="append", choices=[320, 390, 1280])
    args = parser.parse_args()
    if args.evidence:
        args.evidence.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="studio-mobile-qa-") as temp:
        root = Path(temp)
        image, video = make_media(root)
        if args.dom or args.unconfigured_ui:
            async with local_server(root, offline=not args.unconfigured_ui) as (base, _):
                env = {"HOME": str(root), "TMPDIR": str(root), "PATH": os.environ["PATH"]}
                if os.getenv("QA_JSDOM"):
                    env["QA_JSDOM"] = os.environ["QA_JSDOM"]
                for width in args.width or [320, 390]:
                    child = await asyncio.create_subprocess_exec(shutil.which("node"), "test/workflow-dom.cjs",
                        base, str(image), str(video), str(width), "unconfigured" if args.unconfigured_ui else "offline",
                        cwd=APP, env=env)
                    if await child.wait():
                        raise RuntimeError(f"DOM acceptance failed at {width}px")
            return
        if not async_playwright:
            raise RuntimeError("The Chromium test requires Python playwright")
        async with local_server(root) as (base, data), async_playwright() as playwright:
            chromium = shutil.which("chromium") or shutil.which("google-chrome")
            browser = await playwright.chromium.launch(executable_path=chromium, headless=True,
                args=["--disable-background-networking", "--no-default-browser-check", "--disable-gpu",
                      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1"])
            try:
                for width in args.width or [320, 390]:
                    await browser_case(browser, base, data, width, args.evidence, image, video)
            finally:
                await browser.close()


if __name__ == "__main__":
    asyncio.run(main())

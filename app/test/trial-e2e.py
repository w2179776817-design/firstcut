"""Offline A/B acceptance with a real Fastify loopback server.
Run npm run build first. --browser captures real pixels when the OS permits Chromium.
"""
import argparse
import asyncio
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

spec = importlib.util.spec_from_file_location("workflow_browser", Path(__file__).with_name("workflow-browser.py"))
common = importlib.util.module_from_spec(spec)
spec.loader.exec_module(common)


async def capture(base, dest):
    if common.async_playwright is None:
        raise RuntimeError("Chromium evidence requires Python Playwright in this interpreter")
    async with common.async_playwright() as pw:
        browser = await pw.chromium.launch(
            executable_path=shutil.which("chromium") or shutil.which("google-chrome"),
            args=["--disable-background-networking", "--disable-gpu",
                  "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1"])
        try:
            for width in (320, 390):
                ctx = await browser.new_context(base_url=base, viewport={"width":width, "height":780},
                    is_mobile=True, has_touch=True, device_scale_factor=1, locale="zh-CN", reduced_motion="reduce",
                    service_workers="block")
                await ctx.route("http**://**/*", lambda route: route.continue_() if
                    route.request.url.startswith(base + "/") else route.abort())
                try:
                    result = await ctx.request.post("/api/login",data={"password":"test-only-studio-password"})
                    assert result.ok
                    page = await ctx.new_page()
                    await page.goto("/#/")
                    await page.get_by_role("heading",name="What’s next?").wait_for()
                    await common.no_overflow(page,"home")
                    await common.shot(page,dest,str(width)+"-home")
                    for scope in ("projects", "work"):
                        res = await ctx.request.get("/api/trial/index/" + scope)
                        assert res.ok, await res.text()
                        index = (await res.json())["items"]
                        owner = next((v for v in index if v.get("currentVersionId")), None)
                        assert owner, "run DOM acceptance to create the completed, synthetic test cuts"
                        await common.goto_hash(page,"/trial/"+scope+"/"+owner["id"])
                        await page.locator("video, [aria-label^='预览镜头']").first.wait_for()
                        await common.no_overflow(page,scope + " studio")
                        await common.shot(page,dest,str(width)+"-"+scope+"-ready")
                finally:
                    await ctx.close()
        finally:
            await browser.close()


async def main(args):
    with tempfile.TemporaryDirectory(prefix="video-studio-ab-test-") as scratch:
        root = Path(scratch)
        image, video = common.make_media(root)
        run_env = {"HOME":str(root), "TMPDIR":str(root),"PATH":os.environ["PATH"]}
        if os.getenv("QA_JSDOM"):
            run_env["QA_JSDOM"] = os.environ["QA_JSDOM"]
        if args.provider_only:
            return await provider_outcomes(root, image, run_env)
        async with common.local_server(root) as (base, data):
            for width in args.width or (320,390):
                child = await asyncio.create_subprocess_exec(
                    shutil.which("node"), "test/trial-e2e-dom.mjs", base, str(image), str(video),
                    str(width), cwd=common.APP, env=run_env)
                if await child.wait():
                    raise RuntimeError("React / loopback trial failed at "+str(width)+"px")
            calls = (root/"cli-calls").read_text().splitlines() if (root/"cli-calls").exists() else []
            assert not calls, "Offline study called the CLI: " + repr(calls)
            print("PASS no provider CLI invocations",flush=True)
            if args.browser:
                dest = Path(args.browser).resolve()
                dest.mkdir(parents=True,exist_ok=True)
                await capture(base,dest)
        await provider_outcomes(root, image, run_env)


def model_fixture(folder, image):
    # No network delegate. Unknown SDK requests must fail this fixture rather than reach a provider.
    config = folder / "models.json"
    service = {"apiKey": "fixture-key", "baseUrl": "https://models.invalid/v1"}
    config.write_text(json.dumps({"language": service}))
    preload = folder / "local-models.mjs"
    preload.write_text("import {readFileSync} from 'node:fs'\n"
                       + "process.env.STUDIO_OPERATOR_CONFIG=" + json.dumps(str(config)) + "\n"
                       + "const picture=readFileSync(" + json.dumps(str(image)) + ").toString('base64')\n"
                       + """
globalThis.fetch = async (input, options = {}) => {
  const url = new URL(input.url ?? input)
  if (url.origin !== 'https://models.invalid') throw Error('Blocked model request')
  if (url.pathname !== '/v1/responses') throw Error('Unknown fixture model request')
  const request = JSON.parse(options.body)
  if (request.model !== 'gpt-6.2-sol' || request.store !== false) throw Error('Wrong director configuration')
  if (request.tool_choice?.type === 'image_generation' && request.tools[0].type === 'image_generation')
    return Response.json({status:'completed',output:[{type:'image_generation_call',status:'completed',result:picture}]})
  const answer = value => Response.json({status:'completed', output:[{type:'message',role:'assistant',
    content:[{type:'output_text',text:JSON.stringify(value)}]}]})
  const content = request.input.at(-1).content
  if (request.text.format.name === 'trial_cut_review') {
    const joins = content.filter(p => p.type === 'input_text').map(p => {
      const {from,to} = JSON.parse(p.text)
      return {from,to,verdict:'pass',note:'本地样图中的动作方向相同。'}
    })
    if (!joins.length || content.filter(p => p.type === 'input_image').length !== joins.length)
      throw Error('Missing test pixels for cut review')
    return answer({joins})
  }
  if (request.text.format.name === 'trial_frame_review') {
    if (!Array.isArray(content) || !content.some(p => p.type === 'input_image' && p.image_url.startsWith('data:image/jpeg;base64,')))
      throw Error('Missing test pixels for visual review')
    const checks = Object.fromEntries(['subject','faceAndClothing','props','gaze','screenDirection','light','actionMatch']
      .map(key => [key,{result:key==='subject'?'consistent':'not_applicable',evidence:'本地夹具样图。'}]))
    return answer({checks,summary:'本地夹具的画面检查通过。',correction:'',
      shootingNote:'杯口留在左侧，保持原来的持杯手，停在杯沿的反光上切出。'})
  }
  if (request.text.format.name !== 'trial_shot_plan') throw Error('Unknown fixture schema')
  const brief = JSON.parse(typeof content === 'string' ? content : content.find(p => p.type === 'input_text').text)
  const plan = {directorMessage:'先核对固定机位的参考画面。', shots:brief.suggestedShotAssets.map(assetIds =>
    ({prompt:brief.prompt, assetIds, cutIn:'从杯沿左侧开始。',cutOut:'杯沿保持在画面左侧。'}))}
  return answer(plan)
}
""")
    return preload


async def provider_outcomes(root, image, run_env):
    # The only video transport is this disposable Node recorder. No external keys are loaded.
    fixture = root / "provider-outcomes"
    fixture.mkdir()
    video = fixture / "本地红色原片.mp4"
    subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=red:s=96x64:r=24",
                    "-f", "lavfi", "-i", "sine=frequency=660:sample_rate=48000", "-t", "1.5",
                    "-threads", "1", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
                    str(video)], check=True, env=run_env)
    async with common.local_server(fixture, offline=False, fixture_preload=model_fixture(fixture, image)) as (base, _):
        executable = fixture / "provider-stub"
        executable.write_text("#!/usr/bin/env node\n" + (common.APP / "test/trial-e2e-provider.cjs").read_text())
        executable.chmod(0o700)
        child = await asyncio.create_subprocess_exec(shutil.which("node"), "test/trial-e2e-dom.mjs", base,
            str(image), str(video), "390", str(fixture / "outcomes.jsonl"),cwd=common.APP,env=run_env)
        if await child.wait():
            raise RuntimeError("Provider result cards failed on the local recorder")

if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--provider-only",action="store_true",help="run the explicit decline / uncertain-receipt UI fixtures")
    parser.add_argument("--width",type=int,choices=(320,390),action="append")
    parser.add_argument("--browser",metavar="EVIDENCE_DIR",help="capture Chromium screenshots after the DOM workflows")
    asyncio.run(main(parser.parse_args()))

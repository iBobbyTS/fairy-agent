// Run against the disposable local profile only.
import assert from "node:assert/strict";
import { chromium, webkit } from "playwright";

const origin = process.env.CHAT_EXEC_SMOKE_ORIGIN;
assert(["http://127.0.0.1:18781", "http://127.0.0.1:18783"].includes(origin));
for (const engine of [chromium, webkit]) {
  const mobile = engine === webkit;
  const browser = await engine.launch();
  try {
    const page = await browser.newPage(mobile
      ? { viewport: { width: 393, height: 852 }, locale: "zh-CN", isMobile: true, hasTouch: true, deviceScaleFactor: 3 }
      : { viewport: { width: 1440, height: 900 }, locale: "en-US" });
    const failures = [];
    page.on("pageerror", error => failures.push(error.message));
    await page.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await page.goto(origin);
    const box = page.getByRole("textbox", { name: mobile ? "消息" : "Message", exact: true });
    await box.fill("/demo");
    await box.press("Enter");
    const widget = page.locator(".ac-openui").last();
    await widget.waitFor({ timeout: 15000 });
    const slider = widget.locator('input[type="range"]');
    await slider.waitFor({ timeout: 5000 });
    assert.equal(await slider.inputValue(), "2");
    await widget.getByText(/总价.*24/).first().waitFor({ timeout: 5000 });
    if (mobile) {
      const rect = await slider.boundingBox();
      await page.touchscreen.tap(rect.x + rect.width - 3, rect.y + rect.height / 2);
    } else await slider.press("End");
    await widget.getByText(/总价.*120/).first().waitFor({ timeout: 5000 });
    assert.equal(await slider.inputValue(), "10");
    assert.deepEqual(failures, []);
    console.log(engine.name(), browser.version(), "local /demo: 24 -> 120");
  } finally {
    await browser.close();
  }
}

import { chromium } from "playwright-core";
import { mkdirSync, writeFileSync } from "node:fs";

const profile = new URL("../.testnet/browser-profile/", import.meta.url).pathname;
mkdirSync(profile, { recursive: true });
const proxyUrl = new URL(process.env.https_proxy ?? process.env.HTTPS_PROXY);
const proxy = {
  server: `${proxyUrl.protocol}//${proxyUrl.host}`,
  username: decodeURIComponent(proxyUrl.username),
  password: decodeURIComponent(proxyUrl.password),
  bypass: "127.0.0.1,localhost",
};
const context = await chromium.launchPersistentContext(profile, {
  headless: true,
  args: ["--no-sandbox"],
});
const page = context.pages()[0] ?? (await context.newPage());
page.on("console", (msg) => console.log("[browser]", msg.text()));
page.on("pageerror", (err) => console.log("[pageerror]", err.message));
await page.goto("http://127.0.0.1:5199/", { waitUntil: "domcontentloaded" });
const deadline = Date.now() + 12 * 60_000;
let result = null;
while (Date.now() < deadline) {
  result = await page.evaluate(() => ({
    done: window.__done ?? null,
    error: window.__error ?? null,
    state: window.__state ?? null,
  }));
  if (result.done || result.error) break;
  await new Promise((r) => setTimeout(r, 5000));
}
console.log("RESULT", JSON.stringify(result, null, 2));
if (result?.state) {
  writeFileSync(
    new URL("../.testnet/state.json", import.meta.url),
    JSON.stringify(result.state, null, 2)
  );
}
await context.close();
process.exit(result?.done ? 0 : 1);

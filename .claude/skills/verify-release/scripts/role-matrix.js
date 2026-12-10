/**
 * Walks every bottom tab as each side (点菜的 / 做饭的) in WeChat Devtools, saves a screenshot per screen and
 * prints the visible copy, so the copy can be read from that person's point of view.
 *
 * Usage: node .claude/skills/verify-release/scripts/role-matrix.js <testHouseholdId> <outputDir>
 *
 * Fails when the orderer sees cook-only wording (帮她点, 她下单…) or the cook sees orderer-only wording (你许愿…).
 * Restores the side the test household had before. Devtools must run `cli auto ... --auto-port 9420`.
 */
const fs = require("fs");
const path = require("path");
const automator = require("miniprogram-automator");

const SIDES = { wife: "点菜的", husband: "做饭的" };
const TABS = { wife: "点菜", husband: "厨房", menu: "菜单" };
/** Words only the other side may read. Extend this when a new side-specific string is added. */
const FORBIDDEN = {
  wife: [/帮她点/, /她下单/, /她说不吃/, /她许愿/, /她定好/, /她还在挑/, /你在帮她点/, /接了，加进菜单/, /收到，开始准备/, /告诉她你收到了/],
  husband: [/你许愿/, /他要做的/, /他要买的/, /去点菜/, /他收到了/]
};

const [householdId, outputDir] = process.argv.slice(2);
if (!householdId || !outputDir) {
  console.error("usage: node role-matrix.js <testHouseholdId> <outputDir>");
  process.exit(2);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  fs.mkdirSync(outputDir, { recursive: true });
  const miniProgram = await automator.connect({ wsEndpoint: "ws://localhost:9420" });
  const page = await miniProgram.currentPage();
  const start = await page.data();
  if (start.householdId !== householdId) {
    throw new Error(`devtools is in "${start.householdName}" (${start.householdId}), not the test household ${householdId}`);
  }
  const problems = [];
  try {
    for (const side of Object.keys(SIDES)) {
      await page.callMethod("chooseRole", { currentTarget: { dataset: { role: side } } });
      for (const tab of Object.keys(TABS)) {
        await page.callMethod("switchTab", { currentTarget: { dataset: { tab } } });
        await sleep(900);
        const root = await page.$(".page");
        const text = (await root.text()).replace(/\s+/g, " ").trim();
        const shot = path.join(outputDir, `${side}-${tab}.png`);
        await miniProgram.screenshot({ path: shot });
        const hits = FORBIDDEN[side].filter((pattern) => pattern.test(text)).map(String);
        if (hits.length) problems.push({ side: SIDES[side], tab: TABS[tab], hits });
        console.log(JSON.stringify({ side: SIDES[side], tab: TABS[tab], screenshot: shot, hits, text: text.slice(0, 600) }));
      }
    }
  } finally {
    if (start.role) await page.callMethod("chooseRole", { currentTarget: { dataset: { role: start.role } } });
    await page.callMethod("switchTab", { currentTarget: { dataset: { tab: start.activeTab || "wife" } } });
    miniProgram.disconnect();
  }
  if (problems.length) {
    console.error(JSON.stringify({ result: "FAIL", problems }));
    process.exit(1);
  }
  console.log(JSON.stringify({ result: "PASS", screens: Object.keys(SIDES).length * Object.keys(TABS).length }));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

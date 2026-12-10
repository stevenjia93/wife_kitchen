/**
 * Drives the meal-photo flow in WeChat Devtools the way a phone runs it, against the production API.
 *
 * Usage: node .claude/skills/verify-release/scripts/photo-flow.js <testHouseholdId> <imagePath>
 *
 * A phone's system picker hides the page, so onHide/onShow run before wx.chooseMedia succeeds. The simulator's
 * own picker does not do that, which is how 1.3.2 shipped a photo flow that never sent its upload on a phone.
 * This driver replays that lifecycle, then waits for calories and the share image. Exits 1 on any failure.
 * Devtools must already run `cli auto --project miniprogram --auto-port 9420` and be inside the test household.
 */
const fs = require("fs");
const path = require("path");
const automator = require("miniprogram-automator");

const WS_ENDPOINT = "ws://localhost:9420";
const ANALYSIS_TIMEOUT_MS = 150_000;
const SHARE_TIMEOUT_MS = 300_000;
const POLL_MS = 3000;

const [householdId, imagePath] = process.argv.slice(2);
if (!householdId || !imagePath) {
  console.error("usage: node photo-flow.js <testHouseholdId> <imagePath>");
  process.exit(2);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const miniProgram = await automator.connect({ wsEndpoint: WS_ENDPOINT });
  const page = await miniProgram.currentPage();
  const evidence = { image: path.basename(imagePath), bytes: fs.statSync(imagePath).size, steps: [] };
  try {
    const startData = await page.data();
    if (startData.householdId !== householdId) {
      throw new Error(`devtools is in "${startData.householdName}" (${startData.householdId}), not the test household ${householdId}`);
    }
    if (startData.activeTab !== "wife") {
      await page.callMethod("switchTab", { currentTarget: { dataset: { tab: "wife" } } });
      await sleep(800);
    }
    const previousIds = ((await page.data()).photos || []).map((photo) => photo.id);
    evidence.replacing = previousIds.length > 0;

    const tempFilePath = await miniProgram.evaluate(
      (base64, name) => {
        const filePath = `${wx.env.USER_DATA_PATH}/${name}`;
        wx.getFileSystemManager().writeFileSync(filePath, base64, "base64");
        return filePath;
      },
      fs.readFileSync(imagePath).toString("base64"),
      `verify-${Date.now()}${path.extname(imagePath) || ".jpg"}`
    );
    await miniProgram.mockWxMethod("showModal", { confirm: true, cancel: false });
    await miniProgram.mockWxMethod("requirePrivacyAuthorize", {});
    await miniProgram.evaluate((filePath) => {
      const uploads = (globalThis.__verifyUploads = []);
      globalThis.__verifyRequest = wx.request;
      globalThis.__verifyChooseMedia = wx.chooseMedia;
      Object.defineProperty(wx, "request", {
        configurable: true,
        writable: true,
        value: (options) => {
          // The ArrayBuffer comes from another devtools realm, so instanceof is false; check its shape.
          if (/analyze-meal-photo/.test(options.url) && options.data && typeof options.data.byteLength === "number") {
            uploads.push(options.data.byteLength);
          }
          return globalThis.__verifyRequest.call(wx, options);
        }
      });
      Object.defineProperty(wx, "chooseMedia", {
        configurable: true,
        writable: true,
        value: (options) => {
          const current = getCurrentPages()[getCurrentPages().length - 1];
          current.onHide && current.onHide();
          setTimeout(() => {
            current.onShow();
            setTimeout(() => options.success({ type: "image", tempFiles: [{ tempFilePath: filePath, size: 1 }] }), 400);
          }, 300);
        }
      });
    }, tempFilePath);

    const startedAt = Date.now();
    page.callMethod("uploadMealPhoto");
    let photo = null;
    while (Date.now() - startedAt < SHARE_TIMEOUT_MS) {
      await sleep(POLL_MS);
      const data = await page.data();
      const uploads = await miniProgram.evaluate(() => globalThis.__verifyUploads.slice());
      photo = (data.photos || []).find((item) => !previousIds.includes(item.id)) || null;
      const step = {
        seconds: Math.round((Date.now() - startedAt) / 1000),
        newPhoto: Boolean(photo),
        uploads,
        analysis: photo && photo.analysisStatus,
        share: photo && photo.shareStatus,
        kcal: photo && photo.totalCalories,
        error: photo && (photo.analysisError || photo.shareError)
      };
      evidence.steps.push(step);
      console.log(JSON.stringify(step));
      if (!photo && step.seconds >= 10) throw new Error("the chosen photo never entered page state");
      if (photo && !uploads.length && step.seconds >= 15) throw new Error("the photo is on screen but no upload request was sent");
      if (photo && photo.analysisStatus === "failed") throw new Error(`recognition failed: ${photo.analysisError}`);
      if (photo && photo.analysisStatus !== "done" && Date.now() - startedAt > ANALYSIS_TIMEOUT_MS) {
        throw new Error("recognition did not finish in time");
      }
      if (photo && photo.shareStatus === "failed") throw new Error(`share image failed: ${photo.shareError}`);
      if (photo && photo.shareStatus === "done" && photo.analysisStatus === "done") break;
    }
    if (!photo || photo.shareStatus !== "done") throw new Error("share image did not finish in time");
    evidence.result = "PASS";
  } catch (error) {
    evidence.result = "FAIL";
    evidence.error = error.message;
  } finally {
    await miniProgram.evaluate(() => {
      Object.defineProperty(wx, "request", { configurable: true, writable: true, value: globalThis.__verifyRequest });
      Object.defineProperty(wx, "chooseMedia", { configurable: true, writable: true, value: globalThis.__verifyChooseMedia });
    });
    await miniProgram.restoreWxMethod("showModal");
    await miniProgram.restoreWxMethod("requirePrivacyAuthorize");
    miniProgram.disconnect();
  }
  console.log(JSON.stringify({ evidence: { ...evidence, steps: evidence.steps.length } }));
  if (evidence.result !== "PASS") {
    console.error(evidence.error);
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

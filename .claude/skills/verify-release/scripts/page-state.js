/**
 * Prints what the home page shows right now in WeChat Devtools: household, side, tab and photo cards.
 *
 * Usage: node .claude/skills/verify-release/scripts/page-state.js
 * Read-only. Devtools must already run `cli auto --project miniprogram --auto-port 9420`.
 */
const automator = require("miniprogram-automator");

async function main() {
  const miniProgram = await automator.connect({ wsEndpoint: "ws://localhost:9420" });
  const page = await miniProgram.currentPage();
  const data = await page.data();
  console.log(
    JSON.stringify(
      {
        route: page.path,
        household: { id: data.householdId, name: data.householdName },
        role: data.role,
        accent: data.accent,
        tab: data.activeTab,
        identityPickerOpen: data.identityPickerOpen,
        dateKey: data.dateKey,
        status: data.status,
        photos: (data.photos || []).map((photo) => ({
          id: photo.id,
          analysis: photo.analysisStatus,
          share: photo.shareStatus,
          kcal: photo.totalCalories,
          error: photo.analysisError || photo.shareError || ""
        }))
      },
      null,
      2
    )
  );
  miniProgram.disconnect();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

---
name: verify-release
description: Prove every user-facing feature of the 老婆点菜老公做 mini-program works on the real app and the production API before a release. Use before any PR, upload or 提交审核 that bumps CLIENT_BUILD in miniprogram/utils/api.js, after a user reports a feature not working on their phone, or when asked to verify, QA or "check before release". Drives WeChat Devtools with miniprogram-automator, replays phone-only lifecycles, reads production nginx logs, challenges design gaps, and fixes failures before release.
---

# Verify a mini-program release

Modelled on pstack's `/create-verification-skill` (Lauren Tan, @poteto): launch the real app, check health, drive each user-facing feature, capture evidence, clean up, keep a feature map. Its principle applies here word for word in spirit: a green `npm test` is not evidence that a feature works. Only the running app and the server's own logs are.

Why this skill exists: 1.3.2 passed every unit test and a devtools walk-through, then on the user's iPhone the meal photo showed 照片已选择，正在识别 and nothing else, ever. The simulator's photo picker does not hide the page; a phone's does. See "Case log".

## Ground rules

- Test household only: `我的家庭test12` (`9a2c6d54-853f-41c8-b341-565bd6ce2e85`). Never submit orders, add dishes or upload photos in a real household (`我的家庭kk`, `bmhome`); reading their state is fine.
- Production server is reached only through the Aliyun console 命令助手 in the browser pane (no SSH). Diagnostics there are read-only unless a fix is being deployed.
- A feature is PASS only with evidence: driver output, page data, a screenshot, or an nginx log line. "Should work" and "tests pass" are not verdicts.
- Find a failure, fix the root cause, add a test that fails on the old code, re-run the driver. Never edit the skill or a test to make a real bug disappear.

## 1. Scope from the diff

```bash
git --no-pager diff --stat main...HEAD
git --no-pager log --oneline main..HEAD
```

Map changed files to rows of the feature map below. Changed rows get the full adversarial pass; every release also runs the smoke set (enter household, order and submit, photo flow), because 1.3.2 broke a feature its diff only brushed.

## 2. Launch and health

```bash
CLI=/Applications/wechatwebdevtools.app/Contents/MacOS/cli
$CLI islogin
$CLI auto --project "$PWD/miniprogram" --auto-port 9420   # run in background; prints "✔ auto" when ready
curl -s https://api.wife-kitchen.com/healthz                # must be {"ok":true}
node .claude/skills/verify-release/scripts/page-state.js     # must show test12
```

Devtools does not hot-reload code into an automation session. After editing mini-program files run `$CLI quit`, then `auto` again. Page methods print as `[native code]`, so test behaviour, not source. If the household is not test12, select it with `page.callMethod("selectHousehold", { currentTarget: { dataset: { id } } })`.

## 3. Drive each feature

Static guard first:

```bash
.claude/skills/verify-release/scripts/stale-plan-scan.sh miniprogram/pages/home/index.js
```

Photo flow, first upload and replacement (run twice). Use a real phone-sized JPEG (3–4 MB, 3024×4032) plus a small one:

```bash
node .claude/skills/verify-release/scripts/photo-flow.js 9a2c6d54-853f-41c8-b341-565bd6ce2e85 <meal.jpg>
```

Both sides, every tab. Each phone picks 点菜的 or 做饭的 when it enters a household, and every screen must read from that person's point of view. Open the six screenshots and read them as that person:

```bash
node .claude/skills/verify-release/scripts/role-matrix.js 9a2c6d54-853f-41c8-b341-565bd6ce2e85 /tmp/verify-roles
```

For other rows, write a short driver next to these scripts on the same pattern: connect to `ws://localhost:9420`, mock only system UI with `mockWxMethod` (object form; function-form mocks with callbacks hang), call the page handler, poll `page.data()`, exit 1 on failure. Restore every mock in `finally`.

### Feature map

| Feature | Entry (handler) | Phone-only hazard to replay | PASS evidence |
| --- | --- | --- | --- |
| Login and household list | `onLoad` → `initializeAccount` | cold start with stale storage from an older build | `page-state.js` shows household, status 已同步 |
| Create, join, leave household; invite share | `createHousehold`, `selectHousehold`, `leaveHousehold`, `onShareAppMessage` | invite opened by the other person on another phone | share path is `/pages/home/index?invite=…`, joining shows the identity picker |
| Identity and accent | `chooseRole`, `openIdentityPicker` | per-household memory after switching households | role persists per household, rose for 点菜的, cobalt for 做饭的 |
| Side-aware copy on every tab | `refreshView` → `sideCopy`, `notifyKitchen` | the orderer opens 厨房, the cook opens 点菜 and submits for her | `role-matrix.js` PASS and the six screenshots read right to each person |
| Order dishes and wishes | `selectMeal`, `addWish`, `toggleSkip`, `submitOrder`, `editSubmittedOrder` | second phone saving the same household (last write wins) | order visible on the kitchen tab after re-entering |
| Order notification | `subscribeOrderNotify`, `submitOrder` → `/api/order-notify` | `requestSubscribeMessage` dialog hides the page | nginx `order-notify` 200, credits count changes |
| Kitchen and shopping list | `switchTab`, `toggleShoppingItem`, `copyShoppingList` | clipboard permission | checked items survive refresh |
| Menu management and recipe import | `openMenuSheet`, `importRecipe`, `refreshDishRecipeByTap`, `addDishFromMenu` | slow `search-recipe` on mobile data | dish appears with steps; failure shows a reason |
| Meal photo: calories and share image | `uploadMealPhoto`, `retryPhoto`, `generateSharePhoto`, `removePhoto` | system picker runs onHide/onShow before success; 3–4 MB images; app backgrounded mid-upload | `photo-flow.js` PASS; nginx shows `POST /api/analyze-meal-photo` with the new `clientBuild` |
| Save share image | `saveSharePhoto` | album permission denied | denied path explains how to allow |
| Household cover | `changeHouseholdCover` | second `chooseMedia` site, same lifecycle | cover shows after picking |
| Calendar and dates | `openCalendar`, `selectCalendarDate`, `shiftDate`, `goToday` | date rolls over while the app is open | past dates are read-only |

Keep this table current: a new handler in `index.wxml` gets a row in the same PR.

## 4. Adversarial pass

For each changed row, try to break it, and write down what was tried:

- **Lifecycle**: every `wx.choose*`, `showModal`, `requestSubscribeMessage`, `saveImageToPhotosAlbum` and share sheet can fire `onHide`/`onShow` on a phone. Replay it as `photo-flow.js` does. Any object captured before an `await` or callback and written after it is suspect; `ensurePlan` replaces `state.plans[dateKey]` on every call.
- **Silent exits**: grep the changed handlers for `return;` with no toast or log. A user-visible flow must end in a result or a message.
- **iOS dialogs**: a second `wx.showModal` opened while the first is closing is dropped on iOS. One dialog per action.
- **Network**: offline, slow (2 min `timeout`), 413/429/5xx. The UI must leave its loading state with a reason.
- **Data**: largest realistic photo, empty household, two members editing at once, old client build against the new server.
- **Perspective**: walk each changed screen as 点菜的 and as 做饭的. Every 她/他/你 must point at the right person, every button must be something this person would do (the orderer is never asked to 帮她点), and controls that only make sense for the other side are hidden, not just relabelled. New side-specific wording goes into `sideCopy` in `index.js`, never inline in the template.

## 5. Design and copy review

Run on every screen the diff touches, from the role-matrix screenshots, before any release. Each item is a finding when it fails, even if every feature works. Use the impeccable `critique` command for a second opinion when it is installed.

- **Logic of the screen**: does it match who is looking and what they can do next? One primary action per screen, and it is the one this person wants.
- **Fluency**: read every string aloud in Chinese. It must sound like a person talking at home, not a translation (这天的单 was rejected for exactly this). No stiff 您, no 请您, no 进行.
- **Brevity**: cut words that repeat the title or explain the obvious. A hint is one line.
- **Restraint and finish** (Claude Design): one accent per side (rose for 点菜的, cobalt for 做饭的), tinted neutrals, no gradient text, no colored side stripes, no decorative glass, no card inside a card, generous spacing, type hierarchy by size and weight.
- **No AI tells**: no em dashes, no "不是…而是…" punchlines, no emoji as icons, no stacked adjectives, no exclamation marks in system copy.
- **Readability**: body text contrast at least 4.5:1 on its background, nothing below 24rpx, numbers and units together (`320 kcal`).
- **User habits**: WeChat conventions win. Back closes sheets, destructive actions ask once, toasts are under seven characters where possible, buttons say verb plus object (`换一张`, `去点菜`).

## 6. Confirm on the server

The phone is the only place some hazards show, so after the user (or 真机调试) tries the flow, read what reached production. In 命令助手 → 执行命令, type `echo <base64> | base64 -d | bash`; the console editor auto-closes quotes, and base64 avoids that. Read the result by hooking XHR in the console page and decoding `Output` (it is base64). The script to encode:

```bash
cd /var/log/nginx
grep -v devtools access.log | grep 'api/' | grep -v proxy-image \
  | awk '{print $1,$4,$7,$9,$10}' | sed -E 's/(householdId|photoId)=[^& ]*/\1=x/g' | tail -60
```

Phone requests carry an iPhone or Android user agent; devtools requests carry `devtools` in the referer. A flow whose request never appears never left the phone: look for a client-side early return, not a server fault.

## 7. Real-device gate

Devtools cannot prove camera, album, permissions, real network or memory pressure. Before 提交审核, ask the user for one minute on the 体验版 (upload the photo, submit an order), then do step 6. Say plainly in the report which rows were proven only in devtools.

## 8. Report

Put this in the PR body, one line per row touched plus the smoke set:

```
verify-release <CLIENT_BUILD> on <commit>
PASS  Both sides × 3 tabs — role-matrix PASS, screenshots read as 点菜的 and 做饭的
DESIGN <screen> — <dimension>: <finding> → fixed in <file> / left for the user because <reason>
PASS  Meal photo (first + replace, 3.4 MB) — calories 11s, share 41s; nginx POST analyze-meal-photo clientBuild=1.3.3
ISSUES ...  — what broke, root cause, fix commit, regression test
BLOCKED ... — what could not be run and why
Devtools-only: <rows>   Real device: <rows, who, when>
```

Clean up: restore mocks, delete the `verify-*` files under `USER_DATA_PATH` if many accumulated, leave test12 with at most today's test photo.

## Case log

- **1.3.2 photo stall (2026-12-08)**. Symptom: on iPhone, 照片已选择，正在识别 and then nothing; nginx had state saves at 11:09 but no `analyze-meal-photo`. Cause: `uploadMealPhoto` captured `plan` before the picker; the picker fired `onShow` → `hydrateMealPhotosForDate` → `ensurePlan`, which replaced the plan object; the photo went into the detached copy and `analyzeMealPhoto` returned at `if (!photo) return;` with no request and no message. Devtools never fired `onShow` around its picker, so every check passed. Fixed in 1.3.3 by re-reading the plan inside the picker callback and making the missing-photo path visible. Guards: `photo-flow.js`, `stale-plan-scan.sh`, and the photo-flow unit test that calls `onShow` inside its `chooseMedia` mock.
- **1.3.2 kitchen spoke to the wrong person (2026-12-08)**. Symptom: on the orderer's phone the 厨房 tab offered 她下单时提醒我 and 帮她点, so she could not tell which side she was. Cause: the kitchen copy was written for the cook only; picking a side changed the accent but not the words. Fixed in 1.3.3: all side wording lives in `sideCopy`, the reminder card is cook-only, the cook's order tab says he is ordering for her, and submit results address the right person. Guards: `role-matrix.js` and the side-copy test in `test/miniprogram-identity.test.js`.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const projectRoot = path.join(__dirname, "..");

test("direct image request sends the temporary file as binary data", async () => {
  const apiPath = path.join(projectRoot, "miniprogram/utils/api.js");
  const previousGlobals = { wx: global.wx, getApp: global.getApp };
  let requestOptions;
  try {
    global.getApp = () => ({ globalData: { apiBase: "https://api.wife-kitchen.com" } });
    global.wx = {
      getStorageSync: () => ({ token: "test-token" }),
      getFileSystemManager: () => ({
        readFileSync: () => Uint8Array.from([1, 2, 3]).buffer
      }),
      request: (options) => {
        requestOptions = options;
        options.success({ statusCode: 200, data: { analysis: { totalCalories: 123 } } });
      }
    };
    delete require.cache[require.resolve(apiPath)];
    const { requestImageFile } = require(apiPath);
    const result = await requestImageFile("/api/analyze-meal-photo", "/tmp/photo.jpg", {
      householdId: "household-1",
      photoId: "photo-1"
    });

    assert.equal(requestOptions.method, "POST");
    assert.equal(requestOptions.header.authorization, "Bearer test-token");
    assert.equal(requestOptions.header["content-type"], "application/octet-stream");
    assert.equal(requestOptions.data.byteLength, 3);
    assert.match(requestOptions.url, /householdId=household-1/);
    assert.match(requestOptions.url, /clientBuild=1\.3\.3/);
    assert.equal(result.analysis.totalCalories, 123);
  } finally {
    delete require.cache[require.resolve(apiPath)];
    global.wx = previousGlobals.wx;
    global.getApp = previousGlobals.getApp;
  }
});

test("a failed photo names the real cause: the phone's network, the model being slow, or nothing technical", () => {
  const { readablePhotoError } = require(path.join(projectRoot, "miniprogram/utils/api.js"));
  assert.equal(readablePhotoError("request:fail timeout"), "网络太慢，等了很久没回音，换个网络再试");
  assert.equal(readablePhotoError("The operation was aborted due to timeout"), "识别服务这会儿太忙，稍后再试一次");
  assert.equal(readablePhotoError("千问 VL 没有返回可解析结果"), "识别服务没给出结果，稍后再试一次");
  assert.equal(readablePhotoError("图片过大，请压缩后再试"), "照片太大了，裁小一点再传");
  assert.equal(readablePhotoError("没有找到当天的照片记录"), "没有找到当天的照片记录");
});

test("development preview clears local cache once without affecting release builds", () => {
  const apiPath = path.join(projectRoot, "miniprogram/utils/api.js");
  const previousWx = global.wx;
  const storage = {};
  let clearCount = 0;
  try {
    global.wx = {
      getAccountInfoSync: () => ({ miniProgram: { envVersion: "develop" } }),
      getStorageSync: (key) => storage[key],
      setStorageSync: (key, value) => {
        storage[key] = value;
      },
      clearStorageSync: () => {
        clearCount += 1;
        Object.keys(storage).forEach((key) => delete storage[key]);
      }
    };
    delete require.cache[require.resolve(apiPath)];
    const { resetDevelopmentCacheOnce } = require(apiPath);

    assert.equal(resetDevelopmentCacheOnce(), true);
    assert.equal(resetDevelopmentCacheOnce(), false);
    assert.equal(clearCount, 1);

    global.wx.getAccountInfoSync = () => ({ miniProgram: { envVersion: "release" } });
    assert.equal(resetDevelopmentCacheOnce(), false);
    assert.equal(clearCount, 1);
  } finally {
    delete require.cache[require.resolve(apiPath)];
    global.wx = previousWx;
  }
});

test("re-upload replaces the current photo and auto-generates a share image after recognition", () => {
  const source = fs.readFileSync(path.join(projectRoot, "miniprogram/pages/home/index.js"), "utf8");
  const template = fs.readFileSync(path.join(projectRoot, "miniprogram/pages/home/index.wxml"), "utf8");
  assert.match(source, /currentPlan\.afterPhotos = \[photo\]/);
  assert.match(source, /this\.analyzeMealPhoto\(photo\.id, \{ filePath \}\)/);
  const uploadStart = source.indexOf("async uploadMealPhoto() {");
  const uploadEnd = source.indexOf("confirmPhotoReplacement() {", uploadStart);
  const uploadSource = source.slice(uploadStart, uploadEnd);
  assert.ok(uploadSource.indexOf("this.analyzeMealPhoto(photo.id, { filePath })") < uploadSource.indexOf("this.imageFileToDataUrl(filePath)"));
  assert.ok(uploadSource.indexOf("this.refreshView()") < uploadSource.indexOf("this.persistState()"));
  assert.match(uploadSource, /照片已选择，正在识别/);
  assert.match(uploadSource, /fail:\s*\(error\)\s*=>/);
  assert.match(source, /compressedWidth:\s*1600/);
  assert.match(source, /setTimeout\(\(\) => readImage\(filePath\), 12_000\)/);
  assert.match(source, /includeShareImage:\s*true/);
  assert.match(source, /shareTaskId:\s*payload\.shareTaskId/);
  assert.match(source, /await this\.generateMealSharePhoto\(photoId, \{ image, analysis: payload\.analysis, quiet: true, dateKey \}\)/);
  assert.match(source, /async generateSharePhoto\(event\) \{\s*this\.generateMealSharePhoto/);
  assert.match(template, /做好饭拍一张/);
  assert.match(template, /\{\{item\.totalCalories\}\}/);
  assert.match(template, /\{\{item\.calories\}\} kcal/);
  assert.doesNotMatch(source, /MAX_DAILY_PHOTO_ANALYSIS_ATTEMPTS|今天的 3 次照片识别已用完/);
  assert.doesNotMatch(template, /剩 \{\{photoAttemptsRemaining\}\} 次/);
});

test("selecting a photo starts recognition, and replacing it asks only once", async () => {
  const pagePath = path.join(projectRoot, "miniprogram/pages/home/index.js");
  const stateUtils = require(path.join(projectRoot, "miniprogram/utils/state.js"));
  const previousGlobals = { Page: global.Page, wx: global.wx, getApp: global.getApp };
  let pageConfig;
  let page;
  let chooseCallback;
  const toasts = [];
  const modalTitles = [];
  const storage = {};

  try {
    global.getApp = () => ({ globalData: { apiBase: "https://api.wife-kitchen.com" } });
    global.Page = (config) => {
      pageConfig = config;
    };
    global.wx = {
      env: { USER_DATA_PATH: "/mock-data" },
      requirePrivacyAuthorize: ({ success }) => success(),
      showModal: ({ title, success }) => {
        modalTitles.push(title);
        success({ confirm: true });
      },
      pageScrollTo() {},
      showToast: (options) => toasts.push(options.title),
      // On a phone the system picker hides the page, so onShow runs before the picker returns.
      chooseMedia: (options) => {
        page.onShow();
        chooseCallback = Promise.resolve(
          options.success({ tempFiles: [{ tempFilePath: "/mock-input/photo.jpg" }] })
        );
      },
      request: ({ success }) => success({ statusCode: 404, data: { error: "没有找到当天的照片记录" } }),
      compressImage() {},
      getFileSystemManager: () => ({
        readFileSync: () => Buffer.from("photo-bytes").toString("base64"),
        writeFile() {},
        unlink: ({ success }) => success && success()
      }),
      getStorageSync: (key) => storage[key],
      setStorageSync: (key, value) => {
        storage[key] = value;
      },
      removeStorageSync() {}
    };

    delete require.cache[require.resolve(pagePath)];
    require(pagePath);
    page = {
      ...pageConfig,
      data: { ...pageConfig.data, authLoading: false, householdId: "household-test" },
      state: stateUtils.createDefaultState(),
      photoImages: {},
      setData(patch, callback) {
        this.data = { ...this.data, ...patch };
        if (callback) callback();
      },
      queueRemoteSave() {}
    };
    page.imageFileToDataUrl = () => new Promise(() => {});
    let sawLoadingCard = false;
    let analyzedFilePath = "";
    page.analyzeMealPhoto = async (_photoId, options) => {
      sawLoadingCard = page.data.photos.length === 1 && page.data.photos[0].analysisStatus === "loading";
      analyzedFilePath = options.filePath;
    };

    await page.uploadMealPhoto();
    await Promise.race([
      chooseCallback,
      new Promise((resolve) => setTimeout(resolve, 50))
    ]);

    assert.equal(sawLoadingCard, true);
    assert.equal(analyzedFilePath, "/mock-input/photo.jpg");
    assert.equal(page.data.photos.length, 1);
    assert.equal(page.data.photos[0].localImagePath, "/mock-input/photo.jpg");
    assert.ok(toasts.includes("照片已选择，正在识别"));
    assert.deepEqual(modalTitles, ["AI 照片处理说明"]);

    // iOS drops a second modal opened while the first closes, so replacing must ask exactly once.
    await page.uploadMealPhoto();
    await Promise.race([chooseCallback, new Promise((resolve) => setTimeout(resolve, 50))]);
    assert.deepEqual(modalTitles, ["AI 照片处理说明", "换一张照片？"]);
    assert.equal(page.data.photos.length, 1);
  } finally {
    delete require.cache[require.resolve(pagePath)];
    global.Page = previousGlobals.Page;
    global.wx = previousGlobals.wx;
    global.getApp = previousGlobals.getApp;
  }
});

test("重新生成分享图 sends back the handwritten subtitle, side note and dish comments the server wrote", async () => {
  const pagePath = path.join(projectRoot, "miniprogram/pages/home/index.js");
  const stateUtils = require(path.join(projectRoot, "miniprogram/utils/state.js"));
  const previousGlobals = { Page: global.Page, wx: global.wx, getApp: global.getApp };
  let pageConfig;
  const shareRequests = [];
  const storage = {};
  try {
    global.getApp = () => ({ globalData: { apiBase: "https://api.wife-kitchen.com" } });
    global.Page = (config) => {
      pageConfig = config;
    };
    global.wx = {
      showToast() {},
      request: (options) => {
        shareRequests.push(options.data);
        options.success({ statusCode: 200, data: { shareImage: "data:image/jpeg;base64,AAAA", shareStatus: "SUCCEEDED" } });
      },
      getStorageSync: (key) => storage[key],
      setStorageSync: (key, value) => {
        storage[key] = value;
      },
      removeStorageSync() {}
    };
    delete require.cache[require.resolve(pagePath)];
    require(pagePath);
    const page = {
      ...pageConfig,
      data: { ...pageConfig.data, authLoading: false, householdId: "household-test", dateKey: "2026-12-08" },
      state: stateUtils.createDefaultState(),
      photoImages: {},
      resumingShareTasks: new Set(),
      setData(patch, callback) {
        this.data = { ...this.data, ...patch };
        if (callback) callback();
      },
      queueRemoteSave() {}
    };
    stateUtils.ensurePlan(page.state, "2026-12-08").afterPhotos = [
      { id: "photo-1", dateKey: "2026-12-08", imageOmitted: true, remoteStored: true, analysisStatus: "loading" }
    ];
    // The first recognition stores the server's analysis on the photo, as analyzeMealPhoto does.
    page.patchPhoto("photo-1", {
      analysis: {
        totalCalories: 320,
        subtitle: "暖橙入心 舒适满溢",
        sideNote: "一碗温柔 满屋香气",
        items: [{ label: "南瓜浓汤", comment: "橙润顺滑！清香扑鼻~", calories: 280, bbox: { x: 0.3, y: 0.3, width: 0.4, height: 0.4 } }]
      },
      analysisStatus: "done",
      shareStatus: "failed"
    }, "2026-12-08");

    await page.generateMealSharePhoto("photo-1", { quiet: true });

    const sent = shareRequests[0].analysis;
    assert.equal(sent.subtitle, "暖橙入心 舒适满溢");
    assert.equal(sent.sideNote, "一碗温柔 满屋香气");
    assert.equal(sent.items[0].comment, "橙润顺滑！清香扑鼻~");
  } finally {
    delete require.cache[require.resolve(pagePath)];
    global.Page = previousGlobals.Page;
    global.wx = previousGlobals.wx;
    global.getApp = previousGlobals.getApp;
  }
});

test("meal photos and cloud generation tasks resume after reopening or changing dates", () => {
  const source = fs.readFileSync(path.join(projectRoot, "miniprogram/pages/home/index.js"), "utf8");
  const stateSource = fs.readFileSync(path.join(projectRoot, "miniprogram/utils/state.js"), "utf8");
  assert.match(source, /hydrateMealPhotosForDate\(dateKey/);
  assert.match(source, /action:\s*"load"/);
  assert.match(source, /shareTaskId:\s*sharePayload\.shareTaskId/);
  assert.match(source, /dateKey,\s*photoId,\s*includeShareImage:\s*true/);
  assert.match(stateSource, /shareTaskId:\s*String\(photo\.shareTaskId/);
  assert.match(stateSource, /remoteStored:\s*Boolean\(photo\.remoteStored\)/);
});

test("menu management keeps image, copy and delete action in one row without a source button", () => {
  const template = fs.readFileSync(path.join(projectRoot, "miniprogram/pages/home/index.wxml"), "utf8");
  const styles = fs.readFileSync(path.join(projectRoot, "miniprogram/pages/home/index.wxss"), "utf8");
  assert.match(template, /<view wx:for="\{\{managedDishes\}\}"[^>]*class="managed-dish"/);
  assert.match(template, /class="managed-thumb/);
  assert.match(template, /class="managed-copy"/);
  assert.match(template, /class="delete-menu-btn"/);
  assert.doesNotMatch(template, /查看来源|managed-source-btn/);
  assert.match(styles, /\.managed-dish \{[\s\S]*align-items: center/);
  assert.match(styles, /\.managed-ingredients \{[\s\S]*white-space: nowrap/);
  assert.match(styles, /\.delete-menu-btn \{[\s\S]*width: 88rpx[\s\S]*height: 88rpx/);
});

test("meal defaults stay behind settings and dish meal tags use fixed square controls", () => {
  const source = fs.readFileSync(path.join(projectRoot, "miniprogram/pages/home/index.js"), "utf8");
  const template = fs.readFileSync(path.join(projectRoot, "miniprogram/pages/home/index.wxml"), "utf8");
  const styles = fs.readFileSync(path.join(projectRoot, "miniprogram/pages/home/index.wxss"), "utf8");

  assert.match(template, /class="topbar-settings"[^>]*bindtap="openMealSettings"/);
  assert.match(template, /wx:if="\{\{mealSettingsOpen\}\}" class="settings-mask"/);
  assert.match(template, /class="detail-meal-inline"/);
  assert.match(template, /\{\{item\.shortLabel\}\}/);
  assert.doesNotMatch(template, /meal-preference-row|适合餐次|可多选，仅用于点菜时筛选/);
  assert.match(source, /openMealSettings\(\) \{\s*this\.setData\(\{ mealSettingsOpen: true \}\)/);
  assert.match(styles, /\.meal-square \{[\s\S]*width: 72rpx[\s\S]*max-width: 72rpx[\s\S]*height: 72rpx/);
});

test("calendar uses six explicit seven-column rows instead of wrapping native buttons", () => {
  const source = fs.readFileSync(path.join(projectRoot, "miniprogram/pages/home/index.js"), "utf8");
  const template = fs.readFileSync(path.join(projectRoot, "miniprogram/pages/home/index.wxml"), "utf8");
  const styles = fs.readFileSync(path.join(projectRoot, "miniprogram/pages/home/index.wxss"), "utf8");

  assert.match(source, /calendarWeeks:\s*chunkCalendarWeeks\(/);
  assert.match(template, /wx:for="\{\{calendarWeeks\}\}"[^>]*class="calendar-week"/);
  assert.doesNotMatch(template, /wx:for="\{\{calendarDays\}\}"/);
  assert.match(styles, /\.calendar-week \{[\s\S]*display: flex[\s\S]*width: 100%/);
  assert.match(styles, /\.calendar-day \{[\s\S]*flex: 1 1 0[\s\S]*width: 0/);
});

test("household banner supports a shared user-selected cover", () => {
  const source = fs.readFileSync(path.join(projectRoot, "miniprogram/pages/home/index.js"), "utf8");
  const template = fs.readFileSync(path.join(projectRoot, "miniprogram/pages/home/index.wxml"), "utf8");
  const styles = fs.readFileSync(path.join(projectRoot, "miniprogram/pages/home/index.wxss"), "utf8");
  const privacy = fs.readFileSync(path.join(projectRoot, "miniprogram/privacy-notice.txt"), "utf8");

  assert.match(template, /class="topbar panel \{\{householdId \? 'family-hero' : ''\}\}/);
  assert.match(template, /class="family-cover"[^>]*src="\{\{householdCover\}\}"/);
  assert.match(template, /bindtap="changeHouseholdCover"/);
  assert.match(source, /changeHouseholdCover\(\)/);
  assert.match(source, /this\.state\.householdCover = cover/);
  assert.match(source, /compressedWidth:\s*1200/);
  assert.match(styles, /\.family-hero \{/);
  assert.match(styles, /\.family-cover,/);
  assert.match(privacy, /家庭封面/);
});

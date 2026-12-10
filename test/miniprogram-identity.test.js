const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const pagePath = path.join(__dirname, "../miniprogram/pages/home/index.js");

function loadPage(storage) {
  let pageConfig;
  global.Page = (config) => {
    pageConfig = config;
  };
  global.getApp = () => ({ globalData: { apiBase: "https://api.wife-kitchen.com" } });
  global.wx = {
    getStorageSync: (key) => storage[key],
    setStorageSync: (key, value) => {
      storage[key] = value;
    }
  };
  delete require.cache[require.resolve(pagePath)];
  require(pagePath);
  return {
    ...pageConfig,
    data: { ...pageConfig.data, householdId: "home-a" },
    setData(patch, callback) {
      this.data = { ...this.data, ...patch };
      if (callback) callback();
    },
    refreshView() {}
  };
}

test("each phone keeps its own side per household and invites carry no side", () => {
  const previous = { Page: global.Page, wx: global.wx, getApp: global.getApp };
  const storage = {};
  try {
    const page = loadPage(storage);
    page.applySavedRole("home-a");
    assert.equal(page.data.identityPickerOpen, true);

    page.chooseRole({ currentTarget: { dataset: { role: "husband" } } });
    assert.deepEqual(
      { role: page.data.role, tab: page.data.activeTab, open: page.data.identityPickerOpen },
      { role: "husband", tab: "husband", open: false }
    );

    const reopened = loadPage(storage);
    reopened.launchTab = "";
    reopened.applySavedRole("home-a");
    assert.deepEqual({ role: reopened.data.role, tab: reopened.data.activeTab }, { role: "husband", tab: "husband" });
    reopened.applySavedRole("home-b");
    assert.equal(reopened.data.identityPickerOpen, true);

    reopened.inviteToken = "token-1";
    assert.equal(reopened.onShareAppMessage().path, "/pages/home/index?invite=token-1");
  } finally {
    delete require.cache[require.resolve(pagePath)];
    Object.assign(global, previous);
  }
});

test("the kitchen and order tabs speak from the side this phone picked", () => {
  const previous = { Page: global.Page, wx: global.wx, getApp: global.getApp };
  const stateUtils = require(path.join(__dirname, "../miniprogram/utils/state.js"));
  try {
    const render = (role, activeTab) => {
      const page = loadPage({});
      // loadPage stubs refreshView; this test needs the real one.
      page.refreshView = loadPageConfig().refreshView;
      page.state = stateUtils.createDefaultState();
      page.data = { ...page.data, role, activeTab, notifyTemplateId: "template-1" };
      page.refreshView();
      return page.data;
    };

    const ordererKitchen = render("wife", "husband");
    assert.equal(ordererKitchen.isOrderer, true);
    assert.equal(ordererKitchen.copy.kitchenAction, "去点菜");
    assert.doesNotMatch(JSON.stringify(ordererKitchen.copy), /帮她|她下单|她说|她许愿|她定好|她还在/);

    const cookKitchen = render("husband", "husband");
    assert.equal(cookKitchen.isOrderer, false);
    assert.equal(cookKitchen.copy.kitchenAction, "帮她点");
    assert.equal(render("husband", "wife").copy.orderNote, "你在帮她点，定好后她那边也看得到。");
    assert.equal(render("wife", "wife").copy.orderNote, "");
  } finally {
    delete require.cache[require.resolve(pagePath)];
    Object.assign(global, previous);
  }
});

test("a submit result stays with the side and household that submitted", () => {
  const previous = { Page: global.Page, wx: global.wx, getApp: global.getApp };
  const stateUtils = require(path.join(__dirname, "../miniprogram/utils/state.js"));
  try {
    const page = loadPage({});
    page.refreshView = loadPageConfig().refreshView;
    page.state = stateUtils.createDefaultState();
    page.data = { ...page.data, role: "husband", activeTab: "wife" };
    page.notifyResults = { [page.data.dateKey]: "她打开就能看到" };
    page.refreshView();
    assert.equal(page.data.notifyText, "她打开就能看到");

    page.chooseRole({ currentTarget: { dataset: { role: "wife" } } });
    assert.equal(page.data.notifyText, "");

    page.notifyResults = { [page.data.dateKey]: "已经提醒他啦" };
    page.applySavedRole("home-b");
    page.refreshView();
    assert.equal(page.data.notifyText, "");
  } finally {
    delete require.cache[require.resolve(pagePath)];
    Object.assign(global, previous);
  }
});

test("the cook accepting her wish keeps her order submitted and tells her", () => {
  const previous = { Page: global.Page, wx: global.wx, getApp: global.getApp };
  const stateUtils = require(path.join(__dirname, "../miniprogram/utils/state.js"));
  try {
    const page = loadPage({});
    global.wx.showToast = () => {};
    page.queueRemoteSave = () => {};
    const replies = [];
    page.sendCookReply = (dateKey, reply) => replies.push({ dateKey, ...reply });
    page.state = stateUtils.createDefaultState();
    const plan = stateUtils.ensurePlan(page.state, page.data.dateKey);
    plan.wishes = [{ id: "wish-1", meal: "dinner", name: "糖醋里脊", status: "found", recipe: { name: "糖醋里脊", ingredients: ["猪里脊 500克"], steps: ["切条"] } }];
    plan.submitted = true;
    plan.submittedAt = "2026-12-08T04:00:00.000Z";

    page.acceptWish({ currentTarget: { dataset: { id: "wish-1" } } });

    const after = page.state.plans[page.data.dateKey];
    assert.equal(after.wishes.length, 0);
    assert.equal(after.dinner.length, 1);
    assert.equal(after.submitted, true);
    assert.deepEqual(replies, [{ dateKey: page.data.dateKey, event: "wish-accepted", wishName: "糖醋里脊", meal: "dinner" }]);
  } finally {
    delete require.cache[require.resolve(pagePath)];
    Object.assign(global, previous);
  }
});

test("she drops her own wish in her words and no reply goes out", () => {
  const previous = { Page: global.Page, wx: global.wx, getApp: global.getApp };
  const stateUtils = require(path.join(__dirname, "../miniprogram/utils/state.js"));
  try {
    const page = loadPage({});
    const toasts = [];
    global.wx.showToast = (options) => toasts.push(options.title);
    page.queueRemoteSave = () => {};
    const replies = [];
    page.sendCookReply = (dateKey, reply) => replies.push(reply);
    page.state = stateUtils.createDefaultState();
    page.data = { ...page.data, role: "wife" };
    stateUtils.ensurePlan(page.state, page.data.dateKey).wishes = [{ id: "wish-1", meal: "dinner", name: "小炒肉", status: "found" }];

    page.declineWish({ currentTarget: { dataset: { id: "wish-1" } } });

    assert.deepEqual(toasts, ["好，小炒肉不点了"]);
    assert.deepEqual(replies, []);
  } finally {
    delete require.cache[require.resolve(pagePath)];
    Object.assign(global, previous);
  }
});

test("picking a version of a dish deleted earlier says it was added, not updated", () => {
  const previous = { Page: global.Page, wx: global.wx, getApp: global.getApp };
  const stateUtils = require(path.join(__dirname, "../miniprogram/utils/state.js"));
  try {
    const page = loadPage({});
    const toasts = [];
    global.wx.showToast = (options) => toasts.push(options.title);
    page.queueRemoteSave = () => {};
    page.state = stateUtils.createDefaultState();
    const url = "https://www.xiachufang.com/recipe/104746245/";
    page.state.dishes = [{ id: "dish-old", name: "好吃的臭豆腐", sourceUrl: url, archived: true, ingredients: [], steps: [] }];

    page.addDishToMenu({ id: "dish-new", name: "好吃的臭豆腐", sourceUrl: url, ingredients: [], steps: [] });
    page.addDishToMenu({ id: "dish-new", name: "好吃的臭豆腐", sourceUrl: url, ingredients: [], steps: [] });

    assert.deepEqual(toasts, ["已加进菜单", "已更新菜单"]);
    assert.equal(page.state.dishes[0].archived, false);
  } finally {
    delete require.cache[require.resolve(pagePath)];
    Object.assign(global, previous);
  }
});

test("a quick double tap on 收到 tells her once", () => {
  const previous = { Page: global.Page, wx: global.wx, getApp: global.getApp };
  const stateUtils = require(path.join(__dirname, "../miniprogram/utils/state.js"));
  try {
    const page = loadPage({});
    global.wx.showToast = () => {};
    const replies = [];
    page.sendCookReply = (dateKey, reply) => replies.push({ dateKey, ...reply });
    page.state = stateUtils.createDefaultState();
    const plan = stateUtils.ensurePlan(page.state, page.data.dateKey);
    plan.submitted = true;
    plan.submittedAt = "2026-12-08T04:00:00.000Z";

    page.confirmMenuReceived();
    page.confirmMenuReceived();

    assert.equal(replies.length, 1);
    assert.ok(page.state.plans[page.data.dateKey].cookConfirmedAt);
  } finally {
    delete require.cache[require.resolve(pagePath)];
    Object.assign(global, previous);
  }
});

test("the cook who orders for her is not asked to confirm his own order", () => {
  const previous = { Page: global.Page, wx: global.wx, getApp: global.getApp };
  const stateUtils = require(path.join(__dirname, "../miniprogram/utils/state.js"));
  try {
    const submitAs = (role) => {
      const page = loadPage({});
      page.refreshView = loadPageConfig().refreshView;
      global.wx.showToast = () => {};
      global.wx.requestSubscribeMessage = () => {};
      page.notifyKitchen = () => {};
      page.state = stateUtils.createDefaultState();
      page.data = { ...page.data, role, activeTab: "husband" };
      stateUtils.ensurePlan(page.state, page.data.dateKey).skipped = { breakfast: true, lunch: true, dinner: true };
      page.submitOrder();
      return page;
    };

    const cook = submitAs("husband");
    assert.equal(cook.data.showCookConfirm, false);
    assert.match(cook.data.cookConfirmedText, /^她知道你在准备了 · /);
    const orderer = submitAs("wife");
    assert.equal(orderer.state.plans[orderer.data.dateKey].cookConfirmedAt, null);
  } finally {
    delete require.cache[require.resolve(pagePath)];
    Object.assign(global, previous);
  }
});

test("only her submit sends the order push; the cook ordering for her only saves", async () => {
  const previous = { Page: global.Page, wx: global.wx, getApp: global.getApp };
  const stateUtils = require(path.join(__dirname, "../miniprogram/utils/state.js"));
  try {
    const sent = [];
    const submitAs = async (role) => {
      const page = loadPage({});
      global.wx.request = (options) => {
        sent.push({ role, url: options.url, action: options.data.action });
        options.success({ statusCode: 200, data: { enabled: true, sent: 1, waiting: 0 } });
      };
      page.saveRemoteState = async () => {};
      page.state = stateUtils.createDefaultState();
      page.data = { ...page.data, role };
      await page.notifyKitchen(page.data.dateKey);
      return page.notifyResults[page.data.dateKey];
    };

    assert.equal(await submitAs("wife"), "已经提醒他啦");
    assert.equal(await submitAs("husband"), "她打开就能看到");
    assert.deepEqual(sent.map((item) => `${item.role} ${item.action}`), ["wife notify"]);
  } finally {
    delete require.cache[require.resolve(pagePath)];
    Object.assign(global, previous);
  }
});

test("her submit result tells apart a cook without reminders from a household he has not joined", async () => {
  const previous = { Page: global.Page, wx: global.wx, getApp: global.getApp };
  const stateUtils = require(path.join(__dirname, "../miniprogram/utils/state.js"));
  try {
    const submitWith = async (result) => {
      const page = loadPage({});
      global.wx.request = (options) => options.success({ statusCode: 200, data: result });
      page.saveRemoteState = async () => {};
      page.state = stateUtils.createDefaultState();
      page.data = { ...page.data, role: "wife" };
      await page.notifyKitchen(page.data.dateKey);
      return page.notifyResults[page.data.dateKey];
    };

    assert.equal(await submitWith({ enabled: true, sent: 0, waiting: 1 }), "他还没开下单提醒，喊他一声吧");
    assert.equal(await submitWith({ enabled: true, sent: 0, waiting: 0 }), "他还没进这个家，先发邀请给他");
  } finally {
    delete require.cache[require.resolve(pagePath)];
    Object.assign(global, previous);
  }
});

function loadPageConfig() {
  let pageConfig;
  global.Page = (config) => {
    pageConfig = config;
  };
  delete require.cache[require.resolve(pagePath)];
  require(pagePath);
  return pageConfig;
}

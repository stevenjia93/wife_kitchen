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

App({
  globalData: {
    // 阿里云备案后端 API 域名；备案和 HTTPS 生效前仅用于开发配置。
    apiBase: "https://api.wife-kitchen.com",
    appName: "老婆点菜老公做"
  },

  onLaunch() {
    promptNewVersion();
  }
});

/** 微信在后台下载好新版本后提示重启，避免手机一直跑缓存的旧版。 */
function promptNewVersion() {
  const updateManager = wx.getUpdateManager();
  updateManager.onUpdateReady(() => {
    wx.showModal({
      title: "有新版本",
      content: "新版本已经准备好，重启一下就能用。",
      showCancel: false,
      confirmText: "重启",
      success: () => updateManager.applyUpdate()
    });
  });
  updateManager.onUpdateFailed(() => {
    console.warn("mini program update download failed");
  });
}

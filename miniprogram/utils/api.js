const AUTH_KEY = "wife-kitchen-mini-auth-v1";
const CLIENT_BUILD = "1.3.3";
const DEV_CACHE_RESET_KEY = `wife-kitchen-dev-cache-reset-${CLIENT_BUILD}`;

function requestApi(path, data, options = {}) {
  const app = getApp();
  const apiBase = (options.apiBase || app.globalData.apiBase || "").replace(/\/+$/, "");
  if (!apiBase) return Promise.reject(new Error("国内 API 域名尚未配置"));
  return new Promise((resolve, reject) => {
    const authState = options.auth === false ? null : wx.getStorageSync(AUTH_KEY) || null;
    const header = { "content-type": "application/json" };
    if (authState?.token) header.authorization = `Bearer ${authState.token}`;
    wx.request({
      url: appendClientBuild(`${apiBase}${path}`),
      method: options.method || "POST",
      data,
      timeout: options.timeout || 120000,
      header,
      success(response) {
        const payload = response.data || {};
        if (response.statusCode >= 200 && response.statusCode < 300) {
          resolve(payload);
        } else {
          reject(new Error(payload.error || `请求失败：${response.statusCode}`));
        }
      },
      fail(error) {
        reject(new Error(error.errMsg || "网络请求失败"));
      }
    });
  });
}

function requestImageFile(path, filePath, data, options = {}) {
  const app = getApp();
  const apiBase = (options.apiBase || app.globalData.apiBase || "").replace(/\/+$/, "");
  if (!apiBase) return Promise.reject(new Error("国内 API 域名尚未配置"));
  return new Promise((resolve, reject) => {
    const authState = options.auth === false ? null : wx.getStorageSync(AUTH_KEY) || null;
    const query = Object.entries({ ...(data || {}), clientBuild: CLIENT_BUILD })
      .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)
      .join("&");
    const header = { "content-type": "application/octet-stream", "x-image-mime": imageMimeFromPath(filePath) };
    if (authState?.token) header.authorization = `Bearer ${authState.token}`;
    let bytes;
    try {
      bytes = wx.getFileSystemManager().readFileSync(filePath);
    } catch (error) {
      reject(new Error(error.errMsg || error.message || "图片读取失败"));
      return;
    }
    if (!bytes || !bytes.byteLength) {
      reject(new Error("图片读取失败"));
      return;
    }
    wx.request({
      url: `${apiBase}${path}${query ? `?${query}` : ""}`,
      method: "POST",
      data: bytes,
      timeout: options.timeout || 120000,
      header,
      success(response) {
        const payload = response.data || {};
        if (response.statusCode >= 200 && response.statusCode < 300) {
          resolve(payload);
        } else {
          reject(new Error(payload.error || `请求失败：${response.statusCode}`));
        }
      },
      fail(error) {
        reject(new Error(error.errMsg || "照片上传失败"));
      }
    });
  });
}

function appendClientBuild(url) {
  return `${url}${String(url).includes("?") ? "&" : "?"}clientBuild=${encodeURIComponent(CLIENT_BUILD)}`;
}

function resetDevelopmentCacheOnce() {
  try {
    const account = wx.getAccountInfoSync ? wx.getAccountInfoSync() : null;
    if (account?.miniProgram?.envVersion !== "develop") return false;
    if (wx.getStorageSync(DEV_CACHE_RESET_KEY)) return false;
    wx.clearStorageSync();
    wx.setStorageSync(DEV_CACHE_RESET_KEY, true);
    return true;
  } catch {
    return false;
  }
}

function imageMimeFromPath(filePath) {
  const suffix = String(filePath || "").toLowerCase();
  if (suffix.endsWith(".png")) return "image/png";
  if (suffix.endsWith(".webp")) return "image/webp";
  return "image/jpeg";
}

function loginWithWechat() {
  return new Promise((resolve, reject) => {
    wx.login({
      timeout: 10000,
      success(result) {
        if (!result.code) {
          reject(new Error("微信登录没有返回凭证"));
          return;
        }
        requestApi("/api/wechat-auth", { code: result.code }, { auth: false, timeout: 15000 })
          .then((payload) => {
            wx.setStorageSync(AUTH_KEY, payload);
            resolve(payload);
          })
          .catch(reject);
      },
      fail(error) {
        reject(new Error(error.errMsg || "微信登录失败"));
      }
    });
  });
}

function showToast(title, icon = "none") {
  wx.showToast({ title: String(title || ""), icon, duration: 1800 });
}

/**
 * One plain sentence for a failed photo request, shown on the photo card. Raw causes are wx.request
 * errMsg ("request:fail timeout"), the "请求失败：<status>" fallback above, or a model provider message
 * in English; server messages already written in Chinese pass through unchanged, except the ones naming the
 * model vendor. Only a wx.request timeout is the phone's network: the server's own call to the model times out
 * at 60s, before the phone's 120s, and comes back as "The operation was aborted due to timeout".
 */
function readablePhotoError(message) {
  const text = String(message || "");
  if (/request:fail.*timeout/i.test(text)) return "网络太慢，等了很久没回音，换个网络再试";
  if (/timeout|超时/i.test(text)) return "识别服务这会儿太忙，稍后再试一次";
  if (/request:fail|网络请求失败/i.test(text)) return "网络没连上，检查网络后再试";
  if (/请求失败：413|过大|太大/.test(text)) return "照片太大了，裁小一点再传";
  if (/请求失败：429|Throttling|rate limit/i.test(text)) return "试得有点频繁，过一分钟再试";
  if (/inappropriate|DataInspection/i.test(text)) return "这张没通过内容审核，换一张只拍菜的";
  if (/请求失败：5\d\d/.test(text)) return "服务器开小差了，稍后再试";
  if (/[\u4e00-\u9fa5]/.test(text) && !/\u5343\u95ee|\u963f\u91cc\u4e91|\u767e\u70bc/.test(text)) return text;
  return "识别服务没给出结果，稍后再试一次";
}

function requirePrivacyAuthorization() {
  if (!wx.requirePrivacyAuthorize) return Promise.resolve();
  return new Promise((resolve, reject) => {
    wx.requirePrivacyAuthorize({
      success: resolve,
      fail() {
        reject(new Error("请先同意隐私保护指引"));
      }
    });
  });
}

module.exports = {
  AUTH_KEY,
  CLIENT_BUILD,
  loginWithWechat,
  readablePhotoError,
  requestImageFile,
  requestApi,
  resetDevelopmentCacheOnce,
  showToast,
  requirePrivacyAuthorization
};

/**
 * Server-side WeChat calls that need an access token (subscribe messages).
 * Uses the stable_token endpoint so other services holding a token are not invalidated.
 */
const API_BASE = "https://api.weixin.qq.com";
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;
const MAX_ATTEMPTS = 3;
const ORDER_FIELD_SOURCES = ["dishes", "meals", "date", "household", "note"];

let cachedToken = null;

/**
 * Reads the "new order" template config. Returns null when the template is not configured,
 * so callers can tell users notifications are off instead of failing.
 *
 * WECHAT_ORDER_TEMPLATE_FIELDS maps template keywords to values, e.g.
 * "thing1:dishes,time2:date,thing3:note". Keyword names come from the template you picked
 * in 微信公众平台 → 订阅消息.
 */
function orderTemplateConfig() {
  const templateId = String(process.env.WECHAT_ORDER_TEMPLATE_ID || "").trim();
  if (!templateId) return null;
  const rawFields = String(process.env.WECHAT_ORDER_TEMPLATE_FIELDS || "").trim();
  if (!rawFields) throw configError("WECHAT_ORDER_TEMPLATE_FIELDS 未配置，例如 thing1:dishes,time2:date");
  const fields = rawFields.split(",").map((pair) => {
    const [keyword, source] = pair.split(":").map((part) => String(part || "").trim());
    if (!/^[a-z_]+\d+$/.test(keyword) || !ORDER_FIELD_SOURCES.includes(source)) {
      throw configError(`WECHAT_ORDER_TEMPLATE_FIELDS 中的 "${pair}" 格式不正确，应为 关键词:${ORDER_FIELD_SOURCES.join("|")}`);
    }
    return { keyword, source };
  });
  const state = String(process.env.WECHAT_MINIPROGRAM_STATE || "formal").trim();
  if (!["formal", "trial", "developer"].includes(state)) {
    throw configError("WECHAT_MINIPROGRAM_STATE 只能是 formal、trial 或 developer");
  }
  return { templateId, fields, miniprogramState: state };
}

/** Builds template data; `thing` values are capped at 20 chars as WeChat requires. */
function buildOrderMessageData(fields, values) {
  return Object.fromEntries(
    fields.map(({ keyword, source }) => {
      const raw = String(values[source] || "").trim() || "—";
      const value = keyword.startsWith("thing") ? truncate(raw, 20) : raw;
      return [keyword, { value }];
    })
  );
}

async function sendSubscribeMessage({ openid, templateId, page, data, miniprogramState }, fetchImpl) {
  const body = {
    touser: openid,
    template_id: templateId,
    page,
    data,
    miniprogram_state: miniprogramState,
    lang: "zh_CN"
  };
  const token = await getAccessToken(fetchImpl);
  let payload = await postJson(`${API_BASE}/cgi-bin/message/subscribe/send?access_token=${token}`, body, fetchImpl);
  if (payload.errcode === 40001 || payload.errcode === 42001) {
    cachedToken = null;
    const freshToken = await getAccessToken(fetchImpl);
    payload = await postJson(`${API_BASE}/cgi-bin/message/subscribe/send?access_token=${freshToken}`, body, fetchImpl);
  }
  if (payload.errcode) {
    const error = new Error(`微信订阅消息发送失败：errcode=${payload.errcode} errmsg=${payload.errmsg || ""}`);
    error.wechatErrcode = payload.errcode;
    throw error;
  }
}

async function getAccessToken(fetchImpl) {
  if (cachedToken && cachedToken.expiresAt - TOKEN_REFRESH_MARGIN_MS > Date.now()) return cachedToken.value;
  const appId = String(process.env.WECHAT_APP_ID || "").trim();
  const appSecret = String(process.env.WECHAT_APP_SECRET || "").trim();
  if (!appId || !appSecret) throw configError("WECHAT_APP_ID / WECHAT_APP_SECRET 未配置");
  const payload = await postJson(
    `${API_BASE}/cgi-bin/stable_token`,
    { grant_type: "client_credential", appid: appId, secret: appSecret, force_refresh: false },
    fetchImpl
  );
  if (!payload.access_token) {
    throw new Error(`获取微信 access_token 失败：errcode=${payload.errcode} errmsg=${payload.errmsg || ""}`);
  }
  cachedToken = { value: payload.access_token, expiresAt: Date.now() + Number(payload.expires_in || 0) * 1000 };
  return cachedToken.value;
}

async function postJson(url, body, fetchImpl) {
  let lastError;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      const response = await fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000)
      });
      if (!response.ok) throw new Error(`微信接口 HTTP ${response.status}：${await response.text()}`);
      return await response.json();
    } catch (error) {
      lastError = error;
      console.warn("WeChat API request failed", { url: url.split("?")[0], attempt, message: error.message });
    }
  }
  throw lastError;
}

function truncate(value, maxLength) {
  const chars = Array.from(value);
  return chars.length > maxLength ? `${chars.slice(0, maxLength - 1).join("")}…` : value;
}

function configError(message) {
  const error = new Error(message);
  error.statusCode = 503;
  return error;
}

module.exports = {
  buildOrderMessageData,
  orderTemplateConfig,
  sendSubscribeMessage
};

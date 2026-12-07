/**
 * "Order placed" notifications through WeChat one-time subscribe messages.
 *
 * Actions (all POST, member-only):
 * - status:    { templateId, credits } for the caller; templateId is "" when not configured
 * - subscribe: caller accepted one subscription → +1 message credit
 * - notify:    caller placed the order for dateKey → message every other member with a credit
 * - reply:     the cook answered her: confirmed the menu, or accepted / declined a wish → message the
 *              other members the same way, so the side that ordered is not left guessing
 */
const defaultDatabase = require("../server/database");
const defaultAuth = require("../server/auth");
const defaultWechat = require("../server/wechat");

const MEAL_ORDER = ["breakfast", "lunch", "dinner"];
const MEAL_LABELS = { breakfast: "早餐", lunch: "午餐", dinner: "晚餐" };
const KITCHEN_PAGE = "pages/home/index?role=husband&tab=husband";
const ORDER_PAGE = "pages/home/index?tab=wife";
const REPLY_NOTES = {
  confirmed: "他收到了，这就开始准备",
  "wish-accepted": "他接了你的许愿，这顿就做",
  "wish-declined": "这次先不做，换道别的吧"
};

function createHandler(database = defaultDatabase, auth = defaultAuth, wechat = defaultWechat, fetchImpl = global.fetch) {
  return async function handler(req, res) {
    res.setHeader("Cache-Control", "no-store");
    if (req.method !== "POST") {
      res.status(405).json({ error: "Method not allowed" });
      return;
    }

    try {
      const user = await auth.requireUser(req, database);
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const householdId = normalizeHouseholdId(body.householdId);
      const membership = await database.findHouseholdMembership(user.id, householdId);
      if (!membership) throw httpError("你不是这个家庭的成员", 403);
      const action = String(body.action || "").trim();
      const config = wechat.orderTemplateConfig();

      if (action === "status") {
        const credits = await database.loadOrderNotifyCredits({ householdId, userId: user.id });
        res.status(200).json({ templateId: config ? config.templateId : "", credits });
        return;
      }

      if (action === "subscribe") {
        if (!config) throw httpError("下单提醒还没有在服务器上配置", 503);
        const credits = await database.addOrderNotifyCredit({ householdId, userId: user.id });
        res.status(200).json({ credits });
        return;
      }

      if (action === "notify" || action === "reply") {
        if (!config) {
          res.status(200).json({ enabled: false, sent: 0, waiting: 0 });
          return;
        }
        const dateKey = normalizeDateKey(body.dateKey);
        const values = action === "notify"
          ? orderMessageValues((await database.loadHouseholdState(householdId))?.payload, dateKey, membership.name)
          : await replyMessageValues(database, householdId, body, dateKey, membership.name);
        const result = await sendToOtherMembers({
          database,
          wechat,
          fetchImpl,
          config,
          householdId,
          senderUserId: user.id,
          page: action === "notify" ? KITCHEN_PAGE : ORDER_PAGE,
          values
        });
        res.status(200).json({ enabled: true, ...result });
        return;
      }

      throw httpError(`不支持的操作：${action || "(空)"}`, 400);
    } catch (error) {
      res.status(error.statusCode || 500).json({ error: error.message || "下单提醒失败" });
    }
  };
}

/** Sends one subscribe message to every other member holding a credit, refunding credits on real send failures. */
async function sendToOtherMembers({ database, wechat, fetchImpl, config, householdId, senderUserId, page, values }) {
  const others = await database.countOtherHouseholdMembers({ householdId, excludeUserId: senderUserId });
  const recipients = await database.takeOrderNotifyRecipients({ householdId, excludeUserId: senderUserId });
  const data = wechat.buildOrderMessageData(config.fields, values);
  let sent = 0;
  for (const recipient of recipients) {
    try {
      await wechat.sendSubscribeMessage(
        { openid: recipient.openid, templateId: config.templateId, page, data, miniprogramState: config.miniprogramState },
        fetchImpl
      );
      sent += 1;
    } catch (error) {
      console.error("Order notification failed", {
        householdId,
        recipientUserId: recipient.userId,
        wechatErrcode: error.wechatErrcode || null,
        message: error.message
      });
      // 43101 means the user no longer holds a subscription, so the spent credit was stale.
      if (error.wechatErrcode !== 43101) {
        await database.addOrderNotifyCredit({ householdId, userId: recipient.userId });
      }
    }
  }
  return { sent, waiting: Math.max(0, others - sent) };
}

/**
 * Values for the cook's answer. A confirmed menu is read back from the stored plan; an accepted wish has
 * already turned into a dish and a declined one stays in the plan, so the wish name and meal come with the request.
 */
async function replyMessageValues(database, householdId, body, dateKey, householdName) {
  const event = String(body.event || "").trim();
  if (!REPLY_NOTES[event]) throw httpError(`不支持的回复类型：${event || "(空)"}`, 400);
  if (event === "confirmed") {
    const row = await database.loadHouseholdState(householdId);
    return { ...orderMessageValues(row?.payload, dateKey, householdName), note: REPLY_NOTES[event] };
  }
  const wishName = String(body.wishName || "").trim();
  if (!wishName) throw httpError("缺少许愿菜名", 400);
  const meal = String(body.meal || "").trim();
  if (!MEAL_LABELS[meal]) throw httpError(`餐次不正确：${meal || "(空)"}`, 400);
  return {
    dishes: wishName,
    meals: MEAL_LABELS[meal],
    date: formatDateText(dateKey),
    household: householdName || "我们家",
    note: REPLY_NOTES[event]
  };
}

function formatDateText(dateKey) {
  const [year, month, day] = dateKey.split("-").map(Number);
  return `${year}年${month}月${day}日`;
}

/** Turns the stored household plan into the human-readable values a template can use. */
function orderMessageValues(payload, dateKey, householdName) {
  const plan = payload?.plans?.[dateKey];
  if (!plan) throw httpError(`${dateKey} 还没有同步到服务器，请稍后再试`, 409);
  const dishNames = new Map((payload.dishes || []).map((dish) => [dish.id, String(dish.name || "").trim()]));
  const wishes = Array.isArray(plan.wishes) ? plan.wishes.filter((wish) => wish.status !== "declined") : [];
  const names = [];
  const meals = [];
  MEAL_ORDER.forEach((meal) => {
    const mealNames = [
      ...(Array.isArray(plan[meal]) ? plan[meal] : []).map((id) => dishNames.get(id)).filter(Boolean),
      ...wishes.filter((wish) => wish.meal === meal).map((wish) => String(wish.name || "").trim()).filter(Boolean)
    ];
    if (mealNames.length) meals.push(MEAL_LABELS[meal]);
    names.push(...mealNames);
  });
  return {
    dishes: names.length > 2 ? `${names.slice(0, 2).join("、")} 等${names.length}道` : names.join("、") || "这顿不用做饭",
    meals: meals.join("、") || "不开火",
    date: formatDateText(dateKey),
    household: householdName || "我们家",
    note: "点开看做法和采购清单"
  };
}

function normalizeHouseholdId(value) {
  const id = String(value || "").trim();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
    throw httpError("家庭编号不正确", 400);
  }
  return id;
}

function normalizeDateKey(value) {
  const key = String(value || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) throw httpError(`日期格式不正确：${key}`, 400);
  return key;
}

function httpError(message, statusCode) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

module.exports = createHandler();
module.exports.createHandler = createHandler;
module.exports._internals = { orderMessageValues, replyMessageValues };

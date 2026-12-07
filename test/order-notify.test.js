const test = require("node:test");
const assert = require("node:assert/strict");
const { createHandler, _internals } = require("../api/order-notify");
const wechat = require("../server/wechat");

const HOUSEHOLD_ID = "55555555-5555-4555-8555-555555555555";
const payload = {
  dishes: [
    { id: "d1", name: "番茄炒蛋" },
    { id: "d2", name: "可乐鸡翅" },
    { id: "d3", name: "清炒时蔬" }
  ],
  plans: {
    "2026-12-07": {
      breakfast: [],
      lunch: ["d1"],
      dinner: ["d2", "d3"],
      wishes: [{ meal: "dinner", name: "蒜香排骨", status: "found" }]
    }
  }
};

test("notify messages every member with a credit and refunds credits on real send failures", async () => {
  const refunded = [];
  const database = {
    findHouseholdMembership: async () => ({ role: "owner", name: "嘉嘉的小厨房" }),
    loadHouseholdState: async () => ({ payload }),
    countOtherHouseholdMembers: async () => 3,
    takeOrderNotifyRecipients: async ({ excludeUserId }) => {
      assert.equal(excludeUserId, "wife");
      return [
        { userId: "husband", openid: "open-husband" },
        { userId: "stale", openid: "open-stale" },
        { userId: "flaky", openid: "open-flaky" }
      ];
    },
    addOrderNotifyCredit: async ({ userId }) => refunded.push(userId)
  };
  const sentTo = [];
  const fakeWechat = {
    orderTemplateConfig: () => ({
      templateId: "tmpl-1",
      fields: [
        { keyword: "thing1", source: "dishes" },
        { keyword: "time2", source: "date" }
      ],
      miniprogramState: "formal"
    }),
    buildOrderMessageData: wechat.buildOrderMessageData,
    sendSubscribeMessage: async (message) => {
      if (message.openid === "open-stale") throw Object.assign(new Error("refused"), { wechatErrcode: 43101 });
      if (message.openid === "open-flaky") throw Object.assign(new Error("system busy"), { wechatErrcode: -1 });
      sentTo.push(message);
    }
  };
  const auth = { requireUser: async () => ({ id: "wife" }) };
  const response = responseRecorder();

  await createHandler(database, auth, fakeWechat, null)(
    { method: "POST", body: { action: "notify", householdId: HOUSEHOLD_ID, dateKey: "2026-12-07" } },
    response
  );

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.body, { enabled: true, sent: 1, waiting: 2 });
  assert.equal(sentTo.length, 1);
  assert.equal(sentTo[0].templateId, "tmpl-1");
  assert.match(sentTo[0].page, /tab=husband/);
  assert.deepEqual(sentTo[0].data, {
    thing1: { value: "番茄炒蛋、可乐鸡翅 等4道" },
    time2: { value: "2026年12月7日" }
  });
  assert.deepEqual(refunded, ["flaky"]);
});

test("notify reports notifications off instead of claiming a send when no template is configured", async () => {
  const database = {
    findHouseholdMembership: async () => ({ role: "member", name: "我们家" }),
    takeOrderNotifyRecipients: async () => assert.fail("must not spend credits when disabled")
  };
  const fakeWechat = { orderTemplateConfig: () => null };
  const response = responseRecorder();

  await createHandler(database, { requireUser: async () => ({ id: "wife" }) }, fakeWechat, null)(
    { method: "POST", body: { action: "notify", householdId: HOUSEHOLD_ID, dateKey: "2026-12-07" } },
    response
  );

  assert.deepEqual(response.body, { enabled: false, sent: 0, waiting: 0 });
});

test("the cook's reply to a wish reaches her order page with the wish and his answer", async () => {
  const sentTo = [];
  const database = {
    findHouseholdMembership: async () => ({ role: "member", name: "我们家" }),
    countOtherHouseholdMembers: async () => 1,
    takeOrderNotifyRecipients: async ({ excludeUserId }) => {
      assert.equal(excludeUserId, "husband");
      return [{ userId: "wife", openid: "open-wife" }];
    },
    addOrderNotifyCredit: async () => assert.fail("a sent reply must not refund a credit")
  };
  const fakeWechat = {
    orderTemplateConfig: () => ({
      templateId: "tmpl-1",
      fields: [
        { keyword: "thing5", source: "dishes" },
        { keyword: "thing8", source: "meals" },
        { keyword: "thing7", source: "note" }
      ],
      miniprogramState: "formal"
    }),
    buildOrderMessageData: wechat.buildOrderMessageData,
    sendSubscribeMessage: async (message) => sentTo.push(message)
  };
  const response = responseRecorder();

  await createHandler(database, { requireUser: async () => ({ id: "husband" }) }, fakeWechat, null)(
    {
      method: "POST",
      body: { action: "reply", event: "wish-declined", wishName: "臭豆腐", meal: "dinner", householdId: HOUSEHOLD_ID, dateKey: "2026-12-07" }
    },
    response
  );

  assert.deepEqual(response.body, { enabled: true, sent: 1, waiting: 0 });
  assert.match(sentTo[0].page, /tab=wife/);
  assert.deepEqual(sentTo[0].data, {
    thing5: { value: "臭豆腐" },
    thing8: { value: "晚餐" },
    thing7: { value: "这次先不做，换道别的吧" }
  });
});

test("rejects non-members", async () => {
  const database = { findHouseholdMembership: async () => null };
  const response = responseRecorder();

  await createHandler(database, { requireUser: async () => ({ id: "stranger" }) }, wechat, null)(
    { method: "POST", body: { action: "status", householdId: HOUSEHOLD_ID } },
    response
  );

  assert.equal(response.statusCode, 403);
});

test("message values skip declined wishes and say so when nothing is cooked", () => {
  const values = _internals.orderMessageValues(
    { dishes: [], plans: { "2026-12-08": { wishes: [{ meal: "lunch", name: "火锅", status: "declined" }] } } },
    "2026-12-08",
    "我们家"
  );
  assert.equal(values.dishes, "这顿不用做饭");
  assert.equal(values.meals, "不开火");
});

test("template fields config is validated", () => {
  const previous = { ...process.env };
  try {
    process.env.WECHAT_ORDER_TEMPLATE_ID = "tmpl-1";
    process.env.WECHAT_ORDER_TEMPLATE_FIELDS = "thing1:dishes,bad";
    assert.throws(() => wechat.orderTemplateConfig(), /格式不正确/);
    process.env.WECHAT_ORDER_TEMPLATE_FIELDS = "thing1:dishes,time2:date";
    assert.deepEqual(wechat.orderTemplateConfig().fields, [
      { keyword: "thing1", source: "dishes" },
      { keyword: "time2", source: "date" }
    ]);
    delete process.env.WECHAT_ORDER_TEMPLATE_ID;
    assert.equal(wechat.orderTemplateConfig(), null);
  } finally {
    process.env = previous;
  }
});

function responseRecorder() {
  return {
    statusCode: 200,
    headers: {},
    body: undefined,
    setHeader(name, value) {
      this.headers[name] = value;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(value) {
      this.body = value;
      return this;
    },
    end() {
      return this;
    }
  };
}

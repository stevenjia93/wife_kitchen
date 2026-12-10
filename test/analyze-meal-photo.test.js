const test = require("node:test");
const assert = require("node:assert/strict");
const sharp = require("sharp");

const analyzeMealPhotoModule = require("../api/analyze-meal-photo");
const { createHandler } = analyzeMealPhotoModule;
const {
  analyzeMealPhoto,
  buildPrompt,
  buildShareImagePrompt,
  buildShareCardSvg,
  buildShareOverlaySvg,
  composeShareCard,
  measureShareClutter,
  shareLabel,
  dashscopeConfig,
  getMealShareImageTask,
  parseJsonText,
  startMealShareImageTask,
  standardizeImage
} = analyzeMealPhotoModule._internals;

test("照片识别验证家庭成员且不再消耗每日额度", async () => {
  const householdId = "11111111-1111-4111-8111-111111111111";
  const database = {
    findHouseholdMembership: async (userId, id) => {
      assert.equal(userId, "user-1");
      assert.equal(id, householdId);
      return { role: "member" };
    },
    consumeHouseholdPhotoAnalysis: async () => assert.fail("photo recognition must not consume a daily quota")
  };
  const auth = { requireUser: async () => ({ id: "user-1" }) };
  const response = responseRecorder();
  const handler = createHandler(database, auth, {
    standardizeImage: async (image) => image,
    analyzeMealPhoto: async () => ({ totalCalories: 320, confidence: "medium", items: [{ label: "番茄炒蛋" }] })
  });

  await handler(
    {
      method: "POST",
      body: { householdId, image: "data:image/jpeg;base64,AA==", includeShareImage: false }
    },
    response
  );

  assert.equal(response.statusCode, 200);
  assert.equal(response.body.usage, undefined);
});

test("已有识别结果可以直接启动分享图任务", async () => {
  const householdId = "22222222-2222-4222-8222-222222222222";
  const database = {
    findHouseholdMembership: async () => ({ role: "owner" }),
    consumeHouseholdPhotoAnalysis: async () => assert.fail("share generation must not use the removed quota service")
  };
  const auth = { requireUser: async () => ({ id: "user-2" }) };
  const response = responseRecorder();
  const handler = createHandler(database, auth, {
    standardizeImage: async (image) => image,
    startMealShareImageTask: async () => ({ taskId: "task-1", status: "PENDING" })
  });

  await handler(
    {
      method: "POST",
      body: {
        householdId,
        image: "data:image/jpeg;base64,AA==",
        includeShareImage: true,
        analysis: {
          totalCalories: 320,
          confidence: "medium",
          items: [
            {
              label: "番茄炒蛋",
              portion: "约1盘",
              calories: 320,
              confidence: "medium",
              bbox: { x: 0.1, y: 0.1, width: 0.6, height: 0.5 }
            }
          ]
        }
      }
    },
    response
  );

  assert.equal(response.statusCode, 200);
  assert.equal(response.body.shareTaskId, "task-1");
  assert.equal(response.body.usage, undefined);
});

test("一次上传请求会保存识别结果并立即启动分享图任务", async () => {
  const householdId = "66666666-6666-4666-8666-666666666666";
  const saved = [];
  let taskUpdate;
  const database = {
    findHouseholdMembership: async () => ({ role: "owner" }),
    upsertHouseholdMealPhoto: async (value) => saved.push(value),
    updateHouseholdMealPhotoShareTask: async (value) => {
      taskUpdate = value;
    }
  };
  const handler = createHandler(database, { requireUser: async () => ({ id: "user-6" }) }, {
    standardizeImage: async (image) => image,
    analyzeMealPhoto: async () => ({
      totalCalories: 420,
      confidence: "medium",
      items: [{ label: "宫保鸡丁", calories: 420, bbox: { x: 0.1, y: 0.2, width: 0.5, height: 0.4 } }]
    }),
    startMealShareImageTask: async () => ({ taskId: "task-auto-start", status: "PENDING" })
  });
  const response = responseRecorder();

  await handler({
    method: "POST",
    body: {
      householdId,
      dateKey: "2026-08-31",
      photoId: "photo-auto-start",
      image: "data:image/jpeg;base64,AA==",
      includeShareImage: true
    }
  }, response);

  assert.equal(response.statusCode, 200);
  assert.equal(saved.length, 2);
  assert.equal(saved[1].analysis.totalCalories, 420);
  assert.equal(taskUpdate.taskId, "task-auto-start");
  assert.equal(response.body.shareTaskId, "task-auto-start");
  assert.equal(response.body.shareStatus, "PENDING");
});

test("分享图任务启动失败时仍返回已经完成的热量识别", async () => {
  const householdId = "77777777-7777-4777-8777-777777777777";
  const database = { findHouseholdMembership: async () => ({ role: "owner" }) };
  const handler = createHandler(database, { requireUser: async () => ({ id: "user-7" }) }, {
    standardizeImage: async (image) => image,
    analyzeMealPhoto: async () => ({
      totalCalories: 180,
      confidence: "medium",
      items: [{ label: "蒜蓉西兰花", calories: 180, bbox: { x: 0.2, y: 0.2, width: 0.4, height: 0.4 } }]
    }),
    startMealShareImageTask: async () => {
      throw new Error("百炼任务创建失败");
    }
  });
  const response = responseRecorder();
  const originalConsoleError = console.error;
  console.error = () => {};
  try {
    await handler({
      method: "POST",
      body: {
        householdId,
        image: "data:image/jpeg;base64,AA==",
        includeShareImage: true
      }
    }, response);
  } finally {
    console.error = originalConsoleError;
  }

  assert.equal(response.statusCode, 200);
  assert.equal(response.body.analysis.totalCalories, 180);
  assert.equal(response.body.shareStatus, "FAILED");
  assert.equal(response.body.shareError, "百炼任务创建失败");
});

test("照片识别结果和原图按家庭日期保存", async () => {
  const householdId = "33333333-3333-4333-8333-333333333333";
  let stored;
  const database = {
    findHouseholdMembership: async () => ({ role: "member" }),
    upsertHouseholdMealPhoto: async (value) => {
      stored = value;
      return { photo_id: value.photoId };
    }
  };
  const handler = createHandler(database, { requireUser: async () => ({ id: "user-3" }) }, {
    standardizeImage: async (image) => image,
    analyzeMealPhoto: async () => ({
      totalCalories: 320,
      confidence: "medium",
      items: [{ label: "番茄炒蛋", calories: 320, bbox: { x: 0.1, y: 0.1, width: 0.6, height: 0.5 } }]
    })
  });
  const response = responseRecorder();

  await handler({
    method: "POST",
    body: {
      householdId,
      dateKey: "2026-08-31",
      photoId: "photo-12345678",
      image: "data:image/jpeg;base64,AA=="
    }
  }, response);

  assert.equal(response.statusCode, 200);
  assert.equal(stored.householdId, householdId);
  assert.equal(stored.dateKey, "2026-08-31");
  assert.equal(stored.photoId, "photo-12345678");
  assert.equal(stored.originalMime, "image/jpeg");
  assert.equal(Buffer.isBuffer(stored.originalImage), true);
  assert.equal(stored.analysis.totalCalories, 320);
});

test("微信临时文件可以用二进制请求直接上传并识别", async () => {
  const householdId = "88888888-8888-4888-8888-888888888888";
  let standardizedInput = "";
  let stored;
  const database = {
    findHouseholdMembership: async () => ({ role: "owner" }),
    upsertHouseholdMealPhoto: async (value) => {
      stored = value;
      return { photo_id: value.photoId };
    }
  };
  const handler = createHandler(database, { requireUser: async () => ({ id: "user-8" }) }, {
    standardizeImage: async (image) => {
      standardizedInput = image;
      return "data:image/jpeg;base64,AA==";
    },
    analyzeMealPhoto: async () => ({
      totalCalories: 280,
      confidence: "medium",
      items: [{ label: "宫保鸡丁", calories: 280 }]
    })
  });
  const response = responseRecorder();

  await handler({
    method: "POST",
    headers: { "x-image-mime": "image/png" },
    query: {
      householdId,
      dateKey: "2026-09-02",
      photoId: "photo-binary01"
    },
    body: Buffer.from([0])
  }, response);

  assert.equal(response.statusCode, 200);
  assert.equal(standardizedInput, "data:image/png;base64,AA==");
  assert.equal(stored.photoId, "photo-binary01");
  assert.equal(stored.analysis.totalCalories, 280);
});

test("已登录家庭成员可恢复当天原图、识别结果和分享图", async () => {
  const householdId = "44444444-4444-4444-8444-444444444444";
  const database = {
    findHouseholdMembership: async () => ({ role: "owner" }),
    loadHouseholdMealPhoto: async () => ({
      photo_id: "photo-87654321",
      original_image: Buffer.from("original"),
      original_mime: "image/jpeg",
      analysis: { totalCalories: 500, confidence: "medium", items: [] },
      share_task_id: "task-87654321",
      share_status: "SUCCEEDED",
      share_image: Buffer.from("share"),
      share_mime: "image/jpeg",
      share_created_at: new Date("2026-08-31T04:00:00.000Z")
    })
  };
  const handler = createHandler(database, { requireUser: async () => ({ id: "user-4" }) });
  const response = responseRecorder();

  await handler({
    method: "POST",
    body: {
      action: "load",
      householdId,
      dateKey: "2026-08-31",
      photoId: "photo-87654321"
    }
  }, response);

  assert.equal(response.statusCode, 200);
  assert.match(response.body.image, /^data:image\/jpeg;base64,/);
  assert.match(response.body.shareImage, /^data:image\/jpeg;base64,/);
  assert.equal(response.body.shareStatus, "SUCCEEDED");
  assert.equal(response.body.remoteStored, true);
});

test("分享图任务编号和完成图片会写回当天照片记录", async () => {
  const householdId = "55555555-5555-4555-8555-555555555555";
  let savedShare;
  const analysis = {
    totalCalories: 260,
    confidence: "medium",
    items: [{ label: "玉米排骨汤", calories: 260, bbox: { x: 0.2, y: 0.2, width: 0.5, height: 0.5 } }]
  };
  const database = {
    findHouseholdMembership: async () => ({ role: "member" }),
    loadHouseholdMealPhoto: async () => ({
      photo_id: "photo-abcdefgh",
      original_image: Buffer.from("original"),
      original_mime: "image/jpeg",
      analysis
    }),
    saveHouseholdMealPhotoShare: async (value) => {
      savedShare = value;
    }
  };
  const handler = createHandler(database, { requireUser: async () => ({ id: "user-5" }) }, {
    getMealShareImageTask: async () => ({
      taskId: "task-abcdefgh",
      status: "SUCCEEDED",
      shareImage: "data:image/jpeg;base64,c2hhcmU="
    })
  });
  const response = responseRecorder();

  await handler({
    method: "POST",
    body: {
      householdId,
      dateKey: "2026-08-31",
      photoId: "photo-abcdefgh",
      includeShareImage: true,
      shareTaskId: "task-abcdefgh",
      analysis
    }
  }, response);

  assert.equal(response.statusCode, 200);
  assert.equal(savedShare.status, "SUCCEEDED");
  assert.equal(savedShare.shareMime, "image/jpeg");
  assert.equal(savedShare.shareImage.toString(), "share");
});

test("千问 VL 使用百炼北京兼容接口并规范化分析结果", async () => {
  const originalFetch = global.fetch;
  const originalKey = process.env.DASHSCOPE_API_KEY;
  const originalBaseUrl = process.env.DASHSCOPE_BASE_URL;
  process.env.DASHSCOPE_API_KEY = "test-dashscope-key";
  process.env.DASHSCOPE_BASE_URL = "https://example.maas.aliyuncs.com/";

  let request;
  global.fetch = async (url, options) => {
    request = { url, options, body: JSON.parse(options.body) };
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                totalCalories: 300,
                confidence: "high",
                notes: "按照片估算",
                items: [
                  {
                    label: "番茄炒蛋",
                    portion: "约1盘",
                    calorieReason: "含鸡蛋和炒制用油",
                    calories: 320,
                    confidence: "high",
                    bbox: { x: 0.1, y: 0.2, width: 0.5, height: 0.4 }
                  }
                ]
              })
            }
          }
        ]
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  };

  try {
    const analysis = await analyzeMealPhoto("data:image/jpeg;base64,AA==", ["番茄炒蛋"]);
    assert.equal(request.url, "https://example.maas.aliyuncs.com/compatible-mode/v1/chat/completions");
    assert.equal(request.body.model, "qwen3-vl-plus");
    assert.equal(request.body.response_format.type, "json_object");
    assert.equal(request.body.messages[0].content[1].image_url.url, "data:image/jpeg;base64,AA==");
    assert.doesNotMatch(request.body.messages[0].content[0].text, /今天菜单候选|番茄炒蛋/);
    assert.match(request.body.messages[0].content[0].text, /只依据照片中实际可见/);
    // The model's own total drifted from its items; the total shown is the items' sum.
    assert.equal(analysis.totalCalories, 320);
    assert.equal(analysis.items[0].label, "番茄炒蛋");
  } finally {
    global.fetch = originalFetch;
    restoreEnv("DASHSCOPE_API_KEY", originalKey);
    restoreEnv("DASHSCOPE_BASE_URL", originalBaseUrl);
  }
});

test("图片识别提示词不把既有菜单当作菜品答案", () => {
  const prompt = buildPrompt(["椒盐排条", "蚝油生菜"]);
  assert.doesNotMatch(prompt, /椒盐排条|蚝油生菜|菜单候选/);
  assert.match(prompt, /不要补全照片里看不到的菜/);
  assert.match(prompt, /描述性名称/);
});

test("分享图使用百炼异步任务接口创建", async () => {
  const originalFetch = global.fetch;
  const originalKey = process.env.DASHSCOPE_API_KEY;
  const originalBaseUrl = process.env.DASHSCOPE_BASE_URL;
  const originalImageModel = process.env.DASHSCOPE_IMAGE_MODEL;
  process.env.DASHSCOPE_API_KEY = "test-dashscope-key";
  process.env.DASHSCOPE_BASE_URL = "https://example.maas.aliyuncs.com";
  process.env.DASHSCOPE_IMAGE_MODEL = "qwen-image-3.0-pro";

  let generationRequest;
  global.fetch = async (url, options = {}) => {
    generationRequest = { url, options, body: JSON.parse(options.body) };
    return new Response(
      JSON.stringify({ output: { task_id: "0385dc79-5ff8-4d82-bcb6-123456789abc", task_status: "PENDING" } }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  };

  const analysis = {
    totalCalories: 468,
    items: [
      {
        label: "鱼香肉丝",
        calories: 468,
        portion: "约1盘",
        bbox: { x: 0.2, y: 0.25, width: 0.45, height: 0.35 }
      }
    ]
  };

  try {
    const result = await startMealShareImageTask("data:image/jpeg;base64,AA==", analysis);
    assert.equal(generationRequest.url, "https://example.maas.aliyuncs.com/api/v1/services/aigc/image-generation/generation");
    assert.equal(generationRequest.options.headers["x-dashscope-async"], "enable");
    assert.equal(generationRequest.body.model, "qwen-image-3.0");
    assert.equal(generationRequest.body.parameters.enable_thinking, false);
    assert.equal(generationRequest.body.input.messages[0].content[0].image, "data:image/jpeg;base64,AA==");
    assert.equal(generationRequest.body.parameters.size, "1024*1280");
    assert.equal(result.status, "PENDING");
    assert.equal(result.taskId, "0385dc79-5ff8-4d82-bcb6-123456789abc");
  } finally {
    global.fetch = originalFetch;
    restoreEnv("DASHSCOPE_API_KEY", originalKey);
    restoreEnv("DASHSCOPE_BASE_URL", originalBaseUrl);
    restoreEnv("DASHSCOPE_IMAGE_MODEL", originalImageModel);
  }
});

test("异步分享图完成后叠加精确热量文字并返回 JPEG", async () => {
  const originalFetch = global.fetch;
  const originalKey = process.env.DASHSCOPE_API_KEY;
  const originalBaseUrl = process.env.DASHSCOPE_BASE_URL;
  process.env.DASHSCOPE_API_KEY = "test-dashscope-key";
  process.env.DASHSCOPE_BASE_URL = "https://example.maas.aliyuncs.com";

  const generatedPng = await sharp({
    create: { width: 1024, height: 1280, channels: 3, background: "#d8d0bd" }
  })
    .png()
    .toBuffer();
  global.fetch = async (url) => {
    if (url.includes("/api/v1/tasks/")) {
      return new Response(
        JSON.stringify({
          output: {
            task_id: "0385dc79-5ff8-4d82-bcb6-123456789abc",
            task_status: "SUCCEEDED",
            choices: [{ message: { content: [{ image: "https://result.example/share.png" }] } }]
          }
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (url === "https://result.example/share.png") {
      return new Response(generatedPng, { status: 200, headers: { "content-type": "image/png" } });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  try {
    const result = await getMealShareImageTask("0385dc79-5ff8-4d82-bcb6-123456789abc", {
      totalCalories: 468,
      items: [{ label: "鱼香肉丝", calories: 468, bbox: { x: 0.2, y: 0.25, width: 0.45, height: 0.35 } }]
    });
    assert.equal(result.status, "SUCCEEDED");
    assert.match(result.shareImage, /^data:image\/jpeg;base64,/);
    const metadata = await sharp(Buffer.from(result.shareImage.split(",")[1], "base64")).metadata();
    assert.equal(metadata.format, "jpeg");
    assert.equal(metadata.width, 1024);
    assert.equal(metadata.height, 1280);
  } finally {
    global.fetch = originalFetch;
    restoreEnv("DASHSCOPE_API_KEY", originalKey);
    restoreEnv("DASHSCOPE_BASE_URL", originalBaseUrl);
  }
});

test("分享图照参考图做 ins 手账：每道菜一朵云写菜名、短评和热量", () => {
  const svg = buildShareOverlaySvg(
    {
      totalCalories: 680,
      subtitle: "开心+美味=超满足!",
      sideNote: "生活很苦 但美食很甜",
      items: [
        { label: "蒜蓉西兰花", comment: "清爽脆嫩😋", calories: 120, bbox: { x: 0.62, y: 0.3, width: 0.22, height: 0.2 } },
        { label: "红烧肉", comment: "酱香浓郁 一口入魂", calories: 560, bbox: { x: 0.15, y: 0.55, width: 0.3, height: 0.25 } }
      ]
    },
    plainTableClutter()
  );
  // A light table gets dark ink in a see-through cloud; white handwriting would vanish there.
  assert.equal(svg.match(/<g class="note on-light">/g).length, 2);
  assert.equal(svg.match(/class="cloud"/g).length, 2);
  assert.equal(svg.match(/<g class="arrow on-light">/g).length, 2);
  assert.match(svg, /class="pink"/);
  // Each dish's cloud carries its own small calorie figure.
  assert.equal(svg.match(/class="ink calories-small"/g).length, 2);
  // Text is drawn as glyph outlines, so the server's installed fonts never matter, and no NaN can cut it off.
  assert.doesNotMatch(svg, /<text|NaN|kcal|font-family/);
  assert.equal(shareLabel("滑蛋汤（含蛋花与少量青豆）"), "滑蛋汤");
});

test("深色照片用白字云朵，单道菜占满画面时仍标出菜名", () => {
  const dark = measureShareClutter(Buffer.alloc(1024 * 1280 * 3, 40), { width: 1024, height: 1280, channels: 3 });
  const svg = buildShareOverlaySvg(
    { totalCalories: 280, items: [{ label: "红烧肉", calories: 280, bbox: { x: 0.02, y: 0.05, width: 0.95, height: 0.9 } }] },
    dark
  );
  assert.match(svg, /<g class="note on-dark">/);
  assert.equal(svg.match(/class="cloud"/g).length, 1);
});

test("分享图是一张白色卡片：照片完整放在卡片上，标题和总热量写在下方留白", async () => {
  const analysis = {
    totalCalories: 580,
    subtitle: "家常味最抚凡人心",
    items: [{ label: "番茄炒蛋", comment: "酸甜下饭", calories: 580, bbox: { x: 0.3, y: 0.35, width: 0.4, height: 0.3 } }]
  };
  const cardSvg = buildShareCardSvg(analysis);
  assert.equal(cardSvg.match(/class="card-title"/g).length, 1);
  assert.equal(cardSvg.match(/class="card-calories"/g).length, 1);
  assert.doesNotMatch(cardSvg, /<text|NaN|font-family/);

  const photo = await sharp({ create: { width: 1024, height: 1280, channels: 3, background: "#204060" } }).jpeg().toBuffer();
  const card = await composeShareCard(photo, analysis);
  const { data, info } = await sharp(card).raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([info.width, info.height], [1024, 1280]);
  const pixel = (x, y) => Array.from(data.subarray((y * info.width + x) * info.channels, (y * info.width + x) * info.channels + 3));
  // The bottom margin is white card, and the photo itself still shows in the middle.
  assert.ok(pixel(20, 1260).every((value) => value > 235));
  assert.ok(pixel(512, 1000).every((value, index) => Math.abs(value - [0x20, 0x40, 0x60][index]) < 24));
});

test("特写照片也有小涂鸦和角落短句，占满画面的主菜和勺里的小份都标出来", () => {
  const dark = measureShareClutter(Buffer.alloc(1024 * 1280 * 3, 40), { width: 1024, height: 1280, channels: 3 });
  const svg = buildShareOverlaySvg(
    {
      totalCalories: 300,
      sideNote: "一碗温柔 满屋香气",
      items: [
        { label: "玉米排骨汤", comment: "清甜暖胃", calories: 240, bbox: { x: 0.02, y: 0.02, width: 0.96, height: 0.96 } },
        { label: "勺里的排骨", comment: "软烂入味", calories: 60, bbox: { x: 0.3, y: 0.35, width: 0.4, height: 0.3 } }
      ]
    },
    dark
  );
  assert.equal(svg.match(/class="cloud"/g).length, 2);
  assert.ok(svg.match(/class="doodle/g).length >= 4);
});

test("分享图云朵放在照片空白处，箭头指向菜品", async () => {
  const photo = await sharp({ create: { width: 1024, height: 1280, channels: 3, background: "#ECECE8" } })
    .composite([
      {
        input: await sharp({ create: { width: 520, height: 520, channels: 3, background: "#E0561F" } })
          .png()
          .toBuffer(),
        left: 252,
        top: 380
      }
    ])
    .raw()
    .toBuffer({ resolveWithObject: true });
  const svg = buildShareOverlaySvg(
    {
      totalCalories: 220,
      items: [{ label: "番茄浓汤", comment: "酸甜开胃！", calories: 220, bbox: { x: 0.2, y: 0.25, width: 0.6, height: 0.5 } }]
    },
    measureShareClutter(photo.data, photo.info)
  );
  const cloud = /class="cloud" d="([^"]+)"/.exec(svg)[1].match(/-?\d+(\.\d+)?/g).map(Number);
  const xs = cloud.filter((_, index) => index % 2 === 0);
  const ys = cloud.filter((_, index) => index % 2 === 1);
  const overlapsSoup = Math.max(...xs) > 252 && Math.min(...xs) < 772 && Math.max(...ys) > 380 && Math.min(...ys) < 900;
  assert.equal(overlapsSoup, false);
  const arrowEnd = /<g class="arrow on-(?:light|dark)"><path d="[^"]*, (\d+) (\d+)"/.exec(svg);
  const tipX = Number(arrowEnd[1]);
  const tipY = Number(arrowEnd[2]);
  assert.ok(tipX > 220 && tipX < 804 && tipY > 348 && tipY < 932, `arrow tip ${tipX},${tipY} should reach the soup edge`);
});

test("分享图提示词让模型只描盘子虚线轮廓，文字全部由程序叠加", () => {
  const prompt = buildShareImagePrompt({ totalCalories: 500, items: [] });
  assert.match(prompt, /不要生成任何文字、数字/);
  assert.match(prompt, /禁止全局偏黄、偏橙、偏棕/);
  assert.match(prompt, /盘子、碗或篮子描边/);
  assert.match(prompt, /白色虚线/);
  assert.match(prompt, /原图观感至少保留 95%/);
  assert.match(prompt, /不要在图中添加气泡框、箭头、标题/);
  assert.match(prompt, /保留原始食物/);
});

test("服务端会把上传图片统一转换为标准 JPEG", async () => {
  const png = await sharp({ create: { width: 24, height: 24, channels: 3, background: "#e6b354" } })
    .png()
    .toBuffer();
  const dataUrl = await standardizeImage(`data:image/jpeg;base64,${png.toString("base64")}`);
  assert.match(dataUrl, /^data:image\/jpeg;base64,/);
  const metadata = await sharp(Buffer.from(dataUrl.split(",")[1], "base64")).metadata();
  assert.equal(metadata.format, "jpeg");
});

test("百炼响应可兼容 JSON 代码块且缺少密钥时给出明确错误", () => {
  assert.deepEqual(parseJsonText("```json\n{\"totalCalories\":120}\n```"), { totalCalories: 120 });
  const originalKey = process.env.DASHSCOPE_API_KEY;
  delete process.env.DASHSCOPE_API_KEY;
  try {
    assert.throws(() => dashscopeConfig(), /阿里云百炼 API Key 未配置/);
  } finally {
    restoreEnv("DASHSCOPE_API_KEY", originalKey);
  }
});

function restoreEnv(name, value) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function responseRecorder() {
  return {
    headers: {},
    statusCode: 200,
    body: null,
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

function plainTableClutter() {
  return measureShareClutter(Buffer.alloc(1024 * 1280 * 3, 236), { width: 1024, height: 1280, channels: 3 });
}

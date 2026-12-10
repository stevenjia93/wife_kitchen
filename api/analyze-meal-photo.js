const MAX_BODY_CHARS = 3_000_000;
const MAX_IMAGE_CHARS = 2_500_000;
const MAX_BINARY_IMAGE_BYTES = 12 * 1024 * 1024;
const DEFAULT_DASHSCOPE_BASE_URL = "https://dashscope.aliyuncs.com";
const DEFAULT_VISION_MODEL = "qwen3-vl-plus";
const DEFAULT_IMAGE_MODEL = "qwen-image-3.0";
const SHARE_IMAGE_WIDTH = 1024;
const SHARE_IMAGE_HEIGHT = 1280;
const SHARE_CLUTTER_CELL = 16;
const SHARE_FOOD_CLUTTER = 0.35;
// Mean luminance (0–1) above which white handwriting stops reading, so clouds get a darker see-through fill.
const SHARE_LIGHT_BACKGROUND = 0.62;
const SHARE_TITLES = ["今日份美食记录", "美食分享", "今天也好好吃饭", "干饭日记"];
// Where the decorated photo sits on the white card; it keeps the photo's 4:5 shape and leaves a wider bottom margin for the title.
const SHARE_PHOTO = { left: 72, top: 36, width: 880, height: 1100 };
const fs = require("fs");
const defaultDatabase = require("../server/database");
const defaultAuth = require("../server/auth");

let shareFont = null;

function createHandler(database = defaultDatabase, auth = defaultAuth, services = {}) {
  const analyzePhoto = services.analyzeMealPhoto || analyzeMealPhoto;
  const standardizePhoto = services.standardizeImage || standardizeImage;
  const startShareTask = services.startMealShareImageTask || startMealShareImageTask;
  const getShareTask = services.getMealShareImageTask || getMealShareImageTask;

  return async function handler(req, res) {
    res.setHeader("Cache-Control", "no-store");
    if (req.method === "OPTIONS") {
      res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
      res.status(204).end();
      return;
    }

    if (req.method !== "POST") {
      res.status(405).json({ error: "Method not allowed" });
      return;
    }

    try {
      const body = await readPhotoBody(req);
      const user = await auth.requireUser(req, database);
      const householdId = normalizeHouseholdId(body.householdId);
      const membership = await database.findHouseholdMembership(user.id, householdId);
      if (!membership) throw httpError("你不是这个家庭的成员", 403);
      const dateKey = body.dateKey ? normalizeDateKey(body.dateKey) : "";
      const photoId = body.photoId ? normalizePhotoId(body.photoId) : "";
      if (body.action === "load") {
        requirePhotoReference(dateKey, photoId);
        const storedPhoto = await database.loadHouseholdMealPhoto({ householdId, dateKey, photoId });
        if (!storedPhoto) throw httpError("没有找到当天的照片记录", 404);
        res.status(200).json(serializeStoredPhoto(storedPhoto));
        return;
      }
      if (body.action === "delete") {
        requirePhotoReference(dateKey, photoId);
        await database.deleteHouseholdMealPhoto({ householdId, dateKey, photoId });
        res.status(200).json({ deleted: true, photoId });
        return;
      }
      const includeShareImage = Boolean(body.includeShareImage);
      let storedPhoto = null;
      if (includeShareImage && dateKey && photoId && database.loadHouseholdMealPhoto) {
        storedPhoto = await database.loadHouseholdMealPhoto({ householdId, dateKey, photoId });
      }
      const suppliedAnalysis = includeShareImage
        ? normalizeAnalysis(body.analysis || storedPhoto?.analysis)
        : null;
      if (includeShareImage && body.shareTaskId) {
        if (!suppliedAnalysis?.items?.length) throw httpError("分享图缺少热量分析结果", 400);
        const shareResult = await getShareTask(body.shareTaskId, suppliedAnalysis);
        if (dateKey && photoId && database.saveHouseholdMealPhotoShare) {
          await persistShareResult(database, {
            householdId,
            dateKey,
            photoId,
            shareResult
          });
        }
        res.status(200).json({
          analysis: suppliedAnalysis,
          shareImage: shareResult.shareImage,
          shareTaskId: shareResult.taskId,
          shareStatus: shareResult.status
        });
        return;
      }

      const storedImage = storedPhoto ? storedPhotoToDataUrl(storedPhoto, "original") : "";
      const suppliedImage = body.image || storedImage;
      const image = body.binaryUpload
        ? normalizeImage(await standardizePhoto(suppliedImage))
        : await standardizePhoto(normalizeImage(suppliedImage));
      const targetNames = normalizeTargetNames(body.targetNames);
      let analysis = suppliedAnalysis;
      if (!analysis?.items?.length) {
        if (dateKey && photoId && database.upsertHouseholdMealPhoto) {
          const original = dataImageParts(image);
          await database.upsertHouseholdMealPhoto({
            householdId,
            dateKey,
            photoId,
            originalImage: original.buffer,
            originalMime: original.mime,
            analysis: null
          });
        }
        analysis = await analyzePhoto(image, targetNames);
        if (dateKey && photoId && database.upsertHouseholdMealPhoto) {
          const original = dataImageParts(image);
          await database.upsertHouseholdMealPhoto({
            householdId,
            dateKey,
            photoId,
            originalImage: original.buffer,
            originalMime: original.mime,
            analysis
          });
        }
      }
      if (includeShareImage) {
        try {
          const shareResult = await startShareTask(image, analysis);
          if (dateKey && photoId && database.updateHouseholdMealPhotoShareTask) {
            await database.updateHouseholdMealPhotoShareTask({
              householdId,
              dateKey,
              photoId,
              taskId: shareResult.taskId,
              status: shareResult.status
            });
          }
          res.status(200).json({
            analysis,
            shareImage: "",
            shareTaskId: shareResult.taskId,
            shareStatus: shareResult.status
          });
        } catch (error) {
          console.error("Meal share task creation failed", error.message || error);
          res.status(200).json({
            analysis,
            shareImage: "",
            shareTaskId: "",
            shareStatus: "FAILED",
            shareError: error.message || "分享图生成失败"
          });
        }
        return;
      }
      res.status(200).json({ analysis, shareImage: "" });
    } catch (error) {
      res.status(error.statusCode || 400).json({ error: error.message || "热量估算失败" });
    }
  };
}

async function analyzeMealPhoto(image, targetNames = []) {
  const { apiKey, baseUrl } = dashscopeConfig();

  const response = await fetch(`${baseUrl}/compatible-mode/v1/chat/completions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json"
    },
    signal: AbortSignal.timeout(timeoutMs("DASHSCOPE_VISION_TIMEOUT_MS", 60_000)),
    body: JSON.stringify({
      model: process.env.DASHSCOPE_VISION_MODEL || DEFAULT_VISION_MODEL,
      messages: [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: buildPrompt(targetNames)
            },
            {
              type: "image_url",
              image_url: { url: image }
            }
          ]
        }
      ],
      response_format: { type: "json_object" },
      max_completion_tokens: 2200
    })
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw httpError(payload.error?.message || payload.message || "千问 VL 图片分析失败", response.status || 502);
  }

  const text = extractChatText(payload);
  const parsed = parseJsonText(text);
  return normalizeAnalysis(parsed);
}

function buildPrompt() {
  return `
你是家庭饭菜照片的营养估算助手。请观察图片里的每一盘/每碗主要食物，输出热量估算和标注框。

要求：
1. 只依据照片中实际可见的食材、颜色、形态和做法识别菜品；不要参考、猜测或套用用户菜单，也不要补全照片里看不到的菜。
2. 每个主要食物单独作为一个 item，不要把餐具、饮料、餐桌背景算进去；同一盘菜不要重复计算。
3. 菜名不确定时，使用贴合画面的描述性名称（例如“蒜蓉西兰花”“清炒豆芽”），并降低 confidence，不能为了给出熟悉菜名而臆测。
4. 区分相似菜时优先依据可见主料、配菜、汤汁和烹饪形态；看不清的细节不要写进名称或热量依据。
5. bbox 使用 0 到 1 的归一化坐标，x/y 为左上角，width/height 为宽高。
6. calories 是这一盘可见食物的大致千卡估算；先按可见份量、主料和烹饪用油分别估算，再给出整数；totalCalories 是所有 item calories 的合计。
7. confidence 只能是 low、medium、high。照片看不清、遮挡或份量不确定时用 low 或 medium。
8. portion 写你估算的可见份量，比如“约 1 碗”“约 180g”“2 块”。
9. calorieReason 用 24 个中文字符以内说明热量判断依据，比如“鸡蛋约3个并含炒制用油”。
10. notes 简短提醒这是视觉估算，不是精确营养数据。
11. comment 是给这道菜写的一句 ins 手账短评，6 到 10 个中文字符，贴合画面里看得到的颜色、口感或做法，可以带“！”或“~”，比如“酸辣开胃！超满足~”“酱香浓郁 一口入魂”。
12. subtitle 是整顿饭的一句俏皮副标题，6 到 10 个字符，比如“开心+美味=超满足!”；sideNote 是一句温柔的小感慨，8 到 12 个中文字符，中间用一个空格分成两小句，比如“生活很苦 但美食很甜”。comment、subtitle、sideNote 都不要 emoji，不要写热量数字。
13. 只输出一个 JSON 对象，不要输出 Markdown 或解释文字。JSON 必须严格符合以下字段：
{"totalCalories":整数,"confidence":"low|medium|high","notes":"字符串","subtitle":"字符串","sideNote":"字符串","items":[{"label":"字符串","comment":"字符串","portion":"字符串","calorieReason":"字符串","calories":整数,"confidence":"low|medium|high","bbox":{"x":0到1,"y":0到1,"width":0到1,"height":0到1}}]}
`.trim();
}

function normalizeAnalysis(value = {}) {
  const items = Array.isArray(value.items)
    ? value.items
        .map((item) => ({
          label: cleanText(item.label).slice(0, 24) || "食物",
          comment: cleanText(item.comment).slice(0, 16),
          portion: cleanText(item.portion).slice(0, 24) || "可见份量",
          calorieReason: cleanText(item.calorieReason).slice(0, 32) || "按照片估算",
          calories: clampInt(item.calories, 0, 2500),
          confidence: normalizeConfidence(item.confidence),
          bbox: normalizeBox(item.bbox)
        }))
        .filter((item) => item.bbox.width > 0.02 && item.bbox.height > 0.02)
    : [];
  const total = items.reduce((sum, item) => sum + item.calories, 0);
  return {
    // The model's own total can drift from its items; the card, its item list and the share image must agree.
    totalCalories: clampInt(items.length ? total : value.totalCalories, 0, 6000),
    confidence: normalizeConfidence(value.confidence),
    notes: cleanText(value.notes).slice(0, 120) || "根据照片做粗略估算，实际热量会受份量和做法影响。",
    subtitle: cleanText(value.subtitle).slice(0, 16),
    sideNote: cleanText(value.sideNote).slice(0, 16),
    items
  };
}

async function startMealShareImageTask(image, analysis) {
  const { apiKey, baseUrl } = dashscopeConfig();
  const response = await fetch(`${baseUrl}/api/v1/services/aigc/image-generation/generation`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
      "x-dashscope-async": "enable"
    },
    signal: AbortSignal.timeout(timeoutMs("DASHSCOPE_TASK_TIMEOUT_MS", 30_000)),
    body: JSON.stringify(buildShareImageRequest(image, analysis))
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw httpError(payload.message || payload.error?.message || "阿里云分享图任务创建失败", response.status || 502);
  }
  const taskId = normalizeShareTaskId(payload.output?.task_id);
  return { taskId, status: normalizeShareTaskStatus(payload.output?.task_status) };
}

async function getMealShareImageTask(taskIdValue, analysis) {
  const { apiKey, baseUrl } = dashscopeConfig();
  const taskId = normalizeShareTaskId(taskIdValue);
  const response = await fetch(`${baseUrl}/api/v1/tasks/${encodeURIComponent(taskId)}`, {
    headers: { authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(timeoutMs("DASHSCOPE_TASK_TIMEOUT_MS", 30_000))
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw httpError(payload.message || payload.output?.message || "分享图任务查询失败", response.status || 502);
  }

  const status = normalizeShareTaskStatus(payload.output?.task_status);
  if (["PENDING", "RUNNING"].includes(status)) return { taskId, status, shareImage: "" };
  if (status !== "SUCCEEDED") {
    throw httpError(payload.output?.message || payload.message || "阿里云分享图生成失败", 502);
  }

  const imageUrl = payload.output?.choices?.[0]?.message?.content?.find((item) => item.image)?.image || "";
  if (!imageUrl) throw httpError("阿里云没有返回分享图", 502);

  const imageResponse = await fetch(imageUrl, {
    signal: AbortSignal.timeout(timeoutMs("DASHSCOPE_DOWNLOAD_TIMEOUT_MS", 30_000))
  });
  if (!imageResponse.ok) throw httpError("分享图下载失败", 502);
  const generatedImage = Buffer.from(await imageResponse.arrayBuffer());
  const finalImage = await composeShareCard(generatedImage, analysis);
  return {
    taskId,
    status,
    shareImage: `data:image/jpeg;base64,${finalImage.toString("base64")}`
  };
}

function buildShareImageRequest(image, analysis) {
  return {
    model: resolveShareImageModel(),
    input: {
      messages: [
        {
          role: "user",
          content: [{ image }, { text: buildShareImagePrompt(analysis) }]
        }
      ]
    },
    parameters: {
      prompt_extend: true,
      prompt_extend_mode: "direct",
      enable_thinking: false,
      n: 1,
      size: process.env.DASHSCOPE_IMAGE_SIZE || `${SHARE_IMAGE_WIDTH}*${SHARE_IMAGE_HEIGHT}`,
      negative_prompt:
        "乱码，错误汉字，错误数字，二维码，水印，品牌标志，新增菜品，替换食物，卡通插画，塑料质感，过度磨皮，机器视觉检测框，粗大闭合圆圈，跨越多个物体的套圈，气泡框，箭头，标题，过密线条，遮挡食物的标签框，环绕全图的边框，黄色滤镜，棕色滤镜，复古滤镜，暗角，压暗照片，过度饱和，改变食物颜色，模糊，低清晰度",
      watermark: false
    }
  };
}

function resolveShareImageModel() {
  const configured = String(process.env.DASHSCOPE_IMAGE_MODEL || "").trim();
  // qwen-image-3.0-pro was the previous production default. Preserve custom
  // models, but move that legacy value to the faster standard model.
  if (!configured || configured === "qwen-image-3.0-pro") return DEFAULT_IMAGE_MODEL;
  return configured;
}

function buildShareImagePrompt(analysis) {
  const itemLines = (analysis.items || [])
    .slice(0, 4)
    .map((item, index) => `${index + 1}. ${item.label}，位置：${boxPositionText(item.bbox)}`)
    .join("\n");

  return `
把这张餐桌照片精修成竖版 4:5、可以直接发小红书的高质量自然手绘美食日记。它首先必须仍然是一张真实、清晰的手机美食照片：保留原始食物，原图中的餐具、桌面、人物和主要构图都保持不变，不替换菜品，不新增不存在的食物，不把照片变成插画。

视觉要求：
1. 原图观感至少保留 95%。严格保留自然白平衡、曝光、真实食物颜色和人物肤色，只允许非常轻微的提亮、降噪和锐化。禁止全局偏黄、偏橙、偏棕、偏绿、复古胶片、暗角、压暗或高饱和滤镜。
2. 首要任务是给 3 到 4 个最主要、边缘清楚的盘子、碗或篮子描边：紧贴餐具真实外边缘的外侧，用视觉上约 2–3 像素的白色细笔画一圈白色虚线，像 ins 手账里的剪贴虚线；再在边缘一两处补一小段白色实线弧。线条像白色签字笔手画，随性、略不均匀。
3. 参考精致的 ins 美食手账：线条必须贴着盘沿、碗沿或食物边缘，不能在空白处凭空画圆。禁止用粗大的闭合圆圈、椭圆或矩形把菜品套住，禁止一个轮廓跨越多个盘子，禁止密集交叉线和满屏检测框。
4. 不要在图中添加气泡框、箭头、标题或任何文字；这些内容稍后由程序准确叠加。只在食物旁的空白处加入极少量白色小闪光或表示香气的三短线；爱心、笑脸等小涂鸦稍后由程序添加。
5. 保持整张照片通透完整，不要添加环绕全图的大相框或双层边框，不要制作顶部或底部的大色块、大白卡、深色信息面板或大面积半透明色块。
6. 构图要像真实照片上用细白笔做的轻量手账，而不是在每道菜外画粗圈；画面至少保留 65% 完全没有涂画的区域。
7. 图中不要生成任何文字、数字、单位、二维码、水印或品牌标志；准确的标题、菜名和短评稍后由程序叠加。
8. 手绘线不能改变食物数量、种类、份量和形状。输出必须高清、线条干净、食物细节清晰，最终效果像用白色笔直接在真实照片上做精致的 ins 日系手账记录，而不是营养报告、机器检测图或商业海报。

画面内容参考（仅用于构图，不得渲染成文字）：总计约 ${analysis.totalCalories} kcal；${itemLines || "一份家庭餐"}。
`.trim();
}

function boxPositionText(box = {}) {
  const x = clampNumber(box.x + box.width / 2, 0, 1);
  const y = clampNumber(box.y + box.height / 2, 0, 1);
  const horizontal = x < 0.34 ? "左侧" : x > 0.66 ? "右侧" : "中间";
  const vertical = y < 0.34 ? "上方" : y > 0.66 ? "下方" : "中部";
  return `${vertical}${horizontal}`;
}

async function composeShareCard(imageBuffer, analysis) {
  const sharp = require("sharp");
  const { data, info } = await sharp(imageBuffer)
    .rotate()
    .resize(SHARE_IMAGE_WIDTH, SHARE_IMAGE_HEIGHT, { fit: "cover" })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const svg = buildShareOverlaySvg(analysis, measureShareClutter(data, info));
  // sharp composites after resizing, so the full-size overlay is flattened first and the photo shrunk in a second pass.
  const decorated = await sharp(data, { raw: info }).composite([{ input: Buffer.from(svg) }]).png().toBuffer();
  const photoMask = `<svg width="${SHARE_PHOTO.width}" height="${SHARE_PHOTO.height}"><rect width="${SHARE_PHOTO.width}" height="${SHARE_PHOTO.height}" rx="14"/></svg>`;
  const photo = await sharp(decorated)
    .resize(SHARE_PHOTO.width, SHARE_PHOTO.height)
    .composite([{ input: Buffer.from(photoMask), blend: "dest-in" }])
    .png()
    .toBuffer();
  return sharp(Buffer.from(buildShareCardSvg(analysis)))
    .composite([
      { input: photo, top: SHARE_PHOTO.top, left: SHARE_PHOTO.left },
      { input: Buffer.from(SHARE_TAPE_SVG), top: 0, left: 0 }
    ])
    .flatten({ background: "#FAF8F5" })
    .jpeg({ quality: 92, chromaSubsampling: "4:4:4" })
    .toBuffer();
}

/**
 * The white card behind the photo, like an instant print: a soft shadow under the photo,
 * and in the bottom margin a handwritten title and subtitle on the left and the meal's calories on a pink wave on the right.
 */
function buildShareCardSvg(analysis) {
  const random = seededRandom((analysis.items || []).map((item) => item.label).join("|") || "meal");
  const title = SHARE_TITLES[Math.floor(random() * SHARE_TITLES.length)];
  const subtitle = handwritingText(analysis.subtitle);
  const calories = Math.round(Number(analysis.totalCalories) || 0);
  const caloriesText = calories > 0 ? `约 ${calories} 千卡` : "";
  const left = SHARE_PHOTO.left + 4;
  const right = SHARE_PHOTO.left + SHARE_PHOTO.width - 4;
  const bandTop = SHARE_PHOTO.top + SHARE_PHOTO.height;
  const titleWidth = handwritingWidth(title, 40);
  const titleBaseline = bandTop + (subtitle ? 58 : 82);
  const caloriesWidth = caloriesText ? handwritingWidth(caloriesText, 46) : 0;
  const caloriesBaseline = bandTop + 74;
  return `<svg width="${SHARE_IMAGE_WIDTH}" height="${SHARE_IMAGE_HEIGHT}" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <filter id="card-shadow" x="-10%" y="-10%" width="120%" height="120%"><feDropShadow dx="0" dy="6" stdDeviation="10" flood-color="#5A4038" flood-opacity="0.18"/></filter>
    </defs>
    <rect width="${SHARE_IMAGE_WIDTH}" height="${SHARE_IMAGE_HEIGHT}" fill="#FAF8F5"/>
    <rect x="${SHARE_PHOTO.left}" y="${SHARE_PHOTO.top}" width="${SHARE_PHOTO.width}" height="${SHARE_PHOTO.height}" rx="14" fill="#FFFFFF" filter="url(#card-shadow)"/>
    <path class="card-title" fill="#3B2B2B" d="${handwritingPath(title, left + titleWidth / 2, titleBaseline, 40)}"/>
    <path fill="none" stroke="#F07FA6" stroke-width="3" stroke-linejoin="round" d="${heartPath(left + titleWidth + 22, titleBaseline - 30, 10)}"/>
    ${subtitle ? `<path fill="#7A6A64" d="${handwritingPath(subtitle, left + handwritingWidth(subtitle, 24) / 2, titleBaseline + 42, 24)}"/>` : ""}
    ${caloriesText ? `<path class="card-calories" fill="#3B2B2B" d="${handwritingPath(caloriesText, right - caloriesWidth / 2, caloriesBaseline, 46)}"/>
    <path fill="none" stroke="#F07FA6" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round" d="${wavePath(right - caloriesWidth, caloriesBaseline + 18, caloriesWidth, 9)}"/>` : ""}
  </svg>`;
}

// A strip of pink washi tape holding the photo to the card at its top edge.
const SHARE_TAPE_SVG = `<svg width="${SHARE_IMAGE_WIDTH}" height="${SHARE_IMAGE_HEIGHT}" xmlns="http://www.w3.org/2000/svg">
  <path transform="rotate(-4 ${SHARE_IMAGE_WIDTH / 2} ${SHARE_PHOTO.top})" fill="#F5B8CB" fill-opacity="0.78"
    d="M ${SHARE_IMAGE_WIDTH / 2 - 100} ${SHARE_PHOTO.top - 22} l 200 0 l -6 11 l 6 11 l -6 11 l 6 11 l -200 0 l 6 -11 l -6 -11 l 6 -11 Z"/>
</svg>`;

/**
 * Draws an ins-style food diary on the real photo, after the reference the
 * user picked: a see-through scalloped cloud per dish holding its name, a short
 * comment and its calories, a curved hand-drawn arrow to the dish, a small side
 * note and a few doodles in the blank space. The title sits on the card around
 * the photo (buildShareCardSvg), not on the photo.
 * All text is drawn as Xiaolai glyph outlines, so it never depends on the
 * fonts installed on the server.
 */
function buildShareOverlaySvg(analysis, clutter) {
  const allItems = analysis.items || [];
  const boxes = allItems.map((item) => normalizeBox(item.bbox));
  // A frame-filling box around two or more other items is the whole table; a frame-filling dish with a spoon in it stays.
  const items = allItems
    .filter((item, index) => !(isFrameFilling(boxes[index]) && boxes.filter((other, otherIndex) => otherIndex !== index && boxHoldsCenter(boxes[index], other)).length >= 2))
    .slice(0, 4)
    .sort((a, b) => normalizeBox(a.bbox).y - normalizeBox(b.bbox).y);
  const foodRects = items.map((item) => boxToRect(normalizeBox(item.bbox)));
  // A close-up leaves no table outside its dish, so doodles avoid only the smaller dishes and lean on the clutter score.
  const doodleBlockedRects = items.filter((item) => !isFrameFilling(normalizeBox(item.bbox))).map((item) => boxToRect(normalizeBox(item.bbox)));
  const random = seededRandom(items.map((item) => item.label).join("|") || "meal");
  const takenRects = [];

  const notes = items
    .map((item, index) => {
      const note = shareNoteLayout(item);
      const spot = placeShareBubble({ halfWidth: note.halfWidth, halfHeight: note.halfHeight, food: foodRects[index], foodRects, takenRects, clutter });
      takenRects.push(expandRect(spot.rect, 14));
      return { note, spot, tone: shareTone(clutter, spot.rect), food: foodRects[index], bend: index % 2 === 0 ? 1 : -1 };
    })
    .map(({ note, spot, tone, food, bend }) => {
      const arrow = shareArrowPath({ bubbleCenterX: spot.centerX, bubbleCenterY: spot.centerY, halfWidth: note.halfWidth, halfHeight: note.halfHeight, food, clutter, bend });
      return `
        <g class="arrow ${tone}">${arrow}</g>
        <g class="note ${tone}">
          <path class="cloud" d="${cloudPath(spot.centerX, spot.centerY, note.halfWidth, note.halfHeight, random)}"/>
          ${noteText(note, spot.centerX, spot.centerY)}
        </g>`;
    })
    .join("");

  const sideNote = shareSideNote(handwritingText(analysis.sideNote), doodleBlockedRects, takenRects, clutter);
  const doodles = shareDoodles(doodleBlockedRects, takenRects, clutter, random);

  return `<svg width="${SHARE_IMAGE_WIDTH}" height="${SHARE_IMAGE_HEIGHT}" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <filter id="soft-shadow" x="-20%" y="-20%" width="140%" height="140%"><feDropShadow dx="0" dy="1.5" stdDeviation="2" flood-color="#000000" flood-opacity="0.35"/></filter>
    </defs>
    <style>
      .ink{fill:#FFFFFF;stroke:#FFFFFF;stroke-width:1.2px;stroke-linejoin:round;filter:url(#soft-shadow)}
      .line,.arrow path{fill:none;stroke:#FFFFFF;stroke-width:3px;stroke-linecap:round;stroke-linejoin:round;filter:url(#soft-shadow)}
      .cloud{fill:#1E1616;fill-opacity:0.12;stroke:#FFFFFF;stroke-width:3px;stroke-linejoin:round;filter:url(#soft-shadow)}
      .pink{fill:none;stroke:#FF8FB8;stroke-width:3.5px;stroke-linecap:round;stroke-linejoin:round;filter:url(#soft-shadow)}
      .on-light .ink{fill:#3B2B2B;stroke:#FFFFFF;stroke-width:5px;paint-order:stroke;filter:none}
      .on-light .line,.arrow.on-light path{stroke:#4A3A3A;filter:none}
      .on-light .cloud{fill:#FFFFFF;fill-opacity:0.12;stroke:#4A3A3A;filter:none}
      .on-light .pink{stroke:#F07FA6;filter:none}
      .doodle.on-light .line{stroke:#F07FA6}
      .doodle.on-light .ink{fill:#F07FA6}
    </style>
    ${notes}
    ${sideNote}
    ${doodles}
  </svg>`;
}

/** Line breaks and the cloud size for one dish: its name in big handwriting, then its comment. */
function shareNoteLayout(item) {
  const nameLines = wrapNoteText(shareLabel(item.label), 6);
  const commentLines = wrapNoteText(handwritingText(item.comment), 8);
  const calories = dishCaloriesOf(item);
  const caloriesText = calories > 0 ? `约 ${calories} 千卡` : "";
  const widths = [
    ...nameLines.map((line) => handwritingWidth(line, 40)),
    ...commentLines.map((line) => handwritingWidth(line, 26) + 30),
    caloriesText ? handwritingWidth(caloriesText, 22) : 0
  ];
  const textHeight = nameLines.length * 46 + commentLines.length * 32 + (caloriesText ? 30 : 0);
  return {
    nameLines,
    commentLines,
    caloriesText,
    textHeight,
    halfWidth: Math.max(...widths) / 2 + 40,
    halfHeight: textHeight / 2 + 34
  };
}

function noteText(note, centerX, centerY) {
  const top = centerY - note.textHeight / 2;
  const names = note.nameLines.map((line, index) => `<path class="ink" d="${handwritingPath(line, centerX, top + 38 + index * 46, 40)}"/>`);
  const commentTop = top + note.nameLines.length * 46;
  const comments = note.commentLines.map((line, index) => `<path class="ink" d="${handwritingPath(line, centerX - 12, commentTop + 26 + index * 32, 26)}"/>`);
  const lastLine = note.commentLines[note.commentLines.length - 1];
  const heart = lastLine
    ? `<path class="pink" d="${heartPath(centerX - 12 + handwritingWidth(lastLine, 26) / 2 + 16, commentTop + 16 + (note.commentLines.length - 1) * 32, 9)}"/>`
    : "";
  const caloriesTop = commentTop + note.commentLines.length * 32;
  const calories = note.caloriesText
    ? `<path class="ink calories-small" d="${handwritingPath(note.caloriesText, centerX, caloriesTop + 26, 22)}"/>`
    : "";
  return [...names, ...comments, heart, calories].join("");
}

function dishCaloriesOf(item) {
  return Math.max(0, Math.round(Number(item.calories) || 0));
}

/** A small two-line thought placed in the emptiest blank space left, with a smiley beside it. */
function shareSideNote(text, foodRects, takenRects, clutter) {
  if (!text) return "";
  const lines = wrapNoteText(text, 7);
  const halfWidth = Math.max(...lines.map((line) => handwritingWidth(line, 28))) / 2 + 30;
  const halfHeight = lines.length * 17 + 8;
  const spot = emptiestSpot({ halfWidth, halfHeight, step: 16, foodRects, takenRects, clutter });
  if (!spot) return "";
  takenRects.push(expandRect(spot.rect, 10));
  const top = spot.centerY - halfHeight + 8;
  const textSvg = lines.map((line, index) => `<path class="ink" d="${handwritingPath(line, spot.centerX - 14, top + 26 + index * 34, 28)}"/>`).join("");
  const smileX = spot.centerX + halfWidth - 18;
  const smileY = spot.centerY + halfHeight - 16;
  return `<g class="doodle ${shareTone(clutter, spot.rect)}">${textSvg}<path class="line" d="${smileyPath(smileX, smileY, 12)}"/></g>`;
}

/** Hearts, sparkles, a smiley and a "yum~" scattered over blank table, never on food or notes. */
function shareDoodles(foodRects, takenRects, clutter, random) {
  const kinds = ["heart", "sparkles", "yum", "sparkle", "heart", "smile"];
  const placed = [];
  return kinds
    .map((kind) => {
      const halfWidth = kind === "yum" ? 56 : 30;
      const spot = emptiestSpot({ halfWidth, halfHeight: 30, step: 32, foodRects, takenRects: [...takenRects, ...placed], clutter });
      if (!spot) return "";
      placed.push(expandRect(spot.rect, 110));
      const { centerX: x, centerY: y } = spot;
      const tone = shareTone(clutter, spot.rect);
      const tilt = Math.round((random() - 0.5) * 24);
      const shape = {
        heart: `<path class="line" d="${heartPath(x, y - 8, 15)}"/>`,
        sparkle: `<path class="line" d="${sparklePath(x, y, 16)}"/>`,
        sparkles: `<path class="line" d="${sparklePath(x - 8, y + 4, 14)}"/><path class="line" d="${sparklePath(x + 18, y - 16, 7)}"/><circle class="ink" cx="${x + 20}" cy="${y + 14}" r="3"/>`,
        smile: `<path class="line" d="${smileyPath(x, y, 18)}"/>`,
        yum: `<path class="ink" d="${handwritingPath("yum~", x, y + 12, 36)}"/>`
      }[kind];
      return `<g class="doodle ${tone}" transform="rotate(${tilt} ${x} ${y})">${shape}</g>`;
    })
    .join("");
}

/** The lowest-clutter spot of this size that touches no blocked rect, or null when none fits; a close-up gets its quietest patch of food. */
function emptiestSpot({ halfWidth, halfHeight, step, foodRects, takenRects, clutter }) {
  let best = null;
  for (let centerY = halfHeight + 24; centerY <= SHARE_IMAGE_HEIGHT - halfHeight - 24; centerY += step) {
    for (let centerX = halfWidth + 24; centerX <= SHARE_IMAGE_WIDTH - halfWidth - 24; centerX += step) {
      const rect = { left: centerX - halfWidth, top: centerY - halfHeight, right: centerX + halfWidth, bottom: centerY + halfHeight };
      if ([...foodRects, ...takenRects].some((blocked) => rectOverlapArea(rect, blocked) > 0)) continue;
      const score = meanClutter(clutter, rect);
      if (!best || score < best.score) best = { centerX, centerY, rect, score };
    }
  }
  return best;
}

/** "on-light" where the photo behind a note is bright enough to swallow white text, so its cloud gets a darker see-through fill. */
function shareTone(clutter, rect) {
  return meanCells(clutter, clutter.brightness, rect) > SHARE_LIGHT_BACKGROUND ? "on-light" : "on-dark";
}

/** Splits at the comment's own space when it has one, else every `perLine` characters, at most two lines. */
function wrapNoteText(text, perLine) {
  if (!text) return [];
  const parts = text.replace(/([！!，,。？?、；;])(?=\S)/g, "$1 ").split(" ").filter(Boolean);
  if (parts.length <= 2 && parts.every((part) => Array.from(part).length <= perLine + 1)) return parts;
  const chars = Array.from(text.replace(/ /g, ""));
  const lineLength = Math.min(perLine, Math.ceil(chars.length / 2));
  return chars.reduce((all, char) => {
    const last = all[all.length - 1];
    if (last !== undefined && (Array.from(last).length < lineLength || /[！!~，,。？?、]/.test(char))) all[all.length - 1] = last + char;
    else all.push(char);
    return all;
  }, []).slice(0, 2);
}

/** Keeps only characters the handwriting font has, so a stray emoji never draws as a box. */
function handwritingText(value) {
  const font = handwritingFont();
  return Array.from(cleanText(value))
    .filter((char) => char === " " || font.charToGlyphIndex(char) > 0)
    .join("")
    .trim()
    .slice(0, 16);
}

function handwritingFont() {
  if (!shareFont) {
    const opentype = require("opentype.js");
    const file = fs.readFileSync(require.resolve("@fontpkg/xiaolai-sc/XiaolaiSC-Regular.ttf"));
    shareFont = opentype.parse(file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength), { lowMemory: true });
  }
  return shareFont;
}

function handwritingWidth(text, size) {
  return handwritingFont().getAdvanceWidth(text, size);
}

/**
 * Outline of `text` centred on centerX with its baseline at `baseline`.
 * Serialised here because opentype.js 2.0's toPathData prints NaN for some
 * coordinates (231.00000000000003), which makes librsvg drop the rest of the text.
 */
function handwritingPath(text, centerX, baseline, size) {
  const left = centerX - handwritingWidth(text, size) / 2;
  const round = (value) => Math.round(value * 10) / 10;
  return handwritingFont()
    .getPath(text, left, baseline, size)
    .commands.map((command) => {
      if (command.type === "Z") return "Z";
      if (command.type === "Q") return `Q${round(command.x1)} ${round(command.y1)} ${round(command.x)} ${round(command.y)}`;
      if (command.type === "C") return `C${round(command.x1)} ${round(command.y1)} ${round(command.x2)} ${round(command.y2)} ${round(command.x)} ${round(command.y)}`;
      return `${command.type}${round(command.x)} ${round(command.y)}`;
    })
    .join("");
}

/** A scalloped cloud around a rounded box: each bump bulges outward a slightly different amount. */
function cloudPath(centerX, centerY, halfWidth, halfHeight, random) {
  const radiusX = halfWidth + 6;
  const radiusY = halfHeight + 6;
  const bumps = Math.max(9, Math.round((Math.PI * 2 * Math.sqrt((radiusX ** 2 + radiusY ** 2) / 2)) / 74));
  const point = (angle, scale) => {
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    return [
      centerX + radiusX * scale * Math.sign(cos) * Math.abs(cos) ** 0.6,
      centerY + radiusY * scale * Math.sign(sin) * Math.abs(sin) ** 0.6
    ];
  };
  const start = point(0, 1);
  const segments = Array.from({ length: bumps }, (_, index) => {
    const control = point(((index + 0.5) / bumps) * Math.PI * 2, 1.17 + random() * 0.07);
    const end = point(((index + 1) / bumps) * Math.PI * 2, 1);
    return `Q ${control.map(Math.round).join(" ")}, ${end.map(Math.round).join(" ")}`;
  });
  return `M ${start.map(Math.round).join(" ")} ${segments.join(" ")} Z`;
}

function wavePath(left, y, width, amplitude) {
  const waves = Math.max(2, Math.round(width / 36));
  const step = width / waves;
  return `M ${Math.round(left)} ${y} ${Array.from({ length: waves }, (_, index) => `q ${Math.round(step / 2)} ${index % 2 ? amplitude : -amplitude}, ${Math.round(step)} 0`).join(" ")}`;
}

/** An outline heart whose top dip sits at (x, y). */
function heartPath(x, y, size) {
  return `M ${x} ${y + size * 0.3} C ${x - size * 0.2} ${y - size * 0.5}, ${x - size * 1.3} ${y - size * 0.2}, ${x - size * 0.9} ${y + size * 0.6} C ${x - size * 0.6} ${y + size * 1.1}, ${x - size * 0.2} ${y + size * 1.3}, ${x} ${y + size * 1.6} C ${x + size * 0.2} ${y + size * 1.3}, ${x + size * 0.6} ${y + size * 1.1}, ${x + size * 0.9} ${y + size * 0.6} C ${x + size * 1.3} ${y - size * 0.2}, ${x + size * 0.2} ${y - size * 0.5}, ${x} ${y + size * 0.3} Z`;
}

/** A four-point sparkle centred on (x, y). */
function sparklePath(x, y, size) {
  const inner = size * 0.28;
  return `M ${x} ${y - size} Q ${x + inner} ${y - inner}, ${x + size} ${y} Q ${x + inner} ${y + inner}, ${x} ${y + size} Q ${x - inner} ${y + inner}, ${x - size} ${y} Q ${x - inner} ${y - inner}, ${x} ${y - size} Z`;
}

/** A doodled smiley: a slightly open circle, two dot eyes and a smile. */
function smileyPath(x, y, size) {
  return `M ${x + size} ${y - size * 0.2} A ${size} ${size} 0 1 0 ${x + size * 0.6} ${y + size * 0.8} M ${x - size * 0.35} ${y - size * 0.3} l 0 4 M ${x + size * 0.35} ${y - size * 0.3} l 0 4 M ${x - size * 0.45} ${y + size * 0.2} Q ${x} ${y + size * 0.65}, ${x + size * 0.45} ${y + size * 0.2}`;
}

/** Deterministic 0–1 numbers seeded by the dish names, so one photo always gets the same wobble. */
function seededRandom(seedText) {
  let state = Array.from(seedText).reduce((hash, char) => Math.imul(hash ^ char.codePointAt(0), 16777619), 2166136261) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Scores how busy each cell of the share photo is (colour plus edge texture)
 * as a summed-area table. Food is saturated and textured, while plain table,
 * cloth and plate rims score near zero, so labels can be put in blank space
 * even when the image model reframed the photo and the analysis boxes drift.
 */
function measureShareClutter(pixels, info) {
  const { width, height, channels } = info;
  const columns = Math.ceil(width / SHARE_CLUTTER_CELL);
  const rows = Math.ceil(height / SHARE_CLUTTER_CELL);
  const cells = new Float64Array(columns * rows);
  const brightCells = new Float64Array(columns * rows);
  const luminance = (offset) => 0.299 * pixels[offset] + 0.587 * pixels[offset + 1] + 0.114 * pixels[offset + 2];
  for (let y = 0; y < height - 1; y += 1) {
    for (let x = 0; x < width - 1; x += 1) {
      const offset = (y * width + x) * channels;
      const red = pixels[offset];
      const green = pixels[offset + 1];
      const blue = pixels[offset + 2];
      const chroma = Math.max(red, green, blue) - Math.min(red, green, blue);
      const light = luminance(offset);
      const edge = Math.abs(light - luminance(offset + channels)) + Math.abs(light - luminance(offset + width * channels));
      const cell = Math.floor(y / SHARE_CLUTTER_CELL) * columns + Math.floor(x / SHARE_CLUTTER_CELL);
      cells[cell] += (chroma + edge * 2) / 255 / SHARE_CLUTTER_CELL ** 2;
      brightCells[cell] += light / 255 / SHARE_CLUTTER_CELL ** 2;
    }
  }
  return {
    columns,
    rows,
    integral: summedAreaTable(cells, columns, rows),
    brightness: summedAreaTable(brightCells, columns, rows)
  };
}

function summedAreaTable(cells, columns, rows) {
  const stride = columns + 1;
  const table = new Float64Array(stride * (rows + 1));
  for (let row = 0; row < rows; row += 1) {
    for (let column = 0; column < columns; column += 1) {
      table[(row + 1) * stride + column + 1] =
        cells[row * columns + column] +
        table[row * stride + column + 1] +
        table[(row + 1) * stride + column] -
        table[row * stride + column];
    }
  }
  return table;
}

function meanClutter(clutter, rect) {
  return meanCells(clutter, clutter.integral, rect);
}

function meanCells(clutter, table, rect) {
  const left = clampInt(Math.floor(rect.left / SHARE_CLUTTER_CELL), 0, clutter.columns - 1);
  const top = clampInt(Math.floor(rect.top / SHARE_CLUTTER_CELL), 0, clutter.rows - 1);
  const right = clampInt(Math.ceil(rect.right / SHARE_CLUTTER_CELL), left + 1, clutter.columns);
  const bottom = clampInt(Math.ceil(rect.bottom / SHARE_CLUTTER_CELL), top + 1, clutter.rows);
  const stride = clutter.columns + 1;
  const sum =
    table[bottom * stride + right] -
    table[top * stride + right] -
    table[bottom * stride + left] +
    table[top * stride + left];
  return sum / ((right - left) * (bottom - top));
}

/**
 * Picks the emptiest spot close to a dish for its note, like a hand-written
 * label in the table's blank space: low photo clutter, mostly off the dishes,
 * clear of the title and earlier notes.
 */
function placeShareBubble({ halfWidth, halfHeight, food, foodRects, takenRects, clutter }) {
  let best = null;
  for (let centerY = halfHeight + 24; centerY <= SHARE_IMAGE_HEIGHT - halfHeight - 24; centerY += 16) {
    for (let centerX = halfWidth + 24; centerX <= SHARE_IMAGE_WIDTH - halfWidth - 24; centerX += 16) {
      const rect = {
        left: centerX - halfWidth,
        top: centerY - halfHeight,
        right: centerX + halfWidth,
        bottom: centerY + halfHeight
      };
      if (takenRects.some((blocked) => rectOverlapArea(rect, blocked) > 0)) continue;
      const foodOverlap = foodRects.reduce((sum, other) => sum + rectOverlapArea(rect, other), 0) / rectArea(rect);
      const gap = Math.hypot(
        Math.max(0, food.left - rect.right, rect.left - food.right),
        Math.max(0, food.top - rect.bottom, rect.top - food.bottom)
      );
      const score = meanClutter(clutter, rect) + foodOverlap * 0.5 + gap / 1600;
      if (!best || score < best.score) best = { centerX, centerY, rect, score };
    }
  }
  if (!best) throw new Error("分享图没有空白位置放置菜品标注");
  return best;
}

/**
 * Draws the hand-drawn arrow from the note's cloud edge towards the dish
 * centre and stops where the photo turns busy, so the arrow tip lands on the
 * real dish edge instead of crossing the food. Returns the curve and an open
 * two-stroke arrowhead as SVG paths.
 */
function shareArrowPath({ bubbleCenterX, bubbleCenterY, halfWidth, halfHeight, food, clutter, bend }) {
  const foodX = (food.left + food.right) / 2;
  const foodY = (food.top + food.bottom) / 2;
  const deltaX = foodX - bubbleCenterX;
  const deltaY = foodY - bubbleCenterY;
  const length = Math.hypot(deltaX, deltaY) || 1;
  const unitX = deltaX / length;
  const unitY = deltaY / length;
  const edgeDistance = (halfWidth * halfHeight) / Math.hypot(halfHeight * unitX, halfWidth * unitY) + 18;
  const startX = bubbleCenterX + unitX * edgeDistance;
  const startY = bubbleCenterY + unitY * edgeDistance;
  let tipDistance = edgeDistance + 40;
  while (tipDistance < length) {
    const pointX = bubbleCenterX + unitX * tipDistance;
    const pointY = bubbleCenterY + unitY * tipDistance;
    const probe = { left: pointX - 16, top: pointY - 16, right: pointX + 16, bottom: pointY + 16 };
    if (meanClutter(clutter, probe) > SHARE_FOOD_CLUTTER) break;
    tipDistance += 8;
  }
  const endX = bubbleCenterX + unitX * Math.min(tipDistance, length);
  const endY = bubbleCenterY + unitY * Math.min(tipDistance, length);
  const curve = Math.min(50, (tipDistance - edgeDistance) * 0.25) * bend;
  const controlX = (startX + endX) / 2 - unitY * curve;
  const controlY = (startY + endY) / 2 + unitX * curve;
  const headLength = Math.hypot(endX - controlX, endY - controlY) || 1;
  const backX = ((controlX - endX) / headLength) * 16;
  const backY = ((controlY - endY) / headLength) * 16;
  const wing = (sign) => `${Math.round(endX + backX * 0.87 - backY * 0.5 * sign)} ${Math.round(endY + backY * 0.87 + backX * 0.5 * sign)}`;
  return `<path d="M ${Math.round(startX)} ${Math.round(startY)} Q ${Math.round(controlX)} ${Math.round(controlY)}, ${Math.round(endX)} ${Math.round(endY)}"/><path d="M ${wing(1)} L ${Math.round(endX)} ${Math.round(endY)} L ${wing(-1)}"/>`;
}

function isFrameFilling(box) {
  return box.width > 0.72 || box.height > 0.72;
}

function boxHoldsCenter(outer, inner) {
  const centerX = inner.x + inner.width / 2;
  const centerY = inner.y + inner.height / 2;
  return centerX >= outer.x && centerX <= outer.x + outer.width && centerY >= outer.y && centerY <= outer.y + outer.height;
}

function boxToRect(box) {
  return {
    left: box.x * SHARE_IMAGE_WIDTH,
    top: box.y * SHARE_IMAGE_HEIGHT,
    right: (box.x + box.width) * SHARE_IMAGE_WIDTH,
    bottom: (box.y + box.height) * SHARE_IMAGE_HEIGHT
  };
}

function expandRect(rect, margin) {
  return { left: rect.left - margin, top: rect.top - margin, right: rect.right + margin, bottom: rect.bottom + margin };
}

function rectArea(rect) {
  return (rect.right - rect.left) * (rect.bottom - rect.top);
}

function rectOverlapArea(first, second) {
  const width = Math.min(first.right, second.right) - Math.max(first.left, second.left);
  const height = Math.min(first.bottom, second.bottom) - Math.max(first.top, second.top);
  return width > 0 && height > 0 ? width * height : 0;
}

function shareLabel(label) {
  const name = cleanText(label).split(/[（(]/)[0].trim() || "今日美味";
  return name.length > 10 ? `${name.slice(0, 9)}…` : name;
}

function normalizeBox(box = {}) {
  const x = clampNumber(box.x, 0, 1);
  const y = clampNumber(box.y, 0, 1);
  const width = clampNumber(box.width, 0, 1 - x);
  const height = clampNumber(box.height, 0, 1 - y);
  return { x, y, width, height };
}

function normalizeConfidence(value) {
  return ["low", "medium", "high"].includes(value) ? value : "medium";
}

function normalizeDateKey(value) {
  const dateKey = String(value || "").trim();
  if (!/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(dateKey)) {
    throw httpError("照片日期不正确", 400);
  }
  const date = new Date(`${dateKey}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== dateKey) {
    throw httpError("照片日期不正确", 400);
  }
  return dateKey;
}

function normalizePhotoId(value) {
  const photoId = String(value || "").trim();
  if (!/^[a-z0-9][a-z0-9_-]{7,119}$/i.test(photoId)) throw httpError("照片编号不正确", 400);
  return photoId;
}

function requirePhotoReference(dateKey, photoId) {
  if (!dateKey || !photoId) throw httpError("缺少照片日期或编号", 400);
}

function readPhotoBody(req) {
  if (!Buffer.isBuffer(req.body)) return readJsonBody(req);
  if (!req.body.length) throw httpError("请上传照片", 400);
  if (req.body.length > MAX_BINARY_IMAGE_BYTES) throw httpError("图片过大，请压缩后再试", 413);
  const mime = normalizeImageMime(req.headers && req.headers["x-image-mime"]);
  return Promise.resolve({
    ...((req && req.query) || {}),
    image: bufferDataUrl(req.body, mime),
    binaryUpload: true
  });
}

function normalizeImageMime(value) {
  const mime = String(value || "").trim().toLowerCase();
  return ["image/jpeg", "image/png", "image/webp"].includes(mime) ? mime : "image/jpeg";
}

function dataImageParts(value) {
  const match = /^data:image\/(jpeg|jpg|png|webp);base64,([a-z0-9+/=]+)$/i.exec(String(value || ""));
  if (!match) throw httpError("图片格式不正确", 400);
  const subtype = match[1].toLowerCase() === "jpg" ? "jpeg" : match[1].toLowerCase();
  return { mime: `image/${subtype}`, buffer: Buffer.from(match[2], "base64") };
}

function bufferDataUrl(buffer, mime = "image/jpeg") {
  if (!buffer?.length) return "";
  return `data:${mime || "image/jpeg"};base64,${Buffer.from(buffer).toString("base64")}`;
}

function storedPhotoToDataUrl(photo, kind) {
  return kind === "share"
    ? bufferDataUrl(photo?.share_image, photo?.share_mime)
    : bufferDataUrl(photo?.original_image, photo?.original_mime);
}

function serializeStoredPhoto(photo) {
  return {
    photoId: photo.photo_id,
    image: storedPhotoToDataUrl(photo, "original"),
    analysis: photo.analysis || null,
    shareImage: storedPhotoToDataUrl(photo, "share"),
    shareTaskId: photo.share_task_id || "",
    shareStatus: photo.share_status || "idle",
    shareCreatedAt: photo.share_created_at ? new Date(photo.share_created_at).toISOString() : null,
    remoteStored: true
  };
}

async function persistShareResult(database, { householdId, dateKey, photoId, shareResult }) {
  const share = shareResult.shareImage ? dataImageParts(shareResult.shareImage) : null;
  await database.saveHouseholdMealPhotoShare({
    householdId,
    dateKey,
    photoId,
    taskId: shareResult.taskId,
    status: shareResult.status,
    shareImage: share?.buffer || null,
    shareMime: share?.mime || null
  });
}

function normalizeImage(value) {
  const image = String(value || "").trim();
  if (!image) throw httpError("请上传照片", 400);
  if (!/^data:image\/(jpeg|jpg|png|webp);base64,[a-z0-9+/=]+$/i.test(image)) {
    throw httpError("图片格式不正确", 400);
  }
  if (image.length > MAX_IMAGE_CHARS) throw httpError("图片过大，请压缩后再试", 413);
  return image;
}

async function standardizeImage(image) {
  try {
    const sharp = require("sharp");
    const base64 = image.slice(image.indexOf(",") + 1);
    const buffer = await sharp(Buffer.from(base64, "base64"))
      .rotate()
      .resize({ width: 1536, height: 1536, fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 86, chromaSubsampling: "4:4:4" })
      .toBuffer();
    return `data:image/jpeg;base64,${buffer.toString("base64")}`;
  } catch {
    throw httpError("图片无法读取，请重新选择照片", 400);
  }
}

function normalizeTargetNames(value) {
  const list = Array.isArray(value) ? value : [];
  return list.map(cleanText).filter(Boolean).slice(0, 12);
}

function normalizeShareTaskId(value) {
  const taskId = String(value || "").trim();
  if (!/^[a-z0-9][a-z0-9-]{7,79}$/i.test(taskId)) throw httpError("分享图任务编号不正确", 400);
  return taskId;
}

function normalizeShareTaskStatus(value) {
  const status = String(value || "").trim().toUpperCase();
  if (!["PENDING", "RUNNING", "SUCCEEDED", "FAILED", "CANCELED", "UNKNOWN"].includes(status)) {
    throw httpError("阿里云返回了未知的分享图任务状态", 502);
  }
  return status;
}

function dashscopeConfig() {
  const apiKey = String(process.env.DASHSCOPE_API_KEY || "").trim();
  if (!apiKey) throw httpError("阿里云百炼 API Key 未配置", 500);
  const baseUrl = String(process.env.DASHSCOPE_BASE_URL || DEFAULT_DASHSCOPE_BASE_URL)
    .trim()
    .replace(/\/+$/, "");
  return { apiKey, baseUrl };
}

function extractChatText(payload) {
  const content = payload.choices?.[0]?.message?.content;
  if (typeof content === "string" && content.trim()) return content;
  if (Array.isArray(content)) {
    const text = content.map((item) => item.text || item.content || "").join("").trim();
    if (text) return text;
  }
  throw httpError("千问 VL 没有返回可解析结果", 502);
}

function parseJsonText(value) {
  const text = String(value || "").trim();
  try {
    return JSON.parse(text);
  } catch {
    const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text)?.[1];
    if (fenced) return JSON.parse(fenced);
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start >= 0 && end > start) return JSON.parse(text.slice(start, end + 1));
    throw httpError("千问 VL 返回的数据格式不正确", 502);
  }
}

function timeoutMs(envName, fallback) {
  return clampInt(process.env[envName] || fallback, 5_000, 180_000);
}

function escapeXml(value) {
  return cleanText(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function readJsonBody(req) {
  if (req.body !== undefined) {
    if (typeof req.body === "string") return Promise.resolve(JSON.parse(req.body || "{}"));
    return Promise.resolve(req.body || {});
  }

  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > MAX_BODY_CHARS) reject(httpError("请求内容过大", 413));
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(raw || "{}"));
      } catch {
        reject(httpError("请求格式不正确", 400));
      }
    });
    req.on("error", reject);
  });
}

function clampInt(value, min, max) {
  return Math.round(clampNumber(value, min, max));
}

function clampNumber(value, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return min;
  return Math.min(max, Math.max(min, number));
}

function cleanText(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function normalizeHouseholdId(value) {
  const id = String(value || "").trim();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
    throw httpError("家庭编号不正确", 400);
  }
  return id;
}

function httpError(message, statusCode) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

module.exports = createHandler();
module.exports.createHandler = createHandler;
module.exports._internals = {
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
  normalizeDateKey,
  normalizePhotoId,
  normalizeAnalysis,
  normalizeImage,
  normalizeHouseholdId,
  parseJsonText,
  startMealShareImageTask,
  serializeStoredPhoto,
  standardizeImage
};

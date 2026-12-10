const importRecipeApi = require("./import-recipe.js");

const SEARCH_IMPORT_LIMIT = 3;
const RECIPE_SEARCH_ATTEMPTS = 2;
const RECIPE_SEARCH_TIMEOUT_MS = 15_000;
const RECIPE_FETCH_TIMEOUT_MS = 9000;
const RECIPE_IMAGE_TIMEOUT_MS = 6500;
const DEFAULT_DASHSCOPE_BASE_URL = "https://dashscope.aliyuncs.com";
const DEFAULT_RECIPE_MODEL = "qwen-plus";

const { importRecipeFromUrl } = importRecipeApi._internals;

async function handler(req, res) {
  if (req.method === "OPTIONS") {
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    res.status(204).end();
    return;
  }

  if (req.method !== "POST") {
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  try {
    const body = await readJsonBody(req);
    const query = normalizeQuery(body.query);
    const seenRecipeNames = body.alternative === true ? normalizeExcludedDishNames(body.excludeNames) : [];
    // 换一批 in the version picker sends the recipe pages already shown and asks the search for other versions.
    const seenUrls = normalizeExcludedRecipeUrls(body.excludeUrls);
    const searchPrompt = seenUrls.length
      ? `在下厨房 xiachufang.com 找「${query}」的其他做法`
      : `在下厨房 xiachufang.com 找「${query}」的菜谱`;
    const candidates = (await searchXiachufangRecipes(query, searchPrompt)).filter(
      (candidate) => !isSeenRecipeName(candidate.title, seenRecipeNames) && !seenUrls.includes(candidate.url)
    );
    if (!candidates.length) {
      throw httpError(seenRecipeNames.length || seenUrls.length ? "这道菜能找到的做法都看过了，换个菜名试试" : "没找到合适的下厨房菜谱", 404);
    }

    const matchedRecipes = await importRecipeVersions(candidates, query, {
      includeImages: body.includeImages !== false,
      includeStepImages: body.includeStepImages !== false,
      seenRecipeNames
    });
    if (!matchedRecipes.length) throw httpError("这道菜能找到的做法都看过了，换个菜名试试", 404);
    const versions = await Promise.all(matchedRecipes.map((recipe) => ensureInAppRecipeGuide(recipe, query)));

    res.status(200).json({ recipe: versions[0], versions, candidates: candidates.slice(0, 3), searchQuery: query });
  } catch (error) {
    const timedOut = error.name === "AbortError" || /timeout|aborted/i.test(error.message || "");
    res.status(error.statusCode || (timedOut ? 504 : 400)).json({
      error: timedOut ? "找菜超时了，请点重新找或直接挑战" : error.message || "搜索失败"
    });
  }
}

/**
 * Finds real Xiachufang recipe pages through Qwen web search limited to
 * xiachufang.com. Xiachufang's own /search/ page sits behind a human check
 * and is disallowed in its robots.txt, while /recipe/<id>/ pages stay open,
 * so this only returns recipe URLs for importRecipeFromUrl to read.
 */
async function searchXiachufangRecipes(query, searchPrompt) {
  const apiKey = String(process.env.DASHSCOPE_API_KEY || "").trim();
  if (!apiKey) throw httpError("阿里云百炼 API Key 未配置", 500);
  const baseUrl = String(process.env.DASHSCOPE_BASE_URL || DEFAULT_DASHSCOPE_BASE_URL).trim().replace(/\/+$/, "");
  const requestBody = JSON.stringify({
    model: process.env.DASHSCOPE_RECIPE_MODEL || DEFAULT_RECIPE_MODEL,
    input: { messages: [{ role: "user", content: searchPrompt }] },
    parameters: {
      result_format: "message",
      enable_search: true,
      max_tokens: 50,
      search_options: { forced_search: true, enable_source: true, assigned_site_list: ["xiachufang.com"] }
    }
  });
  let lastError = null;
  for (let attempt = 1; attempt <= RECIPE_SEARCH_ATTEMPTS; attempt += 1) {
    try {
      const response = await fetch(`${baseUrl}/api/v1/services/aigc/text-generation/generation`, {
        method: "POST",
        headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
        signal: timeoutSignal(RECIPE_SEARCH_TIMEOUT_MS),
        body: requestBody
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        // The provider's reason (quota, overdue payment, …) is for the server log; the family sees a plain sentence.
        console.error("Recipe web search rejected", { query, attempt, status: response.status, code: payload.code, message: payload.message });
        throw httpError("找菜服务暂时用不了，稍后再试", 502);
      }
      return extractWebSearchCandidates(payload.output?.search_info?.search_results, query);
    } catch (error) {
      lastError = error;
      if (attempt < RECIPE_SEARCH_ATTEMPTS) {
        console.warn("Recipe web search failed, retrying", { query, attempt, status: error.statusCode, message: error.message });
      }
    }
  }
  throw lastError;
}

function extractWebSearchCandidates(results, query) {
  const found = new Map();
  for (const item of Array.isArray(results) ? results : []) {
    const recipeId = /^https?:\/\/(?:[a-z0-9-]+\.)*xiachufang\.com\/recipe\/(\d+)/i.exec(String(item?.url || ""))?.[1];
    if (!recipeId) continue;
    const url = `https://www.xiachufang.com/recipe/${recipeId}/`;
    if (found.has(url)) continue;
    const candidate = {
      url,
      title: webSearchRecipeTitle(item.title),
      rating: 0,
      cookedCount: 0,
      image: "",
      ingredients: [],
      rank: found.size + 1
    };
    candidate.score = scoreSearchCandidate(candidate, query);
    found.set(url, candidate);
  }
  return Array.from(found.values()).sort((a, b) => b.score - a.score);
}

function webSearchRecipeTitle(value) {
  const title = cleanText(decodeHtml(value)).replace(/^【(?:步骤图】)?/, "");
  return cleanText(title.split(/的做法|_下厨房|】/)[0]);
}

function normalizeExcludedDishNames(value) {
  return Array.from(new Set(
    (Array.isArray(value) ? value : [])
      .map((name) => cleanText(name).slice(0, 40))
      .filter(Boolean)
  )).slice(-16);
}

/** Recipe pages already shown, in the canonical form extractWebSearchCandidates gives candidate URLs. */
function normalizeExcludedRecipeUrls(value) {
  return Array.from(new Set(
    (Array.isArray(value) ? value : [])
      .map((url) => /xiachufang\.com\/recipe\/(\d+)/i.exec(String(url || ""))?.[1])
      .filter(Boolean)
      .map((recipeId) => `https://www.xiachufang.com/recipe/${recipeId}/`)
  )).slice(-30);
}

/** Same recipe title as one the family already saw; other versions of the dish stay available. */
function isSeenRecipeName(name, seenNames) {
  const target = compactText(name);
  return Boolean(target) && seenNames.some((seen) => compactText(seen) === target);
}

/**
 * Imports candidates a few at a time and returns the readable versions of the
 * dish the family has not seen yet, most complete first, so the person adding
 * it can pick one. Falls back to the first candidate's search data only when
 * none of a batch could be read at all.
 */
async function importRecipeVersions(candidates, query, options) {
  for (let start = 0; start < candidates.length; start += SEARCH_IMPORT_LIMIT) {
    const ranked = candidates.slice(start, start + SEARCH_IMPORT_LIMIT);
    const imported = await importCandidates(ranked, query, options);
    const usable = imported.filter((item) => item && isUsefulRecipe(item.recipe));
    const unseen = usable
      .filter((item) => !isSeenRecipeName(item.recipe.name, options.seenRecipeNames))
      .sort(compareImportedRecipes);
    if (unseen.length) return unseen.map((item) => item.recipe);
    if (!usable.length) return [recipeFromSearchCandidate(ranked[0])];
  }
  return [];
}

function importCandidates(ranked, query, options) {
  return Promise.all(ranked.map(async (candidate) => {
    try {
      const recipe = await importRecipeFromUrl(candidate.url, {
        includeImages: options.includeImages !== false,
        includeStepImages: options.includeStepImages !== false,
        pageTimeoutMs: RECIPE_FETCH_TIMEOUT_MS,
        imageTimeoutMs: RECIPE_IMAGE_TIMEOUT_MS,
        maxImageBytes: 520_000,
        maxStepImages: 5,
        maxStepImageBytes: 180_000
      });
      const score = candidate.score + scoreRecipeCompleteness(recipe, query);
      return {
        score,
        stepImageCount: countStepImages(recipe),
        recipe: {
          ...recipe,
          ingredients: Array.isArray(recipe.ingredients) && recipe.ingredients.length
            ? recipe.ingredients
            : candidate.ingredients || [],
          sourceUrl: recipe.sourceUrl || candidate.url,
          searchTitle: candidate.title,
          searchRating: candidate.rating,
          searchCookedCount: candidate.cookedCount
        }
      };
    } catch {
      return null;
    }
  }));
}

function compareImportedRecipes(a, b) {
  const imageCountDifference = (b.stepImageCount || 0) - (a.stepImageCount || 0);
  if (imageCountDifference) return imageCountDifference;
  return b.score - a.score;
}

function isUsefulRecipe(recipe) {
  return Boolean(
    recipe?.sourceUrl &&
      (recipe.name || (Array.isArray(recipe.ingredients) && recipe.ingredients.length) || (Array.isArray(recipe.steps) && recipe.steps.length))
  );
}

function recipeFromSearchCandidate(candidate) {
  if (!candidate?.url) return null;
  const ratingNote = candidate.rating ? `下厨房评分 ${candidate.rating}` : "下厨房参考";
  const cookedNote = candidate.cookedCount ? `，${candidate.cookedCount} 人做过` : "";
  return {
    name: candidate.title || "下厨房参考菜谱",
    sourceUrl: candidate.url,
    image: candidate.image || "",
    imageUrl: candidate.image || "",
    ingredients: candidate.ingredients || [],
    steps: [],
    stepDetails: [],
    time: 20,
    note: `${ratingNote}${cookedNote}。小程序会整理可直接查看的参考做法。`,
    searchRating: candidate.rating || 0,
    searchCookedCount: candidate.cookedCount || 0
  };
}

async function ensureInAppRecipeGuide(recipe, query) {
  const ingredients = normalizeStringList(recipe?.ingredients, 32);
  const steps = normalizeStringList(recipe?.steps, 32);
  if (ingredients.length >= 2 && steps.length >= 3) {
    return {
      ...recipe,
      ingredients,
      steps,
      stepDetails: mergeGuideStepDetails(steps, recipe?.stepDetails),
      guideSource: recipe.guideSource || "source"
    };
  }

  try {
    const generated = await generateRecipeGuide(recipe, query);
    return {
      ...recipe,
      ...generated,
      stepDetails: mergeGuideStepDetails(generated.steps, recipe?.stepDetails, generated.stepDetails),
      image: recipe.image || "",
      imageUrl: recipe.imageUrl || recipe.image || "",
      sourceUrl: recipe.sourceUrl || "",
      searchRating: recipe.searchRating || 0,
      searchCookedCount: recipe.searchCookedCount || 0,
      guideSource: "qwen",
      note: `${recipe.note || "已匹配高分菜谱。"} 以下为小程序整理的家庭参考做法。`.slice(0, 160)
    };
  } catch (error) {
    console.warn("Recipe guide generation fell back to local steps:", error.message || error);
    return buildLocalRecipeGuide(recipe, query);
  }
}

async function generateRecipeGuide(recipe, query) {
  const apiKey = String(process.env.DASHSCOPE_API_KEY || "").trim();
  if (!apiKey) throw new Error("DASHSCOPE_API_KEY missing");
  const baseUrl = String(process.env.DASHSCOPE_BASE_URL || DEFAULT_DASHSCOPE_BASE_URL).trim().replace(/\/+$/, "");
  const response = await fetch(`${baseUrl}/compatible-mode/v1/chat/completions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json"
    },
    signal: timeoutSignal(18_000),
    body: JSON.stringify({
      model: process.env.DASHSCOPE_RECIPE_MODEL || DEFAULT_RECIPE_MODEL,
      messages: [
        {
          role: "system",
          content: "你是家庭中餐菜谱编辑。输出安全、清晰、可在小程序内直接照做的 JSON，不要声称复刻来源网站原文。"
        },
        {
          role: "user",
          content: buildRecipeGuidePrompt(recipe, query)
        }
      ],
      response_format: { type: "json_object" },
      temperature: 0.35,
      max_completion_tokens: 1800
    })
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error?.message || payload.message || "菜谱整理失败");
  const content = payload.choices?.[0]?.message?.content;
  const responseText = Array.isArray(content) ? content.map((item) => item.text || "").join("") : content;
  const parsed = parseJsonText(responseText);
  const ingredients = normalizeStringList(parsed.ingredients, 32);
  const stepDetails = normalizeGeneratedStepDetails(parsed.steps, extractImageUrls(responseText));
  const steps = stepDetails.map((step) => step.text).filter(Boolean);
  if (ingredients.length < 2 || steps.length < 3) throw new Error("菜谱内容不完整");
  return {
    name: cleanText(parsed.name || recipe?.name || query).slice(0, 40),
    time: Math.max(5, Math.min(180, Math.round(Number(parsed.time) || Number(recipe?.time) || 20))),
    ingredients,
    steps,
    stepDetails
  };
}

function buildRecipeGuidePrompt(recipe, query) {
  const ingredients = normalizeStringList(recipe?.ingredients, 32);
  return [
    `菜名：${cleanText(recipe?.name || query)}`,
    ingredients.length ? `搜索结果原料线索：${ingredients.join("、")}` : "搜索结果没有完整原料线索，请给出常见家庭用量。",
    "请返回严格 JSON：{\"name\":\"菜名\",\"time\":分钟整数,\"ingredients\":[\"食材 用量\"],\"steps\":[\"步骤\"]}",
    "要求：原料 4-12 项并写常见用量；步骤 4-8 步，每步完整、按顺序、包含火候或时间；生肉和蛋类必须写熟透；只输出 JSON。"
  ].join("\n");
}

function buildLocalRecipeGuide(recipe, query) {
  const name = cleanText(recipe?.name || query || "家常菜");
  const existingIngredients = normalizeStringList(recipe?.ingredients, 32);
  const ingredients = existingIngredients.length >= 2
    ? existingIngredients
    : ["主料 适量", "葱姜蒜 适量", "食用油 适量", "盐和常用调味料 适量"];
  const mainIngredients = ingredients.slice(0, 5).join("、");
  const steps = [
    `准备${mainIngredients}，主料洗净并按入口大小切配。`,
    "锅具预热，加入少量食用油；需要爆香时先下葱姜蒜，小火炒出香味。",
    "放入主料，按较难熟到易熟的顺序翻炒或炖煮；肉类和蛋类务必完全熟透。",
    "分次加入调味料和少量水，保持中小火至食材熟透并入味。",
    "尝味后再补盐，按口味收汁或保留汤汁，关火装盘。"
  ];
  return {
    ...recipe,
    name,
    ingredients,
    steps,
    stepDetails: mergeGuideStepDetails(steps, recipe?.stepDetails),
    guideSource: "local",
    note: `${recipe?.note || "已匹配高分菜谱。"} 详情读取受限，以下为小程序整理的家庭参考做法。`.slice(0, 160)
  };
}

function mergeGuideStepDetails(steps, value, fallbackValue = []) {
  const details = Array.isArray(value) ? value : [];
  const fallback = Array.isArray(fallbackValue) ? fallbackValue : [];
  return steps.map((text, index) => ({
    text,
    image: cleanText(details[index]?.image || fallback[index]?.image || ""),
    imageUrl: cleanText(
      details[index]?.imageUrl || details[index]?.image || fallback[index]?.imageUrl || fallback[index]?.image || ""
    )
  }));
}

function normalizeGeneratedStepDetails(value, fallbackImages = []) {
  return (Array.isArray(value) ? value : [])
    .map((item, index) => {
      const rawText = typeof item === "string" ? item : item?.text || item?.name || "";
      const inlineImages = extractImageUrls(typeof item === "string" ? item : JSON.stringify(item || {}));
      const text = cleanText(String(rawText).replace(/<img\b[^>]*>/gi, " ").replace(/<[^>]+>/g, " "));
      const imageUrl = normalizeGeneratedImageUrl(
        (typeof item === "object" && (item?.imageUrl || item?.image)) || inlineImages[0] || fallbackImages[index] || ""
      );
      return { text, image: "", imageUrl };
    })
    .filter((step) => step.text)
    .slice(0, 12);
}

function extractImageUrls(value) {
  const text = String(value || "");
  const urls = [];
  for (const match of text.matchAll(/<img\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi)) urls.push(match[1]);
  for (const match of text.matchAll(/https?:\\?\/\\?\/[^\s"'<>]+/gi)) urls.push(match[0].replace(/\\\//g, "/"));
  return Array.from(new Set(urls.map(normalizeGeneratedImageUrl).filter(Boolean)));
}

function normalizeGeneratedImageUrl(value) {
  const text = cleanText(value);
  try {
    const url = new URL(text);
    if (url.protocol !== "https:") return "";
    return url.toString();
  } catch {
    return "";
  }
}

function normalizeStringList(value, limit) {
  return (Array.isArray(value) ? value : [])
    .map((item) => cleanText(typeof item === "string" ? item : item?.text || item?.name || ""))
    .filter(Boolean)
    .slice(0, limit);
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
    throw new Error("菜谱返回格式不正确");
  }
}

function scoreSearchCandidate(candidate, query) {
  const title = compactText(candidate.title);
  const target = compactText(query);
  let score = 100 - candidate.rank * 2;

  if (title === target) score += 45;
  else if (title.includes(target)) score += 30;
  else if (target.includes(title)) score += 12;

  score += Math.max(0, candidate.rating) * 12;
  score += Math.min(30, Math.log10(candidate.cookedCount + 1) * 8);
  return score;
}

function scoreRecipeCompleteness(recipe, query) {
  let score = 0;
  const title = compactText(recipe?.name || "");
  const target = compactText(query);
  if (title === target) score += 25;
  else if (title.includes(target)) score += 16;
  if (recipe?.image) score += 8;
  if (Array.isArray(recipe?.ingredients)) score += Math.min(10, recipe.ingredients.length);
  if (Array.isArray(recipe?.steps)) score += Math.min(10, recipe.steps.length);
  const stepImageCount = countStepImages(recipe);
  score += Math.min(48, stepImageCount * 8);
  return score;
}

function countStepImages(recipe) {
  return (Array.isArray(recipe?.stepDetails) ? recipe.stepDetails : []).filter(
    (step) => step?.imageUrl || step?.image
  ).length;
}

function normalizeQuery(value) {
  const query = cleanText(value).slice(0, 40);
  if (!query) throw httpError("请输入想吃的菜名", 400);
  return query;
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
      if (raw.length > 20_000) reject(httpError("请求内容过大", 413));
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

function cleanText(value) {
  return String(value || "")
    .replace(/\s+/g, " ")
    .trim();
}

function compactText(value) {
  return cleanText(value).replace(/[^\u4e00-\u9fa5a-z0-9]/gi, "").toLowerCase();
}

function decodeHtml(value) {
  return String(value || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCharCode(parseInt(code, 16)));
}

function timeoutSignal(timeoutMs) {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return AbortSignal.timeout(timeoutMs);
  }
  const controller = new AbortController();
  setTimeout(() => controller.abort(), timeoutMs);
  return controller.signal;
}

function httpError(message, statusCode) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

module.exports = handler;
module.exports._internals = {
  extractWebSearchCandidates,
  importRecipeVersions,
  recipeFromSearchCandidate,
  ensureInAppRecipeGuide,
  buildLocalRecipeGuide,
  mergeGuideStepDetails,
  normalizeGeneratedStepDetails,
  extractImageUrls,
  isSeenRecipeName,
  normalizeExcludedRecipeUrls,
  searchXiachufangRecipes,
  scoreSearchCandidate,
  scoreRecipeCompleteness,
  compareImportedRecipes
};

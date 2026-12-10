const stateUtils = require("../../utils/state");
const {
  AUTH_KEY,
  loginWithWechat,
  readablePhotoError,
  requestApi,
  requestImageFile,
  resetDevelopmentCacheOnce,
  showToast,
  requirePrivacyAuthorization
} = require("../../utils/api");
const SHARE_TASK_POLL_INTERVAL_MS = 5000;
const SHARE_TASK_MAX_WAIT_MS = 12 * 60 * 1000;
const MAX_RECIPE_STEPS = 32;
const MAX_HOUSEHOLD_COVER_BYTES = 850 * 1024;
const mealShortLabels = { breakfast: "早", lunch: "午", dinner: "晚" };
/** Icon name per meal; pages pick the -brand / -soft variant from it. */
const mealIcons = { breakfast: "sunrise", lunch: "sun", dinner: "moon" };
/** How many dish photos the order summary stacks per meal before showing "+N". */
const SUMMARY_THUMB_LIMIT = 3;
/** Drawn plate for dishes without their own photo; a stock photo of a different dish misleads. */
const DISH_PLACEHOLDER_IMAGE = "/assets/icons/plate.svg";
/** Per household, which side this phone's user is on: "wife" orders, "husband" cooks. Kept on the device. */
const IDENTITY_KEY = "wife-kitchen-mini-identity-v1";
/** Each side has its own accent: the orderer gets rose, the cook keeps cobalt. Values are icon file suffixes. */
const roleAccents = { wife: "rose", husband: "brand" };
const roleLabels = { wife: "点菜的", husband: "做饭的" };
/**
 * Copy that depends on whose phone this is. The orderer reads the kitchen as his side; the cook reads the
 * order tab as helping her. Before a side is picked the identity sheet covers the page, and the cook's
 * wording is shown underneath. Plans do not record who submitted, and either side may, so the cook's kitchen
 * says what was decided, not that she decided it.
 */
const sideCopy = {
  wife: {
    kitchenTitle: "他要做的",
    kitchenAction: "去点菜",
    kitchenEmpty: "你点好后，他在这里就能看到。",
    kitchenDone: "定好了，他照着这里准备",
    kitchenDraft: "还没定，定好了他才开始准备",
    shoppingTitle: "他要买的",
    shoppingWaiting: "你定好菜单后，这里会列出来。",
    skippedNote: "不吃",
    wishPrefix: "你许愿",
    wishDecline: "不点了",
    orderNote: "",
    notifySending: "正在告诉他…",
    notifySent: "已经提醒他啦",
    notifyOff: "他还没开下单提醒，喊他一声吧",
    notifyAlone: "他还没进这个家，先发邀请给他",
    notifyDisabled: "菜单已经同步到厨房",
    confirmedNote: "他收到了，开始准备"
  },
  husband: {
    kitchenTitle: "要做的",
    kitchenAction: "帮她点",
    kitchenEmpty: "可以等等她，或者先帮她点。",
    kitchenDone: "定好了，点开菜看做法",
    kitchenDraft: "还没定，先别急着买菜",
    shoppingTitle: "要买的",
    shoppingWaiting: "她定好菜单后，这里会列出来。",
    skippedNote: "她说不吃",
    wishPrefix: "她许愿",
    wishDecline: "这次不做",
    orderNote: "你在帮她点，定好后她那边也看得到。",
    notifySending: "正在同步给她…",
    notifySent: "她打开就能看到",
    notifyOff: "她打开就能看到",
    notifyAlone: "她打开就能看到",
    notifyDisabled: "她打开就能看到",
    confirmedNote: "她知道你在准备了"
  }
};
/** Set once the user has agreed to AI photo processing, so later uploads need no second dialog. */
const AI_PHOTO_CONSENT_KEY = "wife-kitchen-mini-ai-photo-consent-v1";
const AI_PHOTO_NOTICE =
  "你选择的餐桌照片将发送至开发者部署在中国内地的服务器，并由阿里云百炼完成菜品识别、热量估算及分享图生成。原图、识别结果和分享图会按家庭和日期保存，供家庭成员回看；重新上传、删除照片或删除家庭时会一并删除。请避免上传人物面部或其他无关个人信息。";
const PHOTO_REPLACE_NOTICE = "新照片会替换上一张，之前的识别结果和分享图也会作废。";

const {
  STORAGE_KEY,
  HOUSEHOLD_KEY,
  mealOrder,
  mealLabels,
  categories,
  todayKey,
  dateFromKey,
  dateKeyFromDate,
  dayLabel,
  dateModeText,
  isEditableDate,
  createDefaultState,
  normalizeAppState,
  normalizeMealKeys,
  ensurePlan,
  activeDishes,
  getDish,
  wishesForMeal,
  selectedDishCount,
  wishCount,
  mealItemCount,
  isMealTimeElapsed,
  elapsedMeals,
  actionableUnresolvedMeals,
  applyPreferredMealSkips,
  calendarDaysForMonth,
  canViewOrder,
  canUploadMealPhotos,
  aggregateShoppingList,
  groupedShoppingList,
  formatShoppingAmount,
  formatIngredient,
  formatTime,
  confidenceText,
  guessGroup
} = stateUtils;

Page({
  data: {
    role: "",
    accent: "brand",
    identityPickerOpen: false,
    activeTab: "wife",
    authLoading: true,
    userDisplayName: "微信用户",
    householdId: "",
    householdName: "",
    householdRole: "member",
    households: [],
    newHouseholdName: "我的家庭",
    deletingHouseholdId: "",
    inviteReady: false,
    status: "正在微信登录",
    syncing: false,
    dateKey: todayKey(),
    meal: "dinner",
    category: "全部",
    menuMealFilter: "all",
    wishName: "",
    featuredIndex: 0,
    calendarOpen: false,
    calendarMonthKey: "",
    calendarTitle: "",
    calendarWeekdays: ["日", "一", "二", "三", "四", "五", "六"],
    calendarWeeks: [],
    mealSettingsOpen: false,
    menuOpen: false,
    recipeInput: "",
    recipeLoading: false,
    recipeVersionOpen: false,
    recipeVersionQuery: "",
    recipeVersionIndex: 0,
    recipeVersionChoices: [],
    recipeVersionRefreshing: false,
    detailOpen: false,
    detailDish: null,
    detailRecipeLoading: false,
    categories,
    menuDishes: [],
    managedDishes: [],
    activeMealItems: [],
    mealTabs: [],
    wifeMeals: [],
    husbandMeals: [],
    shoppingGroups: [],
    shoppingLeft: 0,
    notifyTemplateId: "",
    notifyCredits: 0,
    notifyText: "",
    photos: []
  },

  onLoad(options) {
    resetDevelopmentCacheOnce();
    this.enableShareMenu();
    this.state = this.loadLocalState();
    this.photoImages = {};
    this.hydratingPhotoKeys = new Set();
    this.resumingShareTasks = new Set();
    this.recipeRefreshes = new Set();
    this.remoteSaveTimer = null;
    const savedHousehold = wx.getStorageSync(HOUSEHOLD_KEY) || {};
    // A tab in the link (the order reminder opens the kitchen) wins once over the saved side.
    this.launchTab = normalizeTab(options.tab) || "";
    this.setData({
      activeTab: this.launchTab || "wife",
      status: "正在微信登录"
    });
    this.refreshView();
    this.initializeAccount({
      inviteToken: normalizeInviteToken(options.invite || ""),
      savedHousehold
    }).catch((error) => {
      this.setData({ authLoading: false, syncing: false, status: "登录失败" });
      showToast(error.message || "微信登录失败");
    });
  },

  onShow() {
    this.enableShareMenu();
    if (this.data.householdId) this.hydrateMealPhotosForDate(this.data.dateKey);
  },

  onPullDownRefresh() {
    if (!this.data.householdId) {
      wx.stopPullDownRefresh();
      return;
    }
    this.enterHousehold(
      { id: this.data.householdId, name: this.data.householdName, role: this.data.householdRole },
      { silent: true }
    ).finally(() => wx.stopPullDownRefresh());
  },

  enableShareMenu() {
    if (!wx.showShareMenu) return;
    wx.showShareMenu({
      withShareTicket: true,
      menus: ["shareAppMessage", "shareTimeline"],
      fail: () => wx.showShareMenu({ withShareTicket: true })
    });
  },

  /** The invite carries only the household; whoever opens it picks their own side. */
  onShareAppMessage() {
    const query = this.inviteToken ? `?invite=${encodeURIComponent(this.inviteToken)}` : "";
    return {
      title: `加入${this.data.householdName || "我的家庭"}，一起安排今天吃什么`,
      path: `/pages/home/index${query}`
    };
  },

  onShareTimeline() {
    return {
      title: "老婆点菜老公做",
      query: ""
    };
  },

  loadLocalState(storageKey = STORAGE_KEY) {
    try {
      const saved = wx.getStorageSync(storageKey);
      return normalizeAppState(compactStateForStorage(saved || createDefaultState()));
    } catch {
      return createDefaultState();
    }
  },

  persistState(options = {}) {
    this.state = normalizeAppState(this.state);
    this.saveLocalState(this.state);
    this.refreshView();
    if (options.remote !== false) this.queueRemoteSave();
  },

  saveLocalState(state) {
    const compacted = compactStateForStorage(state);
    const storageKey = this.activeStateStorageKey || STORAGE_KEY;
    try {
      wx.setStorageSync(storageKey, compacted);
    } catch {
      try {
        wx.removeStorageSync(storageKey);
        wx.setStorageSync(storageKey, compactStateForStorage(compacted, { stripAllImages: true }));
      } catch (error) {
        console.warn("本地状态保存失败", error);
      }
    }
  },

  queueRemoteSave() {
    if (!this.data.householdId) return;
    clearTimeout(this.remoteSaveTimer);
    this.remoteSaveTimer = setTimeout(() => {
      this.saveRemoteState().catch((error) => {
        this.setData({ status: "同步失败" });
        showToast(error.message || "同步失败");
      });
    }, 500);
  },

  async saveRemoteState() {
    if (!this.data.householdId) return;
    await requestApi("/api/miniprogram-state", {
      householdId: this.data.householdId,
      payload: compactStateForStorage(this.state, { stripLocalPhotoPaths: true })
    });
    this.setData({ status: "" });
  },

  refreshView() {
    const dateKey = this.data.dateKey;
    const plan = ensurePlan(this.state, dateKey);
    const preferredMeals = normalizeMealKeys(this.state.preferredMeals);
    const visibleMealKeys = mealOrder.filter(
      (meal) => preferredMeals.includes(meal) || mealItemCount(plan, meal) > 0
    );
    const activeMeal = visibleMealKeys.includes(this.data.meal)
      ? this.data.meal
      : visibleMealKeys[0] || preferredMeals[0] || "dinner";
    const elapsed = elapsedMeals(plan, dateKey).filter((meal) => visibleMealKeys.includes(meal));
    const elapsedSet = new Set(elapsed);
    const reopenedSet = new Set(
      mealOrder.filter(
        (meal) => plan.reopened[meal] && isMealTimeElapsed(meal, dateKey) && !plan.skipped[meal] && !mealItemCount(plan, meal)
      )
    );
    const pending = actionableUnresolvedMeals(plan, dateKey, new Date(), preferredMeals);
    const dishes = this.filteredDishes(activeMeal);
    const menuDishes = this.menuFilteredDishes();
    const featuredIndex = dishes.length ? Math.min(this.data.featuredIndex, dishes.length - 1) : 0;
    const activeDish = dishes[featuredIndex] || null;
    const orderVisible = canViewOrder(plan, dateKey);
    const activeTab = this.data.activeTab || "wife";
    const copy = sideCopyFor(this.data.role);
    const hasMenuDraft = selectedDishCount(plan) + wishCount(plan) > 0 || mealOrder.some((meal) => plan.skipped[meal]);
    const shopping = orderVisible ? aggregateShoppingList(this.state, plan) : [];
    const photos = (plan.afterPhotos || []).map((photo) => this.buildPhotoView(photo));
    const photoBusy = (plan.afterPhotos || []).some(
      (photo) => photo.analysisStatus === "loading" || photo.shareStatus === "loading"
    );
    const activeMealItems = this.buildMealItems(plan, activeMeal);
    const managedDishes = activeDishes(this.state)
      .slice()
      .sort((a, b) => (b.rating || 0) - (a.rating || 0) || String(a.name).localeCompare(String(b.name), "zh-CN"))
      .map((dish) => this.buildManagedDish(dish));

    this.setData({
      navTitle: this.data.householdName || "老婆点菜老公做",
      navSubtitle: this.data.householdId ? this.data.status : this.data.authLoading ? "正在认人…" : "先建个家，或者点开另一半发来的邀请",
      householdCover: this.state.householdCover || "",
      hasHouseholdCover: Boolean(this.state.householdCover),
      coverActionText: this.state.householdCover ? "换封面" : "加封面",
      accent: roleAccents[this.data.role] || "brand",
      roleLabel: roleLabels[this.data.role] || "还没选",
      showWife: activeTab === "wife",
      showHusband: activeTab === "husband",
      showMenu: activeTab === "menu",
      showOrderConfirmation: activeTab === "wife" && plan.submitted,
      showPhotoPanel: activeTab === "wife",
      dateTitle: dayLabel(dateKey),
      dateMeta: buildDateMeta(dateKey, plan, pending),
      meal: activeMeal,
      featuredIndex,
      editable: isEditableDate(dateKey),
      canSubmit: isEditableDate(dateKey) && !pending.length,
      pendingText: pending.map((meal) => mealLabels[meal]).join("、"),
      orderStatus: plan.submitted ? `${formatTime(plan.submittedAt)} 定好了` : pending.length ? `${pending.map((meal) => mealLabels[meal]).join("、")}还没想好` : "都想好了",
      submittedTimeText: formatTime(plan.submittedAt),
      cookConfirmedText: orderVisible && plan.cookConfirmedAt ? `${copy.confirmedNote} · ${formatTime(plan.cookConfirmedAt)}` : "",
      showCookConfirm: orderVisible && this.data.role !== "wife" && !plan.cookConfirmedAt && isEditableDate(dateKey),
      confirmationItemCount: selectedDishCount(plan) + wishCount(plan),
      mealTabs: visibleMealKeys.map((meal) => ({
        key: meal,
        label: mealLabels[meal],
        icon: mealIcons[meal],
        active: activeMeal === meal,
        skipped: plan.skipped[meal],
        elapsed: elapsedSet.has(meal),
        reopened: reopenedSet.has(meal),
        count: mealItemCount(plan, meal)
      })),
      preferredMealOptions: mealOrder.map((meal) => ({
        key: meal,
        label: mealLabels[meal],
        shortLabel: mealShortLabels[meal],
        selected: preferredMeals.includes(meal)
      })),
      menuMealFilterOptions: [
        { key: "all", label: "全部", selected: this.data.menuMealFilter === "all" },
        ...mealOrder.map((meal) => ({
          key: meal,
          label: mealLabels[meal],
          selected: this.data.menuMealFilter === meal
        }))
      ],
      activeMealLabel: mealLabels[activeMeal],
      activeMealSkipped: plan.skipped[activeMeal],
      activeMealElapsed: elapsedSet.has(activeMeal),
      activeMealReopened: reopenedSet.has(activeMeal),
      activeMealCount: mealItemCount(plan, activeMeal),
      activeMealItems,
      filteredDishes: dishes.map((dish, index) => this.buildDishThumb(dish, index, featuredIndex)),
      menuDishes: menuDishes.map((dish) => this.buildMenuDish(dish, plan, activeMeal)),
      managedDishes,
      activeDish: activeDish ? this.buildDishView(activeDish, plan, activeMeal) : null,
      selectedCurrent: Boolean(activeDish && plan[activeMeal].includes(activeDish.id)),
      wifeMeals: this.buildWifeMeals(plan, elapsedSet, visibleMealKeys),
      husbandMeals: this.buildHusbandMeals(plan, elapsedSet, visibleMealKeys),
      canViewOrder: orderVisible,
      canViewMenu: orderVisible || hasMenuDraft,
      isOrderer: this.data.role === "wife",
      copy,
      kitchenStatus: orderVisible ? copy.kitchenDone : hasMenuDraft ? copy.kitchenDraft : "还没点菜",
      shoppingEmptyText: orderVisible ? "今天不用买菜。" : copy.shoppingWaiting,
      shoppingGroups: groupedShoppingList(shopping).map((group) => ({
        group: group.group,
        items: group.items.map((item) => ({
          ...item,
          checked: Boolean(this.state.checkedItems[dateKey]?.[item.key]),
          amountText: formatShoppingAmount(item),
          sourcesText: Array.from(new Set(item.dishes)).join("、")
        }))
      })),
      shoppingLeft: shopping.filter((item) => !this.state.checkedItems[dateKey]?.[item.key]).length,
      notifyText: (this.notifyResults && this.notifyResults[dateKey]) || "",
      photoCount: photos.length,
      analyzedCount: photos.filter((photo) => photo.analysisStatus === "done" && photo.analysis).length,
      canUploadPhotos: canUploadMealPhotos(this.state, plan, dateKey),
      showUploadButton: isEditableDate(dateKey),
      photoPanelSubtitle: photos.length
        ? "再拍一张会替换掉这张"
        : "趁菜还满着拍，顺便估估热量",
      uploadPhotoText: photoBusy
        ? "正在看照片…"
        : photos.length
          ? "换一张"
          : "拍整桌",
      uploadPhotoHint: "估完热量会顺手做一张手账图",
      photos
    });
  },

  filteredDishes(meal = this.data.meal) {
    const category = this.data.category;
    return activeDishes(this.state)
      .filter((dish) => dish.meals.includes(meal))
      .filter((dish) => category === "全部" || dish.category === category)
      .sort((a, b) => (b.rating || 0) - (a.rating || 0) || (a.time || 0) - (b.time || 0));
  },

  menuFilteredDishes() {
    const filter = this.data.menuMealFilter;
    const category = this.data.category;
    return activeDishes(this.state)
      .filter((dish) => filter === "all" || dish.meals.includes(filter))
      .filter((dish) => category === "全部" || dish.category === category)
      .sort((a, b) => (b.rating || 0) - (a.rating || 0) || (a.time || 0) - (b.time || 0));
  },

  buildDishView(dish, plan, activeMeal = this.data.meal) {
    return {
      ...dish,
      imageSrc: dishImageSrc(dish),
      imageInitial: dish.name.slice(0, 1),
      ingredientText: (dish.ingredients || []).map(formatIngredient).slice(0, 8).join("、"),
      stepText: (dish.steps || []).slice(0, 3).join(" / "),
      palette: categoryClass(dish.category),
      selected: plan[activeMeal].includes(dish.id)
    };
  },

  buildDishThumb(dish, index, activeIndex) {
    return {
      id: dish.id,
      index,
      name: dish.name,
      imageSrc: dishImageSrc(dish),
      active: index === activeIndex,
      palette: categoryClass(dish.category)
    };
  },

  buildMenuDish(dish, plan, activeMeal = this.data.meal) {
    return {
      id: dish.id,
      name: dish.name,
      note: dish.note || "按家里口味调整。",
      category: dish.category,
      minutes: dish.time,
      imageSrc: dishImageSrc(dish),
      imageInitial: dish.name.slice(0, 1),
      ingredientText: (dish.ingredients || []).map(formatIngredient).slice(0, 6).join("、"),
      mealText: (dish.meals || []).map((meal) => mealLabels[meal]).join(" / "),
      selected: (plan[activeMeal] || []).includes(dish.id)
    };
  },

  buildMealItems(plan, meal) {
    const dishes = (plan[meal] || []).map((id) => {
      const dish = getDish(this.state, id);
      return dish
        ? {
            id,
            name: dish.name,
            minutes: dish.time || 20,
            ingredientCount: (dish.ingredients || []).length,
            imageSrc: dishImageSrc(dish),
            imageInitial: dish.name.slice(0, 1),
            canRemove: true,
            meal
          }
        : null;
    }).filter(Boolean);
    const wishes = wishesForMeal(plan, meal).map((wish) => {
      const view = this.buildWishView(wish);
      return {
        id: wish.id,
        name: view.recipeName,
        meta: view.hasRecipe ? `许愿「${wish.name}」` : view.statusText,
        wishTag: view.hasRecipe ? "下厨房推荐" : "",
        imageSrc: view.imageSrc,
        imageInitial: "愿",
        canRemove: false,
        isWish: true,
        searching: view.searching,
        hasRecipe: view.hasRecipe,
        recipeReady: view.recipeReady,
        meal
      };
    });
    return [...dishes, ...wishes];
  },

  buildWifeMeals(plan, elapsedSet = new Set(), visibleMealKeys = mealOrder) {
    return visibleMealKeys.map((meal) => {
      const ids = plan[meal] || [];
      const wishes = wishesForMeal(plan, meal);
      const items = ids.map((id) => {
        const dish = getDish(this.state, id);
        return dish
          ? {
              id,
              name: dish.name,
              imageSrc: dishImageSrc(dish),
              imageInitial: dish.name.slice(0, 1),
              ingredientText: (dish.ingredients || []).map(formatIngredient).slice(0, 5).join("、"),
              meal
            }
          : null;
      }).filter(Boolean);
      const wishViews = wishes.map((wish) => this.buildWishView(wish));
      const thumbs = [
        ...items.map((item) => ({ id: item.id, imageSrc: item.imageSrc, isWish: false })),
        ...wishViews.map((wish) => ({ id: wish.id, imageSrc: wish.imageSrc, isWish: true }))
      ];
      return {
        meal,
        label: mealLabels[meal],
        icon: mealIcons[meal],
        skipped: plan.skipped[meal],
        elapsed: elapsedSet.has(meal),
        empty: !ids.length && !wishes.length,
        count: thumbs.length,
        thumbs: thumbs.slice(0, SUMMARY_THUMB_LIMIT),
        moreCount: Math.max(0, thumbs.length - SUMMARY_THUMB_LIMIT),
        items,
        wishes: wishViews
      };
    });
  },

  buildHusbandMeals(plan, elapsedSet = new Set(), visibleMealKeys = mealOrder) {
    return visibleMealKeys.map((meal) => {
      const ids = plan[meal] || [];
      const wishes = wishesForMeal(plan, meal);
      return {
        meal,
        label: mealLabels[meal],
        icon: mealIcons[meal],
        skipped: plan.skipped[meal],
        elapsed: elapsedSet.has(meal),
        empty: !ids.length && !wishes.length,
        totalCount: ids.length + wishes.length,
        items: ids.map((id) => {
          const dish = getDish(this.state, id);
          if (!dish) return null;
          return {
            id,
            name: dish.name,
            category: dish.category,
            time: dish.time,
            imageSrc: dishImageSrc(dish),
            imageInitial: dish.name.slice(0, 1),
            sourceUrl: dish.sourceUrl || "",
            note: dish.note || "按家里口味调整。",
            minutes: dish.time || 20,
            ingredientCount: (dish.ingredients || []).length,
            ingredients: (dish.ingredients || []).map(formatIngredient),
            ingredientsText: (dish.ingredients || []).map(formatIngredient).join("、"),
            steps: (dish.steps || []).slice(0, 5),
            stepsText: (dish.steps || []).slice(0, 5).join(" / ")
          };
        }).filter(Boolean),
        wishes: wishes.map((wish) => this.buildWishView(wish))
      };
    });
  },

  buildWishView(wish) {
    const recipe = wish.recipe && typeof wish.recipe === "object" ? wish.recipe : {};
    const ingredients = Array.isArray(recipe.ingredients) ? recipe.ingredients.map(String).filter(Boolean) : [];
    const steps = Array.isArray(recipe.steps) ? recipe.steps.map(String).filter(Boolean) : [];
    return {
      id: wish.id,
      name: wish.name,
      meal: wish.meal,
      mealLabel: mealLabels[wish.meal],
      status: wish.status,
      statusText: wishStatusText(wish),
      searching: wish.status === "searching",
      hasRecipe: Boolean(recipe.name || recipe.sourceUrl),
      recipeReady: ingredients.length > 0 && steps.length > 0,
      recipeName: recipe.name || wish.name,
      imageSrc: imageSrcFromRaw(recipe.imageUrl || recipe.image),
      sourceUrl: recipe.sourceUrl || "",
      ratingText: recipe.searchRating ? `评分 ${recipe.searchRating}` : "",
      cookedText: recipe.searchCookedCount ? `${recipe.searchCookedCount} 人做过` : "",
      ingredientText: ingredients.slice(0, 10).join("、"),
      stepPreview: steps.slice(0, 3).map((text, index) => ({
        index: index + 1,
        text: cleanStepDisplayText(text)
      })),
      guideLabel: recipeGuideLabel(recipe.guideSource),
      error: wish.error || "暂时没找到参考菜谱。"
    };
  },

  buildManagedDish(dish) {
    return {
      id: dish.id,
      name: dish.name,
      category: dish.category || "家常菜",
      minutes: dish.time || 20,
      mealText: (dish.meals || []).map((meal) => mealShortLabels[meal]).join(" "),
      imageSrc: dishImageSrc(dish),
      imageInitial: dish.name.slice(0, 1),
      ingredientText: (dish.ingredients || []).map(formatIngredient).slice(0, 6).join("、") || "还没有原料清单",
      sourceUrl: dish.sourceUrl || ""
    };
  },

  buildDishDetail(dish, options = {}) {
    const steps = dishStepItems(dish);
    const visibleSteps = steps.length ? steps : fallbackStepsForDish(dish);
    const meals = normalizeMealKeys(dish.meals);
    return {
      id: dish.id,
      name: dish.name,
      category: dish.category || "家常菜",
      meta: `${dish.time || 20} 分钟 · ${dish.difficulty || "家常"}`,
      note: dish.note || "按家里口味调整。",
      imageSrc: dishImageSrc(dish),
      imageInitial: dish.name.slice(0, 1),
      sourceUrl: dish.sourceUrl || "",
      canRefreshImages: dishNeedsStepImageRefresh(dish),
      canEditMeals:
        options.canEditMeals !== false && this.data.activeTab === "menu" && Boolean(getDish(this.state, dish.id)),
      mealOptions: mealOrder.map((meal) => ({
        key: meal,
        label: mealLabels[meal],
        shortLabel: mealShortLabels[meal],
        selected: meals.includes(meal)
      })),
      guideLabel: recipeGuideLabel(dish.guideSource),
      ingredients: (dish.ingredients || []).map((item) => ({ text: formatIngredient(item) })),
      steps: visibleSteps.map((step, index) => ({
        index: index + 1,
        text: cleanStepDisplayText(step.text) || "打开下厨房查看完整步骤。",
        imageSrc: stepImageSrc(step)
      }))
    };
  },

  buildPhotoView(photo) {
    const originalImage = photo.localImagePath || photo.image || (this.photoImages && this.photoImages[photo.id]) || "";
    const displayImage = photo.shareImage || originalImage || "";
    const analysis = photo.analysis || null;
    const shareStartedAt = Date.parse(photo.shareStartedAt || "");
    const shareElapsedMs = shareStartedAt ? Date.now() - shareStartedAt : 0;
    const shareStillRunning =
      photo.shareStatus === "loading" &&
      Boolean(photo.shareTaskId) &&
      (!shareStartedAt || shareElapsedMs < SHARE_TASK_MAX_WAIT_MS);
    const recognizedNames = analysis
      ? Array.from(new Set((analysis.items || []).map((item) => String(item.label || "").trim()).filter(Boolean))).slice(0, 6)
      : [];
    return {
      ...photo,
      displayImage,
      isSharePreview: Boolean(photo.shareImage),
      missingPhotoText: photo.remoteStored ? "正在恢复当天照片" : "原图尚未恢复",
      targetLabel: recognizedNames.join("、") || (photo.analysisStatus === "loading" ? "正在识别照片内容" : "整桌照片"),
      timeText: formatTime(photo.createdAt),
      totalCalories: analysis ? Math.round(analysis.totalCalories || 0) : 0,
      confidenceText: analysis ? confidenceText(analysis.confidence) : "",
      analysisItems: analysis ? (analysis.items || []).slice(0, 5) : [],
      canSaveShare: Boolean(photo.shareImage),
      canGenerateShare: Boolean(analysis && !photo.shareImage && (originalImage || photo.remoteStored) && !shareStillRunning),
      generateShareText: photo.shareStatus === "failed" ? "重新生成分享图" : "生成分享图",
      failureText:
        photo.analysisStatus === "failed"
          ? `没估出来：${readablePhotoError(photo.analysisError)}`
          : photo.shareStatus === "failed" && !photo.shareImage && photo.shareError
            ? `分享图没做成：${readablePhotoError(photo.shareError)}`
            : "",
      shareEtaText: shareStillRunning ? "通常 1–3 分钟，关闭后重新打开也会继续" : "",
      statusText:
        shareStillRunning
          ? "正在美化照片并添加手账标注"
          : photo.analysisStatus === "loading"
            ? "正在按照片识别菜品和热量"
            : ""
    };
  },

  async initializeAccount({ inviteToken, savedHousehold }) {
    this.setData({ authLoading: true, syncing: true, status: "正在微信登录" });
    let account = wx.getStorageSync(AUTH_KEY) || null;
    let payload = null;
    if (account?.token) {
      try {
        payload = await requestApi("/api/households", { action: "list" });
      } catch {
        wx.removeStorageSync(AUTH_KEY);
        account = null;
      }
    }
    if (!account?.token) {
      account = await loginWithWechat();
      payload = await requestApi("/api/households", { action: "list" });
    }

    let households = Array.isArray(payload.households) ? payload.households : [];
    let activeHousehold = null;
    let useLegacyLocal = false;

    if (inviteToken) {
      const joined = await requestApi("/api/households", { action: "join", inviteToken });
      activeHousehold = joined.household;
      households = mergeHouseholdList(households, activeHousehold);
      showToast(`已加入${activeHousehold.name}`, "success");
    }

    const savedId = String(savedHousehold?.id || savedHousehold?.householdId || "").trim();
    if (!activeHousehold && savedId) activeHousehold = households.find((item) => item.id === savedId) || null;

    const legacyCode = normalizeLegacyHouseholdCode(savedHousehold?.code || "");
    if (!activeHousehold && legacyCode) {
      try {
        const claimed = await requestApi("/api/households", { action: "claimLegacy", code: legacyCode });
        activeHousehold = claimed.household;
        households = mergeHouseholdList(households, activeHousehold);
        useLegacyLocal = true;
      } catch (error) {
        if (!/已完成迁移/.test(error.message || "")) throw error;
      }
    }

    if (!activeHousehold && households.length === 1) activeHousehold = households[0];
    this.setData({
      authLoading: false,
      syncing: false,
      userDisplayName: payload.user?.displayName || account.user?.displayName || "微信用户",
      households,
      status: activeHousehold ? "正在同步家庭菜单" : "请选择或创建家庭"
    });
    if (activeHousehold) await this.enterHousehold(activeHousehold, { silent: true, useLegacyLocal });
    else this.refreshView();
  },

  onHouseholdNameInput(event) {
    this.setData({ newHouseholdName: event.detail.value });
  },

  async createHousehold() {
    this.setData({ syncing: true });
    try {
      const payload = await requestApi("/api/households", {
        action: "create",
        name: this.data.newHouseholdName
      });
      const households = mergeHouseholdList(this.data.households, payload.household);
      this.setData({ households, syncing: false });
      await this.enterHousehold(payload.household);
    } catch (error) {
      this.setData({ syncing: false });
      showToast(error.message || "家庭创建失败");
    }
  },

  selectHousehold(event) {
    const household = this.data.households.find((item) => item.id === event.currentTarget.dataset.id);
    if (household) this.enterHousehold(household);
  },

  deleteHousehold(event) {
    const household = this.data.households.find((item) => item.id === event.currentTarget.dataset.id);
    if (!household || household.role !== "owner" || this.data.deletingHouseholdId) return;
    wx.showModal({
      title: `删除“${household.name}”？`,
      content: "确认删除后，该家庭及其中的菜单、点餐记录和图片记录都会消失，且无法恢复。",
      confirmText: "确认删除",
      confirmColor: "#b6341f",
      cancelText: "取消",
      success: (result) => {
        if (result.confirm) this.confirmDeleteHousehold(household);
      }
    });
  },

  async confirmDeleteHousehold(household) {
    this.setData({ deletingHouseholdId: household.id, syncing: true });
    try {
      await requestApi("/api/households", {
        action: "delete",
        householdId: household.id
      });
      wx.removeStorageSync(`${STORAGE_KEY}:${household.id}`);
      const savedHousehold = wx.getStorageSync(HOUSEHOLD_KEY) || {};
      if (savedHousehold.id === household.id || savedHousehold.householdId === household.id) {
        wx.removeStorageSync(HOUSEHOLD_KEY);
      }
      this.setData({
        households: this.data.households.filter((item) => item.id !== household.id),
        deletingHouseholdId: "",
        syncing: false,
        status: "请选择或创建家庭"
      });
      showToast("家庭已删除", "success");
    } catch (error) {
      this.setData({ deletingHouseholdId: "", syncing: false });
      showToast(error.message || "删除失败");
    }
  },

  async enterHousehold(household, options = {}) {
    if (!household?.id) return;
    const switching = household.id !== this.data.householdId;
    this.setData({ syncing: true, status: "正在进入家庭菜单...", inviteReady: false });
    try {
      const payload = await requestApi("/api/miniprogram-state", { householdId: household.id });
      const storageKey = `${STORAGE_KEY}:${household.id}`;
      const scopedState = wx.getStorageSync(storageKey);
      const nextState = payload.payload
        ? normalizeAppState(payload.payload)
        : options.useLegacyLocal
          ? this.state
          : scopedState
            ? normalizeAppState(scopedState)
            : createDefaultState();
      this.activeStateStorageKey = storageKey;
      this.state = normalizeAppState(compactStateForStorage(nextState));
      this.saveLocalState(this.state);
      wx.setStorageSync(HOUSEHOLD_KEY, { id: household.id, name: household.name, role: household.role });
      this.setData({
        householdId: household.id,
        householdName: household.name,
        householdRole: household.role || "member",
        status: "",
        syncing: false
      });
      if (switching) this.applySavedRole(household.id);
      this.refreshView();
      this.hydrateMealPhotosForDate(this.data.dateKey);
      if (!payload.payload) await this.saveRemoteState();
      this.prepareHouseholdInvite();
      this.loadOrderNotifyStatus();
      if (!options.silent) showToast(`已进入${household.name}`, "success");
    } catch (error) {
      this.setData({ syncing: false, status: "连接失败" });
      showToast(error.message || "连接失败");
    }
  },

  async prepareHouseholdInvite() {
    if (!this.data.householdId) return;
    try {
      const payload = await requestApi("/api/households", {
        action: "invite",
        householdId: this.data.householdId
      });
      this.inviteToken = payload.inviteToken || "";
      this.setData({ inviteReady: Boolean(this.inviteToken) });
    } catch {
      this.inviteToken = "";
      this.setData({ inviteReady: false });
    }
  },

  async loadOrderNotifyStatus() {
    if (!this.data.householdId) return;
    try {
      const payload = await requestApi("/api/order-notify", { action: "status", householdId: this.data.householdId });
      this.setData({ notifyTemplateId: payload.templateId || "", notifyCredits: payload.credits || 0 });
    } catch (error) {
      console.warn("下单提醒状态读取失败", { message: error.message });
      this.setData({ notifyTemplateId: "", notifyCredits: 0 });
    }
  },

  /** Must stay synchronous up to wx.requestSubscribeMessage: WeChat only allows it inside a tap. */
  subscribeOrderNotify() {
    const templateId = this.data.notifyTemplateId;
    if (!templateId) return showToast("下单提醒还没开通");
    wx.requestSubscribeMessage({
      tmplIds: [templateId],
      success: async (result) => {
        if (result[templateId] !== "accept") return showToast("这次没开，下次也可以再点");
        try {
          await this.addNotifyCredit();
          showToast("好，她下单就提醒你", "success");
        } catch (error) {
          showToast(error.message || "提醒没开成");
        }
      },
      fail: (error) => showToast(error.errMsg || "提醒没开成")
    });
  },

  /**
   * Asked while she submits, so his answer (收到 / 接了许愿 / 这次不做) reaches her. Called inside the
   * submit tap for the same reason as subscribeOrderNotify; declining only means no push this time.
   */
  subscribeReplyNotify() {
    const templateId = this.data.notifyTemplateId;
    if (!templateId) return;
    wx.requestSubscribeMessage({
      tmplIds: [templateId],
      success: async (result) => {
        if (result[templateId] !== "accept") return;
        try {
          await this.addNotifyCredit();
        } catch (error) {
          showToast(`他回复时没法提醒你：${error.message}`);
        }
      },
      fail: (error) => console.warn("回复提醒订阅框没有弹出", { errMsg: error.errMsg })
    });
  },

  async addNotifyCredit() {
    const payload = await requestApi("/api/order-notify", { action: "subscribe", householdId: this.data.householdId });
    this.setData({ notifyCredits: payload.credits || 0 });
  },

  /** Tells her side what the cook decided. Saves first so the plan she opens matches the push. */
  async sendCookReply(dateKey, reply) {
    try {
      clearTimeout(this.remoteSaveTimer);
      await this.saveRemoteState();
      await requestApi("/api/order-notify", { action: "reply", householdId: this.data.householdId, dateKey, ...reply });
    } catch (error) {
      showToast(`没能告诉她：${error.message || "网络不太好"}`);
    }
  },

  confirmMenuReceived() {
    const dateKey = this.data.dateKey;
    const plan = ensurePlan(this.state, dateKey);
    if (!plan.submitted) return showToast("她还没定好菜单");
    // A quick second tap lands before the button re-renders; one answer per order is one push.
    if (plan.cookConfirmedAt) return showToast("已经告诉她了");
    plan.cookConfirmedAt = new Date().toISOString();
    this.persistState({ remote: false });
    this.sendCookReply(dateKey, { event: "confirmed" });
  },

  leaveHousehold() {
    wx.removeStorageSync(HOUSEHOLD_KEY);
    this.activeStateStorageKey = null;
    this.inviteToken = "";
    this.setData({
      householdId: "",
      householdName: "",
      householdRole: "member",
      role: "",
      identityPickerOpen: false,
      inviteReady: false,
      mealSettingsOpen: false,
      notifyTemplateId: "",
      notifyCredits: 0,
      status: "请选择或创建家庭"
    });
    this.refreshView();
  },

  /** Opens this phone's side of the household, or asks which side it is on first entry. */
  applySavedRole(householdId) {
    const role = savedRoles()[householdId] || "";
    // Submit results were written for the previous household and side; keyed only by date, they would leak.
    this.notifyResults = {};
    this.setData({
      role,
      activeTab: this.launchTab || role || "wife",
      identityPickerOpen: !role
    });
    this.launchTab = "";
  },

  openIdentityPicker() {
    this.setData({ identityPickerOpen: true, mealSettingsOpen: false });
  },

  closeIdentityPicker() {
    if (this.data.role) this.setData({ identityPickerOpen: false });
  },

  chooseRole(event) {
    const role = event.currentTarget.dataset.role;
    if (!roleLabels[role]) throw new Error(`unknown role ${role}`);
    wx.setStorageSync(IDENTITY_KEY, { ...savedRoles(), [this.data.householdId]: role });
    this.notifyResults = {};
    this.setData(
      { role, activeTab: role, identityPickerOpen: false, menuOpen: false, detailOpen: false },
      () => this.refreshView()
    );
  },

  switchTab(event) {
    const tab = event.currentTarget.dataset.tab || "wife";
    this.setData(
      { activeTab: tab, calendarOpen: false, mealSettingsOpen: false, menuOpen: false, detailOpen: false },
      () => this.refreshView()
    );
  },

  shiftDate(event) {
    const days = Number(event.currentTarget.dataset.days || 0);
    const date = dateFromKey(this.data.dateKey);
    date.setDate(date.getDate() + days);
    const dateKey = dateKeyFromDate(date);
    this.setData({ dateKey, featuredIndex: 0, menuOpen: false }, () => {
      this.refreshView();
      this.hydrateMealPhotosForDate(dateKey);
    });
  },

  goToday() {
    const dateKey = todayKey();
    this.setData({ dateKey, featuredIndex: 0, menuOpen: false }, () => {
      this.refreshView();
      this.hydrateMealPhotosForDate(dateKey);
    });
  },

  openCalendar() {
    const monthKey = this.data.dateKey.slice(0, 7);
    this.setData({ calendarOpen: true, ...this.calendarViewData(monthKey) });
  },

  closeCalendar() {
    this.setData({ calendarOpen: false });
  },

  shiftCalendarMonth(event) {
    const months = Number(event.currentTarget.dataset.months || 0);
    const date = dateFromKey(`${this.data.calendarMonthKey || this.data.dateKey.slice(0, 7)}-01`);
    date.setMonth(date.getMonth() + months);
    this.setData(this.calendarViewData(dateKeyFromDate(date).slice(0, 7)));
  },

  selectCalendarDate(event) {
    const dateKey = String(event.currentTarget.dataset.key || "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) return;
    this.setData({
      dateKey,
      calendarOpen: false,
      featuredIndex: 0,
      menuOpen: false,
      detailOpen: false
    }, () => {
      this.refreshView();
      this.hydrateMealPhotosForDate(dateKey);
    });
  },

  calendarViewData(monthKey) {
    const [year, month] = monthKey.split("-").map(Number);
    return {
      calendarMonthKey: monthKey,
      calendarTitle: `${year}年${month}月`,
      calendarWeeks: chunkCalendarWeeks(
        calendarDaysForMonth(monthKey, this.state.plans, this.data.dateKey, todayKey())
      )
    };
  },

  selectMeal(event) {
    this.setData({ meal: event.currentTarget.dataset.meal || "dinner", featuredIndex: 0 }, () => this.refreshView());
  },

  /** Summary rows sit below the fold, so picking one also brings its meal tab back into view. */
  jumpToMeal(event) {
    this.selectMeal(event);
    wx.pageScrollTo({ scrollTop: 0, duration: 200 });
  },

  openMealSettings() {
    this.setData({ mealSettingsOpen: true });
  },

  closeMealSettings() {
    this.setData({ mealSettingsOpen: false });
  },

  async changeHouseholdCover() {
    if (!this.data.householdId) return;
    try {
      await requirePrivacyAuthorization();
    } catch (error) {
      showToast(error.message);
      return;
    }
    wx.chooseMedia({
      count: 1,
      mediaType: ["image"],
      sourceType: ["album", "camera"],
      sizeType: ["compressed"],
      success: async (result) => {
        const filePath = result.tempFiles && result.tempFiles[0] && result.tempFiles[0].tempFilePath;
        if (!filePath) return;
        try {
          wx.showLoading({ title: "更新封面" });
          const cover = await this.coverFileToDataUrl(filePath);
          this.state.householdCover = cover;
          this.persistState();
          wx.hideLoading();
          showToast("封面已更新", "success");
        } catch (error) {
          wx.hideLoading();
          showToast(error.message || "封面更新失败");
        }
      }
    });
  },

  togglePreferredMeal(event) {
    const meal = event.currentTarget.dataset.meal;
    if (!mealOrder.includes(meal)) return;
    const current = normalizeMealKeys(this.state.preferredMeals);
    const selected = current.includes(meal);
    if (selected && current.length === 1) return showToast("至少留一顿吧");
    this.state.preferredMeals = selected
      ? current.filter((item) => item !== meal)
      : mealOrder.filter((item) => current.includes(item) || item === meal);
    this.persistState();
  },

  setCategory(event) {
    this.setData({ category: event.currentTarget.dataset.category || "全部", featuredIndex: 0 }, () => this.refreshView());
  },

  toggleSkip() {
    if (!isEditableDate(this.data.dateKey)) return showToast("过去的日子就不改啦");
    const plan = ensurePlan(this.state, this.data.dateKey);
    const meal = this.data.meal;
    plan.skipped[meal] = !plan.skipped[meal];
    if (plan.skipped[meal]) {
      plan.reopened[meal] = false;
      plan[meal] = [];
      plan.wishes = (plan.wishes || []).filter((wish) => wish.meal !== meal);
    } else if (elapsedMeals(plan, this.data.dateKey).includes(meal)) {
      plan.reopened[meal] = true;
    }
    markPlanDraft(plan);
    this.persistState();
  },

  reopenElapsedMeal() {
    if (!isEditableDate(this.data.dateKey)) return showToast("过去的日子就不改啦");
    const plan = ensurePlan(this.state, this.data.dateKey);
    plan.reopened[this.data.meal] = true;
    markPlanDraft(plan);
    this.persistState();
  },

  keepMealElapsed() {
    const plan = ensurePlan(this.state, this.data.dateKey);
    plan.reopened[this.data.meal] = false;
    markPlanDraft(plan);
    this.persistState();
  },

  prevDish() {
    const dishes = this.filteredDishes();
    if (!dishes.length) return;
    this.setData({ featuredIndex: (this.data.featuredIndex - 1 + dishes.length) % dishes.length }, () => this.refreshView());
  },

  nextDish() {
    const dishes = this.filteredDishes();
    if (!dishes.length) return;
    this.setData({ featuredIndex: (this.data.featuredIndex + 1) % dishes.length }, () => this.refreshView());
  },

  selectDish(event) {
    this.setData({ featuredIndex: Number(event.currentTarget.dataset.index || 0) }, () => this.refreshView());
  },

  openMenuSheet() {
    if (!isEditableDate(this.data.dateKey)) return showToast("过去的日子就不改啦");
    if (this.data.activeMealSkipped) return showToast("这顿说好不吃了，先点「还是要吃」");
    this.setData({ menuOpen: true, menuMealFilter: "all" }, () => this.refreshView());
  },

  closeMenuSheet() {
    this.setData({ menuOpen: false });
  },

  setMenuMealFilter(event) {
    const filter = event.currentTarget.dataset.meal || "all";
    if (filter !== "all" && !mealOrder.includes(filter)) return;
    this.setData({ menuMealFilter: filter }, () => this.refreshView());
  },

  addDishFromMenu(event) {
    if (!isEditableDate(this.data.dateKey)) return showToast("过去的日子就不改啦");
    const dishId = event.currentTarget.dataset.id;
    const dish = getDish(this.state, dishId);
    if (!dish) return;
    const plan = ensurePlan(this.state, this.data.dateKey);
    if (plan.skipped[this.data.meal]) return showToast("这顿说好不吃了，先点「还是要吃」");
    if (!plan[this.data.meal].includes(dishId)) {
      plan[this.data.meal].push(dishId);
      markPlanDraft(plan);
      this.persistState();
      showToast(`已加入：${dish.name}`, "success");
      return;
    }
    showToast("这道菜已经加入了");
  },

  editMenuFromKitchen() {
    this.setData({ activeTab: "wife" }, () => this.refreshView());
  },

  goMenuManager() {
    this.setData({ activeTab: "menu", menuOpen: false, detailOpen: false }, () => this.refreshView());
  },

  openDishDetail(event) {
    const dishId = event.currentTarget.dataset.id;
    const dish = getDish(this.state, dishId);
    if (!dish) return;
    this.setData({
      detailOpen: true,
      detailDish: this.buildDishDetail(dish),
      detailRecipeLoading: false
    });
    if (dishNeedsStepImageRefresh(dish)) this.refreshDishRecipe(dishId);
  },

  refreshDishRecipeByTap(event) {
    this.refreshDishRecipe(event.currentTarget.dataset.id, { showResult: true });
  },

  async refreshDishRecipe(dishId, options = {}) {
    if (!dishId || this.recipeRefreshes.has(dishId)) return;
    const index = (this.state.dishes || []).findIndex((item) => item.id === dishId);
    const dish = index >= 0 ? this.state.dishes[index] : null;
    if (!dish?.sourceUrl) return;

    this.recipeRefreshes.add(dishId);
    if (this.data.detailOpen && this.data.detailDish?.id === dishId) {
      this.setData({ detailRecipeLoading: true });
    }
    try {
      const payload = await requestApi("/api/import-recipe", {
        url: dish.sourceUrl,
        includeImages: false,
        includeStepImages: false
      });
      const nextDish = mergeDishRecipeData(dish, payload.recipe);
      if (dishStepImageCount(nextDish) > dishStepImageCount(dish)) {
        this.state.dishes[index] = nextDish;
        this.persistState();
        if (this.data.detailOpen && this.data.detailDish?.id === dishId) {
          this.setData({ detailDish: this.buildDishDetail(nextDish) });
        }
        showToast("已补齐图文步骤", "success");
      } else if (options.showResult) {
        showToast("暂时没有读到步骤图");
      }
    } catch (error) {
      if (options.showResult) showToast(error.message || "图文步骤更新失败");
    } finally {
      this.recipeRefreshes.delete(dishId);
      if (this.data.detailOpen && this.data.detailDish?.id === dishId) {
        this.setData({ detailRecipeLoading: false });
      }
    }
  },

  openPickDetail(event) {
    if (event.currentTarget.dataset.wish) return this.openWishDetail(event);
    return this.openDishDetail(event);
  },

  openWishDetail(event) {
    const found = this.findWishLocation(event.currentTarget.dataset.id);
    if (!found?.wish?.recipe) return showToast("做法还在整理中");
    const dish = dishFromRecipe(found.wish.recipe, found.wish.name);
    dish.meals = [found.wish.meal];
    dish.note = found.wish.recipe.note || "根据下厨房菜谱整理的家庭参考做法。";
    dish.guideSource = found.wish.recipe.guideSource || "";
    this.setData({ detailOpen: true, detailDish: this.buildDishDetail(dish, { canEditMeals: false }) });
  },

  toggleDishMeal(event) {
    const dishId = this.data.detailDish?.id;
    const meal = event.currentTarget.dataset.meal;
    const dish = getDish(this.state, dishId);
    if (!dish || !mealOrder.includes(meal)) return;
    const current = normalizeMealKeys(dish.meals);
    const selected = current.includes(meal);
    if (selected && current.length === 1) return showToast("至少选择一个适合餐次");
    dish.meals = selected
      ? current.filter((item) => item !== meal)
      : mealOrder.filter((item) => current.includes(item) || item === meal);
    this.persistState();
    this.setData({ detailDish: this.buildDishDetail(getDish(this.state, dishId)) });
  },

  closeDishDetail() {
    this.setData({ detailOpen: false, detailDish: null, detailRecipeLoading: false });
  },

  noop() {},

  addDish() {
    if (!isEditableDate(this.data.dateKey)) return showToast("过去的日子就不改啦");
    const dish = this.data.activeDish;
    if (!dish) return;
    const plan = ensurePlan(this.state, this.data.dateKey);
    if (plan.skipped[this.data.meal]) return showToast("这顿说好不吃了，先点「还是要吃」");
    if (!plan[this.data.meal].includes(dish.id)) {
      plan[this.data.meal].push(dish.id);
      markPlanDraft(plan);
      this.persistState();
      showToast(`已加入：${dish.name}`, "success");
    }
  },

  removeDish(event) {
    if (!isEditableDate(this.data.dateKey)) return showToast("过去的日子就不改啦");
    const dishId = event.currentTarget.dataset.id;
    const meal = event.currentTarget.dataset.meal || this.data.meal;
    const plan = ensurePlan(this.state, this.data.dateKey);
    plan[meal] = (plan[meal] || []).filter((id) => id !== dishId);
    markPlanDraft(plan);
    this.persistState();
  },

  randomDish() {
    if (!isEditableDate(this.data.dateKey)) return showToast("过去的日子就不改啦");
    const dishes = this.filteredDishes();
    if (!dishes.length) return showToast("这顿还没有能选的菜");
    const index = Math.floor(Math.random() * dishes.length);
    const dish = dishes[index];
    const plan = ensurePlan(this.state, this.data.dateKey);
    if (plan.skipped[this.data.meal]) return showToast("这顿说好不吃了，先点「还是要吃」");
    if (!plan[this.data.meal].includes(dish.id)) {
      plan[this.data.meal].push(dish.id);
      markPlanDraft(plan);
      this.setData({ featuredIndex: index }, () => this.persistState());
      showToast(`已加入：${dish.name}`, "success");
      return;
    }
    this.setData({ featuredIndex: index }, () => this.refreshView());
    showToast("这道菜已经加入了");
  },

  onWishNameInput(event) {
    this.setData({ wishName: event.detail.value });
  },

  onRecipeInput(event) {
    this.setData({ recipeInput: event.detail.value });
  },

  /**
   * A link names one recipe, so it goes straight into the menu. A dish name has several versions on
   * Xiachufang (臭豆腐 can be fried, steamed or Changsha style), so those open a sheet to pick one first.
   */
  async importRecipe() {
    const input = String(this.data.recipeInput || "").trim();
    if (!input) return showToast("贴个下厨房链接，或者写个菜名");
    this.setData({ recipeLoading: true });
    try {
      if (/^https?:\/\//i.test(input)) {
        const payload = await requestApi("/api/import-recipe", { url: input, includeImages: false, includeStepImages: false });
        this.addDishToMenu(dishFromRecipe(payload.recipe, input));
        return;
      }
      const payload = await requestApi("/api/search-recipe", { query: input, includeImages: false, includeStepImages: false });
      if (!Array.isArray(payload.versions) || !payload.versions.length) {
        throw new Error("找菜服务没有返回可选的做法，请稍后再试");
      }
      this.recipeVersionSeenUrls = [];
      this.showRecipeVersions(input, payload.versions);
    } catch (error) {
      showToast(error.message || "导入失败");
    } finally {
      this.setData({ recipeLoading: false });
    }
  },

  showRecipeVersions(query, versions) {
    this.pendingRecipeDishes = versions.map((recipe) => dishFromRecipe(recipe, query));
    this.recipeVersionSeenUrls = [
      ...(this.recipeVersionSeenUrls || []),
      ...this.pendingRecipeDishes.map((dish) => dish.sourceUrl).filter(Boolean)
    ];
    this.setData({
      recipeVersionOpen: true,
      recipeVersionQuery: query,
      recipeVersionIndex: 0,
      recipeVersionChoices: this.pendingRecipeDishes.map(recipeVersionView)
    });
  },

  /** 换一批: asks for versions of the same dish other than every one already shown in this sheet. */
  async refreshRecipeVersions() {
    if (this.data.recipeVersionRefreshing) return;
    const query = this.data.recipeVersionQuery;
    this.setData({ recipeVersionRefreshing: true });
    try {
      const payload = await requestApi("/api/search-recipe", {
        query,
        excludeUrls: this.recipeVersionSeenUrls || [],
        includeImages: false,
        includeStepImages: false
      });
      if (!Array.isArray(payload.versions) || !payload.versions.length) {
        throw new Error("找菜服务没有返回可选的做法，请稍后再试");
      }
      if (!this.data.recipeVersionOpen || this.data.recipeVersionQuery !== query) return;
      this.showRecipeVersions(query, payload.versions);
    } catch (error) {
      showToast(error.message || "没换到新的做法");
    } finally {
      this.setData({ recipeVersionRefreshing: false });
    }
  },

  chooseRecipeVersion(event) {
    this.setData({ recipeVersionIndex: Number(event.currentTarget.dataset.index) });
  },

  confirmRecipeVersion() {
    const dish = (this.pendingRecipeDishes || [])[this.data.recipeVersionIndex];
    if (!dish) throw new Error(`没有第 ${this.data.recipeVersionIndex + 1} 种做法可加`);
    this.closeRecipeVersions();
    this.addDishToMenu(dish);
  },

  closeRecipeVersions() {
    this.pendingRecipeDishes = [];
    this.recipeVersionSeenUrls = [];
    this.setData({ recipeVersionOpen: false, recipeVersionChoices: [], recipeVersionIndex: 0 });
  },

  addDishToMenu(dish) {
    const index = (this.state.dishes || []).findIndex((item) =>
      dish.sourceUrl ? item.sourceUrl === dish.sourceUrl : String(item.name || "") === dish.name
    );
    if (index >= 0) {
      // A dish deleted earlier comes back; to the person adding it, it is new.
      showToast(this.state.dishes[index].archived ? "已加进菜单" : "已更新菜单", "success");
      this.state.dishes[index] = { ...this.state.dishes[index], ...dish, id: this.state.dishes[index].id, archived: false };
    } else {
      this.state.dishes = [dish, ...(this.state.dishes || [])];
      showToast("已加进菜单", "success");
    }
    this.setData({ recipeInput: "" });
    this.persistState();
  },

  async copyRecipeSource(event) {
    const url = event.currentTarget.dataset.url;
    if (!url) return showToast("没有来源链接");
    try {
      await requirePrivacyAuthorization();
      wx.setClipboardData({ data: url, success: () => showToast("已复制下厨房链接", "success") });
    } catch (error) {
      showToast(error.message);
    }
  },

  removeManagedDish(event) {
    const dishId = event.currentTarget.dataset.id;
    const index = (this.state.dishes || []).findIndex((dish) => dish.id === dishId);
    if (index < 0) return;
    const dishName = this.state.dishes[index].name || "这道菜";
    wx.showModal({
      title: "删除这道菜？",
      content: `将从我的菜单移除「${dishName}」，并从已有点菜草稿里清掉。`,
      confirmText: "删除",
      confirmColor: "#b6341f",
      cancelText: "取消",
      success: (result) => {
        if (!result.confirm) return;
        this.state.dishes[index] = { ...this.state.dishes[index], archived: true };
        Object.keys(this.state.plans || {}).forEach((dateKey) => {
          const plan = ensurePlan(this.state, dateKey);
          mealOrder.forEach((meal) => {
            plan[meal] = (plan[meal] || []).filter((id) => id !== dishId);
          });
        });
        this.persistState();
        showToast("已从菜单移除", "success");
      }
    });
  },

  addWish() {
    const name = this.data.wishName.trim();
    if (!name) return showToast("想吃啥？先写个菜名");
    const plan = ensurePlan(this.state, this.data.dateKey);
    if (plan.skipped[this.data.meal]) return showToast("这顿说好不吃了，先点「还是要吃」");
    if (wishesForMeal(plan, this.data.meal).some((wish) => wish.name === name)) {
      return showToast("这道许愿菜已经点过了");
    }
    const dateKey = this.data.dateKey;
    const wish = {
      id: `wish-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      meal: this.data.meal,
      name,
      note: "",
      status: "searching",
      createdAt: new Date().toISOString(),
      searchStartedAt: new Date().toISOString(),
      recipe: null,
      seenRecipeNames: [],
      error: ""
    };
    plan.wishes = [
      wish,
      ...(plan.wishes || [])
    ];
    markPlanDraft(plan);
    this.setData({ wishName: "" });
    this.persistState();
    showToast(`正在找：${name}`);
    this.searchWishRecipe(dateKey, wish.id);
  },

  async searchWishRecipe(dateKey, wishId, options = {}) {
    const current = this.findWishLocation(wishId, dateKey);
    if (!current) return;
    current.wish.status = "searching";
    current.wish.error = "";
    current.wish.searchStartedAt = new Date().toISOString();
    this.persistState();
    try {
      const payload = await requestApi("/api/search-recipe", {
        query: current.wish.name,
        alternative: options.alternative === true,
        excludeNames: current.wish.seenRecipeNames || [],
        includeImages: false,
        includeStepImages: false
      });
      const latest = this.findWishLocation(wishId, dateKey);
      if (!latest) return;
      latest.wish.status = "found";
      latest.wish.recipe = payload.recipe || null;
      latest.wish.seenRecipeNames = rememberRecipeName(
        latest.wish.seenRecipeNames,
        latest.wish.recipe?.name
      );
      latest.wish.error = "";
      latest.wish.searchStartedAt = "";
      this.persistState();
      showToast(`已找到：${latest.wish.recipe?.name || latest.wish.name}`, "success");
    } catch (error) {
      const latest = this.findWishLocation(wishId, dateKey);
      if (!latest) return;
      latest.wish.status = "failed";
      latest.wish.error = error.message || "没找到参考菜谱";
      latest.wish.searchStartedAt = "";
      this.persistState();
      showToast(latest.wish.error);
    }
  },

  findWishLocation(wishId, preferredDateKey = this.data.dateKey) {
    const keys = [preferredDateKey, ...Object.keys(this.state.plans || {}).filter((key) => key !== preferredDateKey)];
    for (const dateKey of keys) {
      const plan = ensurePlan(this.state, dateKey);
      const wish = (plan.wishes || []).find((item) => item.id === wishId);
      if (wish) return { dateKey, plan, wish };
    }
    return null;
  },

  retryWishSearch(event) {
    const wishId = event.currentTarget.dataset.id;
    const found = this.findWishLocation(wishId);
    if (!found) return;
    found.wish.seenRecipeNames = rememberRecipeName(
      found.wish.seenRecipeNames,
      found.wish.recipe?.name || found.wish.name
    );
    found.wish.recipe = null;
    this.searchWishRecipe(found.dateKey, wishId, { alternative: true });
  },

  declineWish(event) {
    const found = this.findWishLocation(event.currentTarget.dataset.id);
    if (!found) return;
    found.wish.status = "declined";
    found.wish.error = "";
    found.wish.searchStartedAt = "";
    markPlanDraft(found.plan);
    if (this.data.role === "wife") {
      this.persistState();
    } else {
      this.persistState({ remote: false });
      this.sendCookReply(found.dateKey, { event: "wish-declined", wishName: found.wish.name, meal: found.wish.meal });
    }
    showToast(`好，${found.wish.name}${sideCopyFor(this.data.role).wishDecline}`);
  },

  acceptWish(event) {
    const found = this.findWishLocation(event.currentTarget.dataset.id);
    if (!found || !found.wish.recipe) return showToast("还没有可用的参考菜谱");
    const dish = dishFromRecipe(found.wish.recipe, found.wish.name);
    dish.meals = [found.wish.meal];
    dish.difficulty = "挑战菜";
    dish.note = found.wish.note ? `老婆许愿：${found.wish.note}` : "老婆许愿菜，按下厨房做法尝试。";
    const existing = activeDishes(this.state).find(
      (item) => item.name === dish.name || (item.sourceUrl && item.sourceUrl === dish.sourceUrl)
    );
    const dishId = existing ? existing.id : dish.id;
    if (existing && !existing.meals.includes(found.wish.meal)) existing.meals.push(found.wish.meal);
    if (!existing) this.state.dishes = [dish, ...(this.state.dishes || [])];
    if (!found.plan[found.wish.meal].includes(dishId)) found.plan[found.wish.meal].push(dishId);
    // The wish becomes its dish in the same meal, so a submitted order stays submitted and its shopping list stays.
    found.plan.wishes = found.plan.wishes.filter((wish) => wish.id !== found.wish.id);
    if (this.data.role === "wife") {
      this.persistState();
    } else {
      this.persistState({ remote: false });
      this.sendCookReply(found.dateKey, { event: "wish-accepted", wishName: found.wish.name, meal: found.wish.meal });
    }
    showToast(`已加进菜单：${dish.name}`, "success");
  },

  submitOrder() {
    if (!isEditableDate(this.data.dateKey)) return showToast("过去的日子就不改啦");
    const plan = ensurePlan(this.state, this.data.dateKey);
    const preferredMeals = normalizeMealKeys(this.state.preferredMeals);
    applyPreferredMealSkips(plan, preferredMeals);
    const pending = actionableUnresolvedMeals(plan, this.data.dateKey, new Date(), preferredMeals);
    if (pending.length) return showToast(`还有 ${pending.map((meal) => mealLabels[meal]).join("、")} 未决定`);
    if (this.data.role === "wife") this.subscribeReplyNotify();
    plan.submitted = true;
    plan.submittedAt = new Date().toISOString();
    plan.notificationUnread = true;
    // He knows his own order, so it counts as received; only her submit waits for his 收到.
    plan.cookConfirmedAt = this.data.role === "wife" ? null : plan.submittedAt;
    this.persistState({ remote: false });
    this.notifyKitchen(this.data.dateKey);
  },

  async notifyKitchen(dateKey) {
    const copy = sideCopyFor(this.data.role);
    this.notifyResults = this.notifyResults || {};
    this.notifyResults[dateKey] = copy.notifySending;
    this.refreshView();
    try {
      clearTimeout(this.remoteSaveTimer);
      await this.saveRemoteState();
      // The order push is worded for the cook and opens his kitchen. Sent from his phone it would reach her
      // instead and spend the credit she gave for his reply, so his own submit only saves.
      if (this.data.role === "wife") {
        const result = await requestApi("/api/order-notify", {
          action: "notify",
          householdId: this.data.householdId,
          dateKey
        });
        this.notifyResults[dateKey] = !result.enabled
          ? copy.notifyDisabled
          : result.sent
            ? copy.notifySent
            : result.waiting
              ? copy.notifyOff
              : copy.notifyAlone;
      } else {
        this.notifyResults[dateKey] = copy.notifySent;
      }
    } catch (error) {
      this.notifyResults[dateKey] = `提醒没发出去：${error.message || "网络不太好"}`;
    }
    this.refreshView();
  },

  toggleShoppingItem(event) {
    const key = String(event.currentTarget.dataset.key || "");
    if (!key) return;
    const dateKey = this.data.dateKey;
    ensurePlan(this.state, dateKey);
    const checked = this.state.checkedItems[dateKey];
    if (checked[key]) delete checked[key];
    else checked[key] = true;
    this.persistState();
  },

  wishMoreActions(event) {
    const wishId = event.currentTarget.dataset.id;
    const found = this.findWishLocation(wishId);
    if (!found) return;
    const sourceUrl = found.wish.recipe?.sourceUrl || "";
    const actions = [
      { label: "换一个做法", run: () => this.retryWishSearch({ currentTarget: { dataset: { id: wishId } } }) },
      { label: sideCopyFor(this.data.role).wishDecline, run: () => this.declineWish({ currentTarget: { dataset: { id: wishId } } }) },
      ...(sourceUrl
        ? [{ label: "复制下厨房链接", run: () => this.copyRecipeSource({ currentTarget: { dataset: { url: sourceUrl } } }) }]
        : [])
    ];
    wx.showActionSheet({
      itemList: actions.map((action) => action.label),
      success: (result) => actions[result.tapIndex].run()
    });
  },

  editSubmittedOrder() {
    if (this.notifyResults) delete this.notifyResults[this.data.dateKey];
    const plan = ensurePlan(this.state, this.data.dateKey);
    markPlanDraft(plan);
    this.persistState();
  },

  goKitchenAfterOrder() {
    this.setData({ activeTab: "husband", menuOpen: false, detailOpen: false }, () => this.refreshView());
  },

  async copyShoppingList() {
    const plan = ensurePlan(this.state, this.data.dateKey);
    const checked = this.state.checkedItems[this.data.dateKey] || {};
    const shopping = aggregateShoppingList(this.state, plan).filter((item) => !checked[item.key]);
    if (!shopping.length) return showToast("都买齐了");
    const lines = shopping.map((item) => `${item.name} ${formatShoppingAmount(item)}`);
    try {
      await requirePrivacyAuthorization();
      wx.setClipboardData({ data: [`${dayLabel(this.data.dateKey)}还要买`, ...lines].join("\n") });
    } catch (error) {
      showToast(error.message);
    }
  },

  async uploadMealPhoto() {
    const dateKey = this.data.dateKey;
    const plan = ensurePlan(this.state, dateKey);
    if (!canUploadMealPhotos(this.state, plan, dateKey)) {
      if (!isEditableDate(dateKey)) showToast("历史日期不能再上传照片");
      else showToast("当前照片还在处理中");
      return;
    }
    const hasPreviousPhoto = Boolean((plan.afterPhotos || []).length);
    try {
      await requirePrivacyAuthorization();
    } catch (error) {
      showToast(error.message);
      return;
    }
    const confirmed = hasPreviousPhoto
      ? await this.confirmPhotoReplacement()
      : await this.confirmAiPhotoProcessing("继续上传");
    if (!confirmed) return;
    wx.chooseMedia({
      count: 1,
      mediaType: ["image"],
      sourceType: ["album", "camera"],
      sizeType: ["compressed"],
      success: async (result) => {
        const filePath = result.tempFiles && result.tempFiles[0] && result.tempFiles[0].tempFilePath;
        if (!filePath) {
          showToast("没有读取到所选照片，请重新选择");
          return;
        }
        // The system picker hides the page and onShow rebuilds state.plans, so read the plan again here:
        // the one captured before the picker is detached, and a photo written to it is lost without a request.
        const currentPlan = ensurePlan(this.state, dateKey);
        const previousPhotos = [...(currentPlan.afterPhotos || [])];
        const photoId = `photo-${Date.now()}-${Math.random().toString(16).slice(2)}`;
        const photo = {
          id: photoId,
          dateKey,
          image: "",
          localImagePath: filePath,
          imageOmitted: true,
          createdAt: new Date().toISOString(),
          analysisStatus: "loading",
          shareStatus: "idle",
          shareTaskId: "",
          remoteStored: false,
          shareStored: false
        };
        previousPhotos.forEach((item) => this.discardPhotoAssets(item));
        currentPlan.afterPhotos = [photo];
        this.refreshView();
        showToast("照片已选择，正在识别");
        this.persistState();
        // The card sits at the bottom of the page; bring it into view so the progress is visible.
        this.setData({}, () => wx.pageScrollTo({ selector: ".photo-card", offsetTop: -24, duration: 300 }));
        this.analyzeMealPhoto(photo.id, { filePath });
        this.imageFileToDataUrl(filePath)
          .then((image) => {
            this.photoImages[photo.id] = image;
            return this.dataUrlToLocalImageFile(image, photoId);
          })
          .then((localImagePath) => {
            if (localImagePath) this.patchPhoto(photo.id, { localImagePath }, photo.dateKey);
          })
          .catch((error) => console.warn("餐桌照片本地缓存失败", error));
      },
      fail: (error) => {
        if (!/cancel/i.test(String(error.errMsg || ""))) showToast(error.errMsg || "照片选择失败");
      }
    });
  },

  /**
   * One dialog only: iOS drops a second wx.showModal opened while the first is closing,
   * which made 换一张 silently do nothing. The AI notice rides along until it was agreed once.
   */
  confirmPhotoReplacement() {
    const consented = Boolean(wx.getStorageSync(AI_PHOTO_CONSENT_KEY));
    return new Promise((resolve) => {
      wx.showModal({
        title: "换一张照片？",
        content: consented ? PHOTO_REPLACE_NOTICE : `${PHOTO_REPLACE_NOTICE}\n\n${AI_PHOTO_NOTICE}`,
        confirmText: "换一张",
        confirmColor: "#b6341f",
        cancelText: "保留原图",
        success: (result) => {
          if (result.confirm) wx.setStorageSync(AI_PHOTO_CONSENT_KEY, true);
          resolve(Boolean(result.confirm));
        },
        fail: (error) => {
          console.warn("换照片确认框没有弹出", { errMsg: error.errMsg });
          resolve(false);
        }
      });
    });
  },

  discardPhotoAssets(photo) {
    if (!photo) return;
    if (this.photoImages) delete this.photoImages[photo.id];
    const filePath = String(photo.localImagePath || "");
    if (!filePath || !filePath.startsWith(wx.env.USER_DATA_PATH)) return;
    wx.getFileSystemManager().unlink({ filePath, fail() {} });
  },

  dataUrlToLocalImageFile(dataUrl, photoId) {
    return new Promise((resolve, reject) => {
      const match = /^data:image\/(jpeg|jpg|png|webp);base64,(.+)$/i.exec(String(dataUrl || ""));
      if (!match) {
        resolve(String(dataUrl || ""));
        return;
      }
      const ext = match[1].toLowerCase() === "png" ? "png" : "jpg";
      const safeId = String(photoId || Date.now()).replace(/[^a-z0-9_-]/gi, "-");
      const filePath = `${wx.env.USER_DATA_PATH}/meal-${safeId}.${ext}`;
      wx.getFileSystemManager().writeFile({
        filePath,
        data: match[2],
        encoding: "base64",
        success: () => resolve(filePath),
        fail: reject
      });
    });
  },

  imageFileToDataUrl(filePath) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const readImage = (targetPath) => {
        if (settled) return;
        try {
          const fs = wx.getFileSystemManager();
          const base64 = fs.readFileSync(targetPath || filePath, "base64");
          if (!base64) throw new Error("图片读取失败");
          if (base64.length > 2_300_000) throw new Error("照片太大，请裁剪后重新上传");
          settled = true;
          clearTimeout(timeoutId);
          resolve(`data:image/jpeg;base64,${base64}`);
        } catch (error) {
          settled = true;
          clearTimeout(timeoutId);
          reject(error);
        }
      };
      const timeoutId = setTimeout(() => readImage(filePath), 12_000);
      try {
        wx.compressImage({
          src: filePath,
          quality: 64,
          compressedWidth: 1600,
          compressedHeight: 1600,
          success: (compressed) => readImage(compressed.tempFilePath || filePath),
          fail: () => readImage(filePath)
        });
      } catch {
        readImage(filePath);
      }
    });
  },

  coverFileToDataUrl(filePath) {
    return new Promise((resolve, reject) => {
      const readCover = (targetPath) => {
        try {
          const base64 = wx.getFileSystemManager().readFileSync(targetPath || filePath, "base64");
          if (!base64) throw new Error("封面读取失败");
          if (Math.ceil(base64.length * 0.75) > MAX_HOUSEHOLD_COVER_BYTES) {
            throw new Error("封面图片太大，请换一张更简洁的照片");
          }
          resolve(`data:image/jpeg;base64,${base64}`);
        } catch (error) {
          reject(error);
        }
      };
      wx.compressImage({
        src: filePath,
        quality: 64,
        compressedWidth: 1200,
        compressedHeight: 720,
        success: (compressed) => readCover(compressed.tempFilePath || filePath),
        fail: () => readCover(filePath)
      });
    });
  },

  localImageFileToDataUrl(filePath) {
    return new Promise((resolve, reject) => {
      try {
        const base64 = wx.getFileSystemManager().readFileSync(filePath, "base64");
        if (!base64) throw new Error("图片读取失败");
        resolve(`data:image/jpeg;base64,${base64}`);
      } catch (error) {
        reject(error);
      }
    });
  },

  async analyzeMealPhoto(photoId, options = {}) {
    const currentPlan = ensurePlan(this.state, this.data.dateKey);
    const currentPhoto = (currentPlan.afterPhotos || []).find((item) => item.id === photoId);
    const dateKey = currentPhoto?.dateKey || this.data.dateKey;
    const plan = ensurePlan(this.state, dateKey);
    const photo = (plan.afterPhotos || []).find((item) => item.id === photoId);
    if (!photo) {
      console.warn("餐桌照片记录不在当前状态里，没有发起识别", { photoId, dateKey });
      showToast("没有找到这张照片，请重新上传");
      return;
    }
    const image = options.filePath
      ? ""
      : (this.photoImages && this.photoImages[photoId]) ||
        photo.image ||
        (photo.localImagePath ? await this.localImageFileToDataUrl(photo.localImagePath).catch(() => "") : "");
    if (!options.filePath && !image) {
      this.patchPhoto(photoId, {
        analysisStatus: photo.analysis ? "done" : "failed",
        analysisError: "原图没有保存在本地，请重新上传后估算",
        shareStatus: "idle"
      }, dateKey);
      showToast("原图没有保存在本地，请重新上传");
      return;
    }
    try {
      this.patchPhoto(photoId, { analysisStatus: "loading", analysisError: "" }, dateKey);
      const requestData = {
        householdId: this.data.householdId,
        dateKey,
        photoId,
        includeShareImage: true
      };
      const payload = options.filePath
        ? await requestImageFile("/api/analyze-meal-photo", options.filePath, requestData)
        : await requestApi("/api/analyze-meal-photo", { ...requestData, image });
      const shareRunning = Boolean(payload.shareTaskId) && ["PENDING", "RUNNING"].includes(payload.shareStatus);
      this.patchPhoto(photoId, {
        analysis: payload.analysis,
        analysisStatus: "done",
        analysisError: "",
        shareImage: payload.shareImage || "",
        shareStatus: payload.shareImage ? "done" : shareRunning ? "loading" : "failed",
        shareError: payload.shareError || (shareRunning ? "" : "分享图任务启动失败，可以稍后重试"),
        shareTaskId: payload.shareTaskId || "",
        shareRemoteStatus: payload.shareStatus || "",
        shareStartedAt: shareRunning ? new Date().toISOString() : null,
        remoteStored: true
      }, dateKey);
      if (shareRunning) {
        await this.generateMealSharePhoto(photoId, { image, analysis: payload.analysis, quiet: true, dateKey });
      } else if (payload.shareError) {
        showToast("热量识别完成，分享图生成失败，可稍后重试");
      }
    } catch (error) {
      const latestPlan = ensurePlan(this.state, dateKey);
      const latestPhoto = (latestPlan.afterPhotos || []).find((item) => item.id === photoId) || photo;
      this.patchPhoto(photoId, {
        analysisStatus: latestPhoto.analysis ? "done" : "failed",
        analysisError: error.message || "热量估算失败",
        shareStatus: "idle"
      }, dateKey);
      console.warn("餐桌照片热量估算失败", { photoId, dateKey, message: error.message });
      showToast(readablePhotoError(error.message || "热量估算失败"));
    }
  },

  async retryPhoto(event) {
    const consented = await this.confirmAiPhotoProcessing("重新估算");
    if (!consented) return;
    this.analyzeMealPhoto(event.currentTarget.dataset.id);
  },

  async generateSharePhoto(event) {
    this.generateMealSharePhoto(event.currentTarget.dataset.id);
  },

  /** Shows the AI processing notice until the user has agreed once on this phone. */
  confirmAiPhotoProcessing(confirmText) {
    if (wx.getStorageSync(AI_PHOTO_CONSENT_KEY)) return Promise.resolve(true);
    return new Promise((resolve) => {
      wx.showModal({
        title: "AI 照片处理说明",
        content: AI_PHOTO_NOTICE,
        confirmText,
        cancelText: "暂不使用",
        success: (result) => {
          if (result.confirm) wx.setStorageSync(AI_PHOTO_CONSENT_KEY, true);
          resolve(Boolean(result.confirm));
        },
        fail: (error) => {
          console.warn("AI 照片说明框没有弹出", { errMsg: error.errMsg });
          resolve(false);
        }
      });
    });
  },

  async generateMealSharePhoto(photoId, options = {}) {
    const dateKey = options.dateKey || this.data.dateKey;
    const taskKey = `${dateKey}:${photoId}`;
    if (this.resumingShareTasks?.has(taskKey)) return;
    const plan = ensurePlan(this.state, dateKey);
    const photo = (plan.afterPhotos || []).find((item) => item.id === photoId);
    if (!photo) return;
    const analysis = options.analysis || photo.analysis;
    if (!analysis) {
      showToast("请先完成照片识别");
      return;
    }
    const image =
      options.image ||
      (this.photoImages && this.photoImages[photoId]) ||
      photo.image ||
      (photo.localImagePath ? await this.localImageFileToDataUrl(photo.localImagePath).catch(() => "") : "");
    if (!image && !photo.remoteStored) {
      this.patchPhoto(photoId, { shareStatus: "failed", shareError: "原图没有保存成功，请重新上传后生成分享图" }, dateKey);
      if (!options.quiet) showToast("原图没有保存在本地");
      return;
    }
    this.resumingShareTasks?.add(taskKey);
    this.patchPhoto(photoId, {
      shareStatus: "loading",
      shareError: "",
      shareStartedAt: photo.shareStartedAt || new Date().toISOString()
    }, dateKey);
    try {
      let sharePayload;
      if (photo.shareTaskId) {
        sharePayload = {
          shareTaskId: photo.shareTaskId,
          shareStatus: photo.shareRemoteStatus || "RUNNING",
          shareImage: ""
        };
      } else {
        sharePayload = await requestApi(
          "/api/analyze-meal-photo",
          {
            householdId: this.data.householdId,
            dateKey,
            photoId,
            ...(image ? { image } : {}),
            includeShareImage: true,
            analysis
          },
          { timeout: 30000 }
        );
        this.patchPhoto(photoId, {
          shareTaskId: sharePayload.shareTaskId || "",
          shareRemoteStatus: sharePayload.shareStatus || "PENDING",
          remoteStored: true
        }, dateKey);
      }
      const deadline = Date.now() + SHARE_TASK_MAX_WAIT_MS;
      while (!sharePayload.shareImage && sharePayload.shareTaskId) {
        if (!["PENDING", "RUNNING"].includes(sharePayload.shareStatus)) {
          throw new Error("分享图生成失败");
        }
        if (Date.now() >= deadline) throw new Error("分享图生成时间较长，请稍后重试");
        await wait(SHARE_TASK_POLL_INTERVAL_MS);
        sharePayload = await requestApi(
          "/api/analyze-meal-photo",
          {
            householdId: this.data.householdId,
            dateKey,
            photoId,
            includeShareImage: true,
            analysis,
            shareTaskId: sharePayload.shareTaskId
          },
          { timeout: 30000 }
        );
        this.patchPhoto(photoId, {
          shareTaskId: sharePayload.shareTaskId || "",
          shareRemoteStatus: sharePayload.shareStatus || "RUNNING"
        }, dateKey);
      }
      this.patchPhoto(photoId, {
        shareImage: sharePayload.shareImage || "",
        shareOmitted: Boolean(sharePayload.shareImage),
        shareStored: Boolean(sharePayload.shareImage),
        shareStatus: sharePayload.shareImage ? "done" : "failed",
        shareError: sharePayload.shareImage ? "" : "分享图生成失败",
        shareTaskId: sharePayload.shareTaskId || "",
        shareRemoteStatus: sharePayload.shareStatus || "",
        shareStartedAt: null,
        shareCreatedAt: sharePayload.shareImage ? new Date().toISOString() : null
      }, dateKey);
      if (!options.quiet && sharePayload.shareImage) showToast("分享图已生成", "success");
    } catch (error) {
      const stillRunning = /生成时间较长/.test(String(error.message || ""));
      this.patchPhoto(photoId, {
        shareStatus: stillRunning ? "loading" : "failed",
        shareError: stillRunning ? "分享图仍在云端生成，重新打开后会继续获取" : error.message || "分享图生成失败",
        shareStartedAt: stillRunning ? null : photo.shareStartedAt || null
      }, dateKey);
      console.warn("分享图生成失败", { photoId, dateKey, message: error.message });
      if (!options.quiet) showToast(readablePhotoError(error.message || "分享图生成失败"));
    } finally {
      this.resumingShareTasks?.delete(taskKey);
    }
  },

  async hydrateMealPhotosForDate(dateKey = this.data.dateKey) {
    if (!this.data.householdId) return;
    const plan = ensurePlan(this.state, dateKey);
    const photos = [...(plan.afterPhotos || [])];
    for (const photo of photos) {
      const hydrateKey = `${dateKey}:${photo.id}`;
      const needsMedia = !photo.shareImage || !(this.photoImages && this.photoImages[photo.id]);
      if (!needsMedia || this.hydratingPhotoKeys?.has(hydrateKey)) continue;
      this.hydratingPhotoKeys?.add(hydrateKey);
      try {
        const payload = await requestApi(
          "/api/analyze-meal-photo",
          {
            action: "load",
            householdId: this.data.householdId,
            dateKey,
            photoId: photo.id
          },
          { timeout: 30000 }
        );
        if (payload.image) this.photoImages[photo.id] = payload.image;
        const remoteRunning = ["PENDING", "RUNNING"].includes(payload.shareStatus);
        this.patchPhoto(photo.id, {
          analysis: payload.analysis || photo.analysis,
          analysisStatus: payload.analysis ? "done" : photo.analysisStatus === "loading" ? "failed" : photo.analysisStatus,
          analysisError:
            payload.analysis || photo.analysisStatus !== "loading" ? photo.analysisError : "识别未完成，可以重新估算",
          shareImage: payload.shareImage || "",
          shareOmitted: Boolean(payload.shareImage || photo.shareOmitted),
          shareStored: Boolean(payload.shareImage),
          shareStatus: payload.shareImage ? "done" : remoteRunning ? "loading" : photo.shareStatus,
          shareTaskId: payload.shareTaskId || photo.shareTaskId || "",
          shareRemoteStatus: payload.shareStatus || photo.shareRemoteStatus || "",
          shareCreatedAt: payload.shareCreatedAt || photo.shareCreatedAt || null,
          remoteStored: true
        }, dateKey);
        if (!payload.shareImage && (payload.analysis || photo.analysis)) {
          this.generateMealSharePhoto(photo.id, {
            analysis: payload.analysis || photo.analysis,
            dateKey,
            quiet: true
          });
        }
      } catch (error) {
        if (!/没有找到当天的照片记录/.test(String(error.message || ""))) {
          console.warn("恢复餐桌照片失败", error);
        }
      } finally {
        this.hydratingPhotoKeys?.delete(hydrateKey);
        if (dateKey === this.data.dateKey) this.refreshView();
      }
    }
  },

  async saveSharePhoto(event) {
    const photoId = event.currentTarget.dataset.id;
    const plan = ensurePlan(this.state, this.data.dateKey);
    const photo = (plan.afterPhotos || []).find((item) => item.id === photoId);
    if (!photo || !photo.shareImage) {
      showToast("分享图还没生成");
      return;
    }
    try {
      await requirePrivacyAuthorization();
      wx.showLoading({ title: "保存图片" });
      const imagePath = await this.dataUrlToLocalImageFile(photo.shareImage, `${photoId}-share`);
      await this.saveImageToAlbum(imagePath);
      wx.hideLoading();
      showToast("已保存到相册", "success");
    } catch (error) {
      wx.hideLoading();
      showToast(error.message || "保存失败");
    }
  },

  openPrivacyContract() {
    if (!wx.openPrivacyContract) {
      showToast("请在微信中查看隐私保护指引");
      return;
    }
    wx.openPrivacyContract({
      fail: () => showToast("隐私保护指引暂时无法打开")
    });
  },

  saveImageToAlbum(filePath) {
    return new Promise((resolve, reject) => {
      wx.saveImageToPhotosAlbum({
        filePath,
        success: resolve,
        fail: (error) => {
          if (String(error.errMsg || "").includes("auth deny")) {
            wx.openSetting();
            reject(new Error("请允许保存到相册"));
            return;
          }
          reject(error);
        }
      });
    });
  },

  async removePhoto(event) {
    const id = event.currentTarget.dataset.id;
    const dateKey = this.data.dateKey;
    const plan = ensurePlan(this.state, dateKey);
    const photo = (plan.afterPhotos || []).find((item) => item.id === id);
    this.discardPhotoAssets(photo);
    plan.afterPhotos = (plan.afterPhotos || []).filter((photo) => photo.id !== id);
    this.persistState();
    if (photo?.remoteStored) {
      requestApi("/api/analyze-meal-photo", {
        action: "delete",
        householdId: this.data.householdId,
        dateKey,
        photoId: id
      }).catch(() => showToast("照片记录删除同步失败，请稍后重试"));
    }
  },

  patchPhoto(photoId, patch, dateKey = this.data.dateKey) {
    const plan = ensurePlan(this.state, dateKey);
    plan.afterPhotos = (plan.afterPhotos || []).map((photo) => (photo.id === photoId ? { ...photo, ...patch } : photo));
    this.persistState();
  }
});

function markPlanDraft(plan) {
  plan.submitted = false;
  plan.submittedAt = null;
  plan.notificationUnread = false;
  plan.cookConfirmedAt = null;
}

function buildDateMeta(dateKey, plan, pending) {
  const count = selectedDishCount(plan) + wishCount(plan);
  const parts = [dateModeText(dateKey), count ? `点了 ${count} 道` : "还没点"];
  if (pending.length) parts.push(`${pending.length} 顿没想好`);
  return parts.join(" · ");
}

function rememberRecipeName(value, name) {
  const names = Array.isArray(value) ? value.map(String).map((item) => item.trim()).filter(Boolean) : [];
  const nextName = String(name || "").trim();
  if (nextName) names.push(nextName);
  return Array.from(new Set(names)).slice(-16);
}

function categoryClass(category) {
  if (category === "肉菜") return "meat";
  if (category === "蔬菜") return "green";
  if (category === "汤粥") return "soup";
  if (category === "早餐") return "breakfast";
  if (category === "主食") return "staple";
  return "quick";
}

function compactStateForStorage(state, options = {}) {
  const compacted = normalizeAppState(state);
  if (options.stripAllImages) compacted.householdCover = "";
  compacted.dishes = (compacted.dishes || []).map((dish) => compactDishForStorage(dish, options)).filter(Boolean);
  Object.keys(compacted.plans || {}).forEach((dateKey) => {
    const plan = compacted.plans[dateKey];
    plan.afterPhotos = (plan.afterPhotos || []).map((photo) => stripPhotoImages(photo, options)).filter(Boolean);
    plan.wishes = (plan.wishes || []).map((wish) => compactWishForStorage(wish, options)).filter(Boolean);
  });
  return compacted;
}

function chunkCalendarWeeks(days) {
  const calendarDays = Array.isArray(days) ? days : [];
  return Array.from({ length: 6 }, (_, index) => ({
    id: `calendar-week-${index}`,
    days: calendarDays.slice(index * 7, index * 7 + 7)
  }));
}

function compactDishForStorage(dish, options = {}) {
  if (!dish || typeof dish !== "object") return null;
  return {
    ...dish,
    image: compactImageValue(dish.image, dish.imageUrl, options),
    imageUrl: compactImageValue(dish.imageUrl, dish.image, options),
    stepDetails: Array.isArray(dish.stepDetails) ? dish.stepDetails.map((step) => compactStepForStorage(step, options)) : []
  };
}

function compactWishForStorage(wish, options = {}) {
  if (!wish || typeof wish !== "object") return null;
  return {
    ...wish,
    recipe: wish.recipe && typeof wish.recipe === "object" ? compactDishForStorage(wish.recipe, options) : wish.recipe || null
  };
}

function compactStepForStorage(step, options = {}) {
  const normalized = normalizeStepItem(step);
  return {
    ...normalized,
    image: compactImageValue(normalized.image, normalized.imageUrl, options),
    imageUrl: compactImageValue(normalized.imageUrl, normalized.image, options)
  };
}

function compactImageValue(value, fallback, options = {}) {
  const image = String(value || "").trim();
  const fallbackUrl = nonDataUrl(fallback);
  if (options.stripAllImages) return fallbackUrl;
  if (image.startsWith("data:image/")) return fallbackUrl;
  return image;
}

function stripPhotoImages(photo, options = {}) {
  const hadImage = Boolean(photo.image || photo.imageOmitted);
  const hadShareImage = Boolean(photo.shareImage || photo.shareOmitted);
  return {
    ...photo,
    image: "",
    localImagePath: options.stripLocalPhotoPaths ? "" : String(photo.localImagePath || ""),
    imageOmitted: hadImage,
    shareImage: "",
    shareOmitted: hadShareImage,
    shareStatus: photo.shareStatus,
    shareStartedAt: photo.shareStartedAt || null,
    shareCreatedAt: photo.shareCreatedAt || null
  };
}

function dishImageSrc(dish) {
  const raw = String((dish && (dish.imageUrl || dish.image)) || "").trim();
  return imageSrcFromRaw(raw) || DISH_PLACEHOLDER_IMAGE;
}

function imageSrcFromRaw(rawValue) {
  const raw = String(rawValue || "").trim();
  if (!raw) return "";
  if (raw.startsWith("data:image/")) return raw;
  if (/^https?:\/\//i.test(raw)) return proxyImageUrl(raw);
  return "";
}

function proxyImageUrl(url) {
  const apiBase = (getApp().globalData.apiBase || "").replace(/\/+$/, "");
  return `${apiBase}/api/proxy-image?url=${encodeURIComponent(url)}`;
}

function dishFromRecipe(recipe, fallbackName) {
  const name = String((recipe && recipe.name) || fallbackName || "新菜").trim().slice(0, 28);
  const category = inferCategory(name, recipe);
  const image = nonDataUrl(recipe && (recipe.imageUrl || recipe.image));
  const ingredients = Array.isArray(recipe && recipe.ingredients)
    ? recipe.ingredients.map(recipeIngredient).filter(Boolean).slice(0, 24)
    : [];
  return {
    id: `dish-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    name,
    category,
    meals: category === "早餐" ? ["breakfast"] : ["lunch", "dinner"],
    time: Math.max(5, Math.min(180, Math.round(Number(recipe && recipe.time) || 20))),
    difficulty: Number(recipe && recipe.time) > 45 ? "周末" : Number(recipe && recipe.time) > 20 ? "稳妥" : "轻松",
    rating: 4,
    image,
    imageUrl: image,
    sourceUrl: String((recipe && recipe.sourceUrl) || "").trim(),
    guideSource: String((recipe && recipe.guideSource) || "").trim(),
    ingredients,
    steps: Array.isArray(recipe && recipe.steps) ? recipe.steps.map(cleanStepDisplayText).filter(Boolean).slice(0, MAX_RECIPE_STEPS) : [],
    stepDetails: Array.isArray(recipe && recipe.stepDetails) ? recipe.stepDetails.map(normalizeStepItem).filter((step) => step.text || step.image || step.imageUrl).slice(0, MAX_RECIPE_STEPS) : [],
    note: String((recipe && recipe.note) || "从下厨房导入。").trim().slice(0, 80)
  };
}

/** One version in the picker: a summary line, and the full ingredient list and steps to read before choosing. */
function recipeVersionView(dish, index) {
  const ingredients = (dish.ingredients || []).filter((item) => item.name);
  const steps = dishStepItems(dish).filter((step) => step.text);
  const facts = [
    ingredients.length ? `${ingredients.length} 样食材` : "",
    steps.length ? `${steps.length} 步` : "",
    `约 ${dish.time} 分钟`
  ].filter(Boolean);
  return {
    index,
    name: dish.name,
    meta: facts.join(" · "),
    ingredients: ingredients.map((item) => formatIngredient(item)),
    steps: steps.map((step, stepIndex) => ({ index: stepIndex + 1, text: cleanStepDisplayText(step.text) }))
  };
}

function fallbackStepsForDish(dish = {}) {
  const ingredients = (dish.ingredients || []).map((item) => item.name).filter(Boolean);
  const ingredientText = ingredients.slice(0, 5).join("、") || "食材";
  return [
    { text: `准备${ingredientText}，洗净切配并把调味料放在手边。`, image: "", imageUrl: "" },
    { text: "锅烧热后按食材成熟速度依次下锅，先处理较难熟的主料。", image: "", imageUrl: "" },
    { text: "加入调味料翻炒或焖煮至熟，过程中少量多次调整咸淡。", image: "", imageUrl: "" },
    { text: "确认食材熟透后收汁或关火，装盘后趁热享用。", image: "", imageUrl: "" }
  ];
}

function recipeGuideLabel(source) {
  if (source === "qwen") return "参考做法";
  if (source === "local") return "家庭参考做法";
  return "小程序内做法";
}

function recipeIngredient(value) {
  const line = String(value || "").replace(/\s+/g, " ").trim();
  if (!line) return null;
  const match = line.match(/^(.{1,14}?)(?:\s+|：|:)(.{1,20})$/);
  const name = cleanIngredientName(match ? match[1] : line);
  if (!name) return null;
  return {
    name,
    amount: null,
    unit: "",
    amountText: match ? match[2].trim() : "",
    group: guessGroup(name)
  };
}

function cleanIngredientName(value) {
  return String(value || "")
    .replace(/[，,。；;、]+$/g, "")
    .replace(/^(主料|辅料|调料|配料)[:：]/, "")
    .trim()
    .slice(0, 18);
}

function inferCategory(name, recipe) {
  const text = `${name} ${(recipe && recipe.note) || ""}`;
  if (/早餐|饼|粥|包子|吐司|三明治/.test(text)) return "早餐";
  if (/汤|粥|羹/.test(text)) return "汤粥";
  if (/饭|面|粉|饺|馄饨|米线/.test(text)) return "主食";
  if (/鸡|鸭|鱼|虾|肉|牛|羊|排骨|翅/.test(text)) return "肉菜";
  if (/菜|瓜|豆|笋|菇|藕|茄|椒/.test(text)) return "蔬菜";
  return "快手菜";
}

function wishStatusText(wish) {
  if (wish.status === "searching") return "正在下厨房找做法…";
  if (wish.status === "found") return "下厨房推荐";
  if (wish.status === "declined") return "这次不做";
  if (wish.status === "failed") return "搜索失败，可重新找";
  if (wish.status === "accepted") return "已接招";
  return "许愿菜";
}

function nonDataUrl(value) {
  const url = String(value || "").trim();
  return /^https?:\/\//i.test(url) ? url : "";
}

function dishStepItems(dish) {
  const details = Array.isArray(dish && dish.stepDetails) ? dish.stepDetails.map(normalizeStepItem) : [];
  const texts = Array.isArray(dish && dish.steps) ? dish.steps.map((step) => String(step || "").trim()).filter(Boolean) : [];
  if (details.some((step) => step.text || step.image || step.imageUrl)) {
    return details.map((step, index) => ({
      text: step.text || texts[index] || "",
      image: step.image || "",
      imageUrl: step.imageUrl || ""
    })).filter((step) => step.text || step.image || step.imageUrl);
  }
  return texts.map((text) => ({ text, image: "", imageUrl: "" }));
}

function dishStepImageCount(dish) {
  return dishStepItems(dish).filter((step) => /^https?:\/\//i.test(String(step.imageUrl || step.image || ""))).length;
}

function dishNeedsStepImageRefresh(dish) {
  if (!dish?.sourceUrl) return false;
  const steps = dishStepItems(dish);
  const imageCount = dishStepImageCount(dish);
  if (steps.length && imageCount >= steps.length) return false;
  const checkedAt = Date.parse(dish.recipeImagesCheckedAt || "");
  return !checkedAt || Date.now() - checkedAt > 7 * 24 * 60 * 60 * 1000;
}

function mergeDishRecipeData(dish, recipe = {}) {
  const incomingSteps = Array.isArray(recipe.steps)
    ? recipe.steps.map(cleanStepDisplayText).filter(Boolean).slice(0, MAX_RECIPE_STEPS)
    : [];
  const incomingDetails = Array.isArray(recipe.stepDetails)
    ? recipe.stepDetails.map(normalizeStepItem).filter((step) => step.text || step.image || step.imageUrl).slice(0, MAX_RECIPE_STEPS)
    : [];
  const incomingIngredients = Array.isArray(recipe.ingredients)
    ? recipe.ingredients.map(recipeIngredient).filter(Boolean).slice(0, 40)
    : [];
  const image = nonDataUrl(recipe.imageUrl || recipe.image) || dish.imageUrl || dish.image || "";
  return {
    ...dish,
    name: String(recipe.name || dish.name || "家常菜").trim().slice(0, 28),
    time: Math.max(5, Math.min(180, Math.round(Number(recipe.time) || Number(dish.time) || 20))),
    image,
    imageUrl: image,
    sourceUrl: String(recipe.sourceUrl || dish.sourceUrl || "").trim(),
    guideSource: "source",
    recipeImagesCheckedAt: new Date().toISOString(),
    ingredients: incomingIngredients.length ? incomingIngredients : dish.ingredients || [],
    steps: incomingSteps.length ? incomingSteps : dish.steps || [],
    stepDetails: incomingDetails.length ? incomingDetails : dish.stepDetails || []
  };
}

function normalizeStepItem(step) {
  if (typeof step === "string") return { text: cleanStepDisplayText(step), image: "", imageUrl: "" };
  return {
    text: cleanStepDisplayText((step && step.text) || ""),
    image: String((step && step.image) || "").trim(),
    imageUrl: String((step && step.imageUrl) || "").trim()
  };
}

function cleanStepDisplayText(value) {
  return String(value || "")
    .replace(/\s+/g, " ")
    .replace(/^\s*(?:步骤\s*)?\d+\s*[.．、:：]\s*/, "")
    .trim();
}

function stepImageSrc(step) {
  return imageSrcFromRaw((step && (step.imageUrl || step.image)) || "");
}

function wait(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function mergeHouseholdList(households, household) {
  const list = Array.isArray(households) ? households.filter((item) => item.id !== household.id) : [];
  return [household, ...list];
}

function normalizeInviteToken(value) {
  const token = String(value || "").trim();
  return /^[A-Za-z0-9_-]{24,100}$/.test(token) ? token : "";
}

function normalizeLegacyHouseholdCode(value) {
  const code = String(value || "").trim().toLowerCase();
  return /^[a-z0-9][a-z0-9_-]{0,79}$/i.test(code) ? code : "";
}

function normalizeTab(value) {
  const tab = String(value || "").trim();
  return ["wife", "husband", "menu"].includes(tab) ? tab : "";
}

function sideCopyFor(role) {
  return sideCopy[role === "wife" ? "wife" : "husband"];
}

function savedRoles() {
  return wx.getStorageSync(IDENTITY_KEY) || {};
}

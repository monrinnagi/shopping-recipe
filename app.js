(function () {
  'use strict';

  const CFG = window.SHOPPING_CONFIG || {};
  const STORAGE_KEY_TOKEN = 'shopping_recipe_access_key_v1';
  const STORAGE_KEY_CACHE = 'shopping_recipe_cache_v1';
  const STORAGE_KEY_QUEUE = 'shopping_recipe_queue_v1';

  const CATEGORY_META = {
    veg: '🥬 野菜・きのこ',
    meat: '🥩 精肉',
    fish: '🐟 鮮魚',
    chilled: '🧈 豆腐・納豆・冷蔵',
    frozen: '❄️ 冷凍',
    dry: '🥫 缶詰・乾物・麺',
    stock_buy: '🧂 ストック食材',
    other: '🧴 日用品・その他'
  };
  const DEFAULT_CAT_ORDER = Object.keys(CATEGORY_META);

  let accessKey = '';
  let pollTimer = null;
  let isFlushing = false;
  let isPolling = false;
  let toastTimer = null;

  let data = {
    items: [],
    menus: [],
    history: [],
    state: {
      activeSeries: 'carb',
      activeWeek: 2,
      activeVer: '7d',
      checkedMap: {},
      skippedMap: {},
      stockBuyMap: {},
      extrasList: [],
      categoryOrder: DEFAULT_CAT_ORDER.slice(),
      stateVersion: 0,
      masterVersion: 0
    }
  };

  let ui = {
    tab: 'shop',
    doneOpen: false,
    expandedMenuDay: null,
    expandedItemId: null,
    photoZoomed: false,
    extraCat: null,
    extraDraft: '',
    syncState: 'synced' // 'synced' | 'syncing' | 'offline'
  };

  let pendingQueue = [];

  // ---- Utilities ----
  function normalizeOrder(order) {
    const base = (order && order.length ? order : DEFAULT_CAT_ORDER).filter((c) => CATEGORY_META[c]);
    DEFAULT_CAT_ORDER.forEach((c) => { if (base.indexOf(c) < 0) base.push(c); });
    return base;
  }

  const GUESS_RULES = [
    ['frozen', ['冷凍', 'アイス']],
    ['meat', ['肉', 'ひき肉', 'ハム', 'ベーコン', 'ソーセージ', 'ウインナー', 'ささみ', '手羽']],
    ['fish', ['魚', '鮭', 'さば', 'いわし', 'えび', 'エビ', 'しらす', 'まぐろ', 'ぶり', 'あじ']],
    ['chilled', ['牛乳', '豆腐', '納豆', 'ヨーグルト', 'チーズ', 'バター', '卵', 'たまご', 'キムチ', '豆乳', 'ちくわ', '練り']],
    ['dry', ['缶', '乾', '麺', 'パスタ', 'うどん', '米', '調味', '油', 'しょうゆ', '醤油', '味噌', 'みそ', '砂糖', '塩', 'おやつ', 'お菓子']],
    ['veg', ['野菜', 'キャベツ', 'レタス', 'トマト', 'きゅうり', 'ねぎ', 'ネギ', '玉ねぎ', 'にんじん', '大根', '果物', 'りんご', 'バナナ', 'みかん', 'きのこ']],
    ['other', ['ラップ', '洗剤', 'ティッシュ', 'トイレ', 'ゴミ袋', 'シャンプー', '電池', '犬', 'ペット', 'スポンジ', 'アルミ', 'キッチンペーパー']]
  ];
  function guessCategory(name) {
    const n = String(name || '');
    if (!n) return 'other';
    for (const [cat, words] of GUESS_RULES) {
      if (words.some((w) => n.indexOf(w) >= 0)) return cat;
    }
    return 'other';
  }
  function escHtml(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function showToast(msg) {
    const el = document.getElementById('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 2600);
  }

  function setSyncVisual(mode, labelText) {
    ui.syncState = mode;
    const pill = document.getElementById('syncPillBtn');
    const lbl = document.getElementById('syncLabel');
    if (!pill || !lbl) return;
    pill.className = 'sync-pill ' + (mode === 'synced' ? '' : mode);
    lbl.textContent = labelText || (mode === 'syncing' ? '同期中' : mode === 'offline' ? 'オフライン' : '同期');
  }

  function saveCache() {
    try {
      localStorage.setItem(STORAGE_KEY_CACHE, JSON.stringify(data));
    } catch (e) {}
  }

  function loadCache() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY_CACHE);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.items && parsed.state) {
          data = parsed;
          return true;
        }
      }
    } catch (e) {}
    return false;
  }

  function saveQueue() {
    try {
      localStorage.setItem(STORAGE_KEY_QUEUE, JSON.stringify(pendingQueue));
    } catch (e) {}
  }

  function loadQueue() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY_QUEUE);
      if (raw) pendingQueue = JSON.parse(raw) || [];
    } catch (e) {
      pendingQueue = [];
    }
  }

  // Katakana -> Hiragana & strip parentheses for smart ingredient-to-menu matching
  function normalizeFoodName(str) {
    let s = String(str || '').trim();
    s = s.replace(/[（(][^）)]*[）)]/g, '');
    s = s.replace(/[\s　・,、:：].*$/, '');
    s = s.replace(/[\u30a1-\u30f6]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0x60));
    s = s
      .replace(/冷凍/g, '')
      .replace(/乾燥/g, '')
      .replace(/甘塩/g, '')
      .replace(/生/g, '')
      .replace(/白菜きむち/g, 'きむち')
      .replace(/木綿豆腐|絹ごし豆腐/g, '豆腐')
      .replace(/鶏胸肉|鶏むね肉/g, '鶏むね')
      .replace(/鶏もも肉|鶏もも/g, '鶏もも')
      .replace(/鶏ささみ/g, 'ささみ')
      .replace(/豚こま切れ肉|豚こま/g, '豚こま')
      .replace(/豚赤身薄切り肉/g, '豚赤身')
      .replace(/豚もも薄切り肉/g, '豚もも')
      .replace(/豚ばら薄切り肉/g, '豚ばら')
      .replace(/牛赤身薄切り肉/g, '牛赤身')
      .replace(/万能ねぎ/g, '万能ねぎ')
      .replace(/長ねぎ/g, '長ねぎ')
      .replace(/えのきたけ|えのきだけ/g, 'えのき')
      .replace(/かに風味かまぼこ|かにかま/g, 'かにかま')
      .replace(/芽ひじき/g, 'ひじき')
      .replace(/さやいんげん/g, 'いんげん')
      .replace(/かいわれ大根/g, 'かいわれ')
      .replace(/赤ぱぷりか/g, '赤ぴーまん');
    return s;
  }

  function findMenusUsingItemDetailed(item) {
    if (item && Array.isArray(item.used_in_dishes) && item.used_in_dishes.length > 0) {
      return item.used_in_dishes;
    }
    const itemName = typeof item === 'string' ? item : (item && item.name);
    const st = data.state;
    const normTarget = normalizeFoodName(itemName);
    if (!normTarget) return [];
    const maxDay = st.activeVer === '5d' ? 5 : 7;
    const weekMenus = data.menus.filter(
      (m) => m.series === st.activeSeries && m.week === st.activeWeek && m.dayNum <= maxDay
    );
    const hits = [];
    weekMenus.forEach((m) => {
      (m.dishes || []).forEach((d) => {
        const ings = d.ingredients || [];
        for (let i = 0; i < ings.length; i++) {
          const ingLine = String(ings[i] || '');
          const parts = ingLine.split(/[:：]/);
          const ingName = parts[0] || '';
          const normIng = normalizeFoodName(ingName);
          if (!normIng) continue;
          if (normIng === normTarget || normIng.includes(normTarget) || normTarget.includes(normIng)) {
            hits.push({
              day_num: m.dayNum,
              day_label: m.dayLabel,
              dish_name: d.name || m.mainDish,
              ingredient_detail: ingLine.trim(),
              image_file_id: m.image_file_id || '',
              image_url: m.image_url || (m.image_file_id ? `https://drive.google.com/thumbnail?id=${m.image_file_id}&sz=w1200` : '')
            });
            break;
          }
        }
      });
    });
    return hits;
  }

  function findMenusUsingItem(itemName) {
    return findMenusUsingItemDetailed(itemName).map((u) => {
      const detail = u.ingredient_detail ? `（${u.ingredient_detail}）` : '';
      return `${u.day_label} ${u.dish_name}${detail}`;
    });
  }

  function computeRecommendation() {
    if (!data.history || !data.history.length) {
      return { series: 'carb', week: 2, text: '糖質オフ 2週目', prevText: '' };
    }
    const last = data.history[0];
    const nextSeries = last.series === 'lipid' ? 'carb' : 'lipid';
    // Find the most recent week used in nextSeries and advance 1->2->3->4->1
    const lastSame = data.history.find((h) => h.series === nextSeries);
    const nextWeek = lastSame ? ((Number(lastSame.week) % 4) + 1) : 1;
    const seriesLabel = nextSeries === 'lipid' ? '脂質オフ' : '糖質オフ';
    const prevDate = (last.completedAt || '').replace(/^\d{4}-/, '').replace('-', '/');
    return {
      series: nextSeries,
      week: nextWeek,
      text: `${seriesLabel} ${nextWeek}週目`,
      prevText: `前回 ${prevDate} ${last.label}`
    };
  }

  function getActiveWeekItems() {
    const st = data.state;
    return data.items
      .filter((it) => it.series === st.activeSeries && it.week === st.activeWeek && it.ver === st.activeVer)
      .sort((a, b) => a.sortOrder - b.sortOrder);
  }

  function getDisplayShoppingList() {
    const st = data.state;
    const weekItems = getActiveWeekItems().map((it) => {
      if (it.isStock) {
        return {
          ...it,
          category: CATEGORY_META[it.category] ? it.category : 'stock_buy'
        };
      }
      return it;
    });
    const extras = (st.extrasList || []).map((ex) => ({
      id: ex.id,
      category: CATEGORY_META[ex.category] ? ex.category : guessCategory(ex.name),
      name: ex.name,
      qty: ex.tag || '臨時',
      tag: ex.tag || 'ついで',
      note: '',
      isExtra: true,
      extraChecked: !!ex.checked
    }));
    return [...weekItems, ...extras];
  }

  function isItemChecked(it) {
    if (it.isExtra) return !!it.extraChecked;
    return !!data.state.checkedMap[it.id];
  }

  // ---- Network & Sync ----
  async function apiGet(params) {
    const qs = new URLSearchParams({ key: accessKey, ...params }).toString();
    const url = `${CFG.gasApiUrl}?${qs}`;
    const res = await fetch(url, { method: 'GET', cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const json = await res.json();
    if (!json.ok) throw new Error(json.error || 'api_error');
    return json;
  }

  async function apiPost(payload) {
    const res = await fetch(CFG.gasApiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ key: accessKey, ...payload })
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const json = await res.json();
    if (!json.ok) throw new Error(json.error || 'api_error');
    return json;
  }

  async function fetchBootstrap(silent) {
    if (!silent) setSyncVisual('syncing', '読込中');
    try {
      const res = await apiGet({ action: 'bootstrap' });
      data.items = res.items || [];
      data.menus = res.menus || [];
      data.history = res.history || [];
      data.state = res.state || data.state;
      saveCache();
      setSyncVisual('synced', '同期');
      render();
      prefetchCurrentWeekPhotos();
      return true;
    } catch (err) {
      if (String(err.message).includes('forbidden')) {
        return 'forbidden';
      }
      setSyncVisual('offline', 'オフライン');
      return false;
    }
  }

  function enqueueAction(payload) {
    pendingQueue.push(payload);
    saveQueue();
    flushQueue();
  }

  async function flushQueue() {
    if (isFlushing || pendingQueue.length === 0) return;
    isFlushing = true;
    setSyncVisual('syncing', '同期中');
    try {
      while (pendingQueue.length > 0) {
        const job = pendingQueue[0];
        const res = await apiPost(job);
        pendingQueue.shift();
        saveQueue();
        // Only apply server state when queue is empty so rapid local taps don't flicker
        if (pendingQueue.length === 0) {
          if (res.state) data.state = res.state;
          if (res.items) data.items = res.items;
          if (res.history) data.history = res.history;
          saveCache();
          render();
        }
      }
      setSyncVisual('synced', '同期');
    } catch (err) {
      setSyncVisual('offline', '未送信(' + pendingQueue.length + ')');
    } finally {
      isFlushing = false;
    }
  }

  async function pollSync() {
    if (isPolling || isFlushing || document.visibilityState !== 'visible') return;
    if (pendingQueue.length > 0) {
      flushQueue();
      return;
    }
    isPolling = true;
    try {
      const res = await apiGet({
        action: 'sync',
        since: String(data.state.stateVersion || 0),
        sinceMaster: String(data.state.masterVersion || 0)
      });
      if (res.changed && res.state) {
        // Detect newly checked items by partner for toast feedback
        const prevChecked = data.state.checkedMap || {};
        const nextChecked = res.state.checkedMap || {};
        const newlyCheckedIds = Object.keys(nextChecked).filter((id) => !prevChecked[id]);

        data.state = res.state;
        if (res.items) data.items = res.items;
        if (res.menus) data.menus = res.menus;
        if (res.history) data.history = res.history;
        saveCache();
        render();

        if (newlyCheckedIds.length > 0) {
          const item = data.items.find((x) => x.id === newlyCheckedIds[0]);
          if (item) {
            const suffix = newlyCheckedIds.length > 1 ? ` ほか${newlyCheckedIds.length - 1}品` : '';
            showToast(`👩‍❤️‍👨「${item.name}${suffix}」がカゴに入りました`);
          }
        }
      }
      setSyncVisual('synced', '同期');
    } catch (err) {
      setSyncVisual('offline', 'オフライン');
    } finally {
      isPolling = false;
    }
  }

  function startPolling() {
    stopPolling();
    pollTimer = setInterval(pollSync, CFG.pollIntervalMs || 3500);
  }

  function stopPolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  // ---- User Actions (Optimistic UI + Sync Queue) ----
  function handleToggleCheck(it) {
    if (it.isExtra) {
      const next = !it.extraChecked;
      data.state.extrasList = (data.state.extrasList || []).map((x) =>
        x.id === it.id ? { ...x, checked: next } : x
      );
      saveCache();
      render();
      enqueueAction({ action: 'toggle_extra', id: it.id, checked: next });
    } else {
      const next = !data.state.checkedMap[it.id];
      if (next) data.state.checkedMap[it.id] = Date.now();
      else delete data.state.checkedMap[it.id];
      saveCache();
      render();
      enqueueAction({ action: 'toggle_check', itemId: it.id, checked: next });
    }
  }

  function handleToggleSkip(itemId) {
    const next = !data.state.skippedMap[itemId];
    if (next) {
      data.state.skippedMap[itemId] = true;
      delete data.state.checkedMap[itemId];
    } else {
      delete data.state.skippedMap[itemId];
    }
    saveCache();
    closeSheet();
    showToast(next ? '今週パスにしました' : 'リストに戻しました');
    render();
    enqueueAction({ action: 'toggle_skip', itemId, skipped: next });
  }

  function handleToggleStockBuy(itemId) {
    const next = !data.state.stockBuyMap[itemId];
    if (next) {
      data.state.stockBuyMap[itemId] = true;
    } else {
      delete data.state.stockBuyMap[itemId];
      delete data.state.checkedMap[itemId];
    }
    saveCache();
    openStockSheet();
    render();
    enqueueAction({ action: 'toggle_stock_buy', itemId, buy: next });
  }

  function handleSaveNote(itemId, note) {
    data.items = data.items.map((x) => (x.id === itemId ? { ...x, note } : x));
    saveCache();
    closeSheet();
    showToast('マイルールを保存しました');
    render();
    enqueueAction({ action: 'update_note', itemId, note });
  }

  function handleAddExtra(name, category) {
    const trimmed = String(name || '').trim();
    if (!trimmed) return;
    const cat = CATEGORY_META[category] ? category : guessCategory(trimmed);
    ui.extraCat = null;
    const id = 'ex_' + Date.now();
    data.state.extrasList = [...(data.state.extrasList || []), { id, name: trimmed, category: cat, checked: false, createdAt: Date.now() }];
    saveCache();
    showToast(`「${trimmed}」を ${CATEGORY_META[cat]} に追加`);
    render();
    enqueueAction({ action: 'add_extra', id, name: trimmed, category: cat });
  }

  function handleSetExtraCategory(id, category) {
    data.state.extrasList = (data.state.extrasList || []).map((x) => (x.id === id ? { ...x, category } : x));
    saveCache();
    closeSheet();
    render();
    enqueueAction({ action: 'set_extra_category', id, category });
  }

  function handleRemoveExtra(id) {
    data.state.extrasList = (data.state.extrasList || []).filter((x) => x.id !== id);
    saveCache();
    closeSheet();
    render();
    enqueueAction({ action: 'remove_extra', id });
  }

  function handleSelectWeek(series, week, ver) {
    if (series) data.state.activeSeries = series;
    if (week) data.state.activeWeek = Number(week);
    if (ver) data.state.activeVer = ver;
    ui.expandedMenuDay = null;
    saveCache();
    closeSheet();
    render();
    prefetchCurrentWeekPhotos();
    enqueueAction({
      action: 'select_week',
      series: data.state.activeSeries,
      week: data.state.activeWeek,
      ver: data.state.activeVer
    });
  }

  function handleMoveCategory(idx, dir) {
    const order = normalizeOrder(data.state.categoryOrder).slice();
    const target = idx + dir;
    if (target < 0 || target >= order.length) return;
    [order[idx], order[target]] = [order[target], order[idx]];
    data.state.categoryOrder = order;
    saveCache();
    render();
    enqueueAction({ action: 'set_category_order', order });
  }

  function getNextRotation(series, week) {
    const w = Number(week || 1);
    const nextSeries = series === 'carb' ? 'lipid' : 'carb';
    const nextWeek = series === 'carb' ? w : ((w % 4) + 1);
    const nextLabel = (nextSeries === 'lipid' ? '脂質オフ ' : '糖質オフ ') + nextWeek + '週目';
    return { series: nextSeries, week: nextWeek, label: nextLabel };
  }

  function handleCompleteShopping() {
    const st = data.state;
    const compSeries = st.activeSeries;
    const compWeek = st.activeWeek;
    const compVer = st.activeVer;
    const label = (compSeries === 'lipid' ? '脂質オフ ' : '糖質オフ ') + compWeek + '週目';
    const nextRot = getNextRotation(compSeries, compWeek);
    const today = new Date();
    const ymd = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;

    data.history = [{ completedAt: ymd, series: compSeries, week: compWeek, ver: compVer, label }, ...(data.history || [])];
    data.state.activeSeries = nextRot.series;
    data.state.activeWeek = nextRot.week;
    data.state.checkedMap = {};
    data.state.skippedMap = {};
    data.state.stockBuyMap = {};
    data.state.extrasList = [];
    ui.expandedMenuDay = null;
    ui.expandedItemId = null;
    saveCache();
    closeSheet();
    showToast(`買い物完了！次は「${nextRot.label}」です`);
    render();
    prefetchCurrentWeekPhotos();
    enqueueAction({
      action: 'complete_shopping',
      series: compSeries,
      week: compWeek,
      ver: compVer,
      label
    });
  }

  // ---- Bottom Sheets ----
  function openSheet(html) {
    const panel = document.getElementById('sheetPanel');
    const overlay = document.getElementById('sheetOverlay');
    panel.innerHTML = html;
    overlay.classList.remove('hidden');
  }

  function closeSheet() {
    document.getElementById('sheetOverlay').classList.add('hidden');
  }

  // ---- Recipe Photo Lightbox Modal (Persistent Cache + Prefetch) ----
  const PHOTO_CACHE_NAME = 'shopping-recipe-photos-v1';
  const photoCache = {};
  const photoInFlight = {};
  let currentPhotoReqId = 0;

  function photoCacheKey(fileId) {
    return `${location.origin}/__photo_cache__/${encodeURIComponent(fileId)}`;
  }

  async function readPersistentPhoto(fileId) {
    if (!('caches' in window)) return null;
    try {
      const cache = await caches.open(PHOTO_CACHE_NAME);
      const res = await cache.match(photoCacheKey(fileId));
      if (!res) return null;
      return await res.text();
    } catch (e) {
      return null;
    }
  }

  async function writePersistentPhoto(fileId, dataUrl) {
    if (!('caches' in window) || !dataUrl) return;
    try {
      const cache = await caches.open(PHOTO_CACHE_NAME);
      await cache.put(
        photoCacheKey(fileId),
        new Response(dataUrl, { headers: { 'Content-Type': 'text/plain;charset=utf-8' } })
      );
    } catch (e) {}
  }

  function loadPhotoDataUrl(fileId) {
    if (photoCache[fileId]) return Promise.resolve(photoCache[fileId]);
    if (photoInFlight[fileId]) return photoInFlight[fileId];

    const p = (async () => {
      const cached = await readPersistentPhoto(fileId);
      if (cached) {
        photoCache[fileId] = cached;
        return cached;
      }
      const res = await apiGet({ action: 'photo', id: fileId });
      if (res && res.dataUrl) {
        photoCache[fileId] = res.dataUrl;
        writePersistentPhoto(fileId, res.dataUrl);
        return res.dataUrl;
      }
      throw new Error('empty_photo');
    })().finally(() => {
      delete photoInFlight[fileId];
    });

    photoInFlight[fileId] = p;
    return p;
  }

  let prefetchToken = 0;
  function prefetchCurrentWeekPhotos() {
    if (!accessKey || !data.menus || !data.menus.length) return;
    const st = data.state;
    const ids = data.menus
      .filter((m) => m.series === st.activeSeries && m.week === st.activeWeek && m.image_file_id)
      .sort((a, b) => a.dayNum - b.dayNum)
      .map((m) => m.image_file_id)
      .filter((id, idx, arr) => arr.indexOf(id) === idx);

    if (!ids.length) return;
    const myToken = ++prefetchToken;

    setTimeout(async () => {
      // 2並列で控えめにバックグラウンド先読み
      let cursor = 0;
      async function worker() {
        while (cursor < ids.length && myToken === prefetchToken) {
          const id = ids[cursor++];
          if (photoCache[id]) continue;
          try {
            await loadPhotoDataUrl(id);
          } catch (e) {}
        }
      }
      await Promise.all([worker(), worker()]);
    }, 600);
  }

  async function openPhotoModal(fileId, title) {
    if (!fileId) return;
    const modal = document.getElementById('photoModal');
    const titleEl = document.getElementById('photoModalTitle');
    const stage = document.getElementById('photoModalStage');
    const img = document.getElementById('photoModalImg');
    const spinner = document.getElementById('photoSpinner');
    const fallback = document.getElementById('photoFallback');
    const driveLink = document.getElementById('photoDriveLink');
    const zoomBtn = document.getElementById('photoZoomBtn');

    ui.photoZoomed = false;
    stage.classList.remove('zoomed');
    zoomBtn.textContent = '🔍 1x';
    titleEl.textContent = title || 'レシピ画像';
    driveLink.href = `https://drive.google.com/file/d/${encodeURIComponent(fileId)}/view`;

    spinner.classList.remove('hidden');
    img.classList.add('hidden');
    fallback.classList.add('hidden');
    modal.classList.remove('hidden');

    const reqId = ++currentPhotoReqId;
    img.onload = () => {
      if (reqId !== currentPhotoReqId) return;
      spinner.classList.add('hidden');
      fallback.classList.add('hidden');
      img.classList.remove('hidden');
    };
    img.onerror = () => {
      if (reqId !== currentPhotoReqId) return;
      spinner.classList.add('hidden');
      img.classList.add('hidden');
      fallback.classList.remove('hidden');
    };

    try {
      const dataUrl = await loadPhotoDataUrl(fileId);
      if (reqId !== currentPhotoReqId) return;
      img.src = dataUrl;
    } catch (err) {
      if (reqId !== currentPhotoReqId) return;
      spinner.classList.add('hidden');
      img.classList.add('hidden');
      fallback.classList.remove('hidden');
    }
  }

  function closePhotoModal() {
    const modal = document.getElementById('photoModal');
    if (modal) modal.classList.add('hidden');
  }

  function togglePhotoZoom() {
    const stage = document.getElementById('photoModalStage');
    const zoomBtn = document.getElementById('photoZoomBtn');
    if (!stage || !zoomBtn) return;
    ui.photoZoomed = !ui.photoZoomed;
    stage.classList.toggle('zoomed', ui.photoZoomed);
    zoomBtn.textContent = ui.photoZoomed ? '🔍 1.8x' : '🔍 1x';
  }

  function openWeekSheet() {
    const st = data.state;
    const rec = computeRecommendation();
    const isAlreadyRec = st.activeSeries === rec.series && Number(st.activeWeek) === Number(rec.week);
    const afterNext = getNextRotation(st.activeSeries, st.activeWeek);
    openSheet(`
      <div class="sheet-head">
        <h2 style="margin:0;font-size:18px;font-weight:900;">週・日数をえらぶ</h2>
        <button class="sheet-close" id="shCloseBtn" type="button">✕</button>
      </div>

      ${isAlreadyRec ? `
        <div class="sheet-block" style="flex-direction:row;align-items:center;justify-content:space-between;">
          <div>
            <div style="font-size:12px;font-weight:800;color:var(--success);">✓ ローテ通り選択中</div>
            <div style="font-size:15px;font-weight:900;margin-top:2px;">この次は ${escHtml(afterNext.label)}</div>
            ${rec.prevText ? `<div style="font-size:12px;color:var(--muted);margin-top:2px;">${escHtml(rec.prevText)}</div>` : ''}
          </div>
          <span style="flex-shrink:0;padding:6px 10px;border-radius:10px;font-size:12px;font-weight:800;background:var(--primary-soft);color:var(--primary);">自動切替</span>
        </div>
      ` : `
        <div class="sheet-block" style="flex-direction:row;align-items:center;justify-content:space-between;">
          <div>
            <div style="font-size:12px;font-weight:800;color:var(--primary);">✨ おすすめローテ</div>
            <div style="font-size:16px;font-weight:900;margin-top:2px;">${escHtml(rec.text)}</div>
            ${rec.prevText ? `<div style="font-size:12px;color:var(--muted);margin-top:2px;">${escHtml(rec.prevText)}</div>` : ''}
          </div>
          <button id="shJumpRecBtn" class="btn-primary" type="button">これにする</button>
        </div>
      `}

      <div style="display:flex;flex-direction:column;gap:8px;">
        <div style="font-size:13px;font-weight:800;color:var(--muted);">日数バージョン</div>
        <div class="grid-2">
          <button class="choice-btn ${st.activeVer === '7d' ? 'active' : ''}" data-ver="7d" type="button">7日Ver（標準）</button>
          <button class="choice-btn ${st.activeVer === '5d' ? 'active' : ''}" data-ver="5d" type="button">5日Ver（平日）</button>
        </div>
      </div>

      <div style="display:flex;flex-direction:column;gap:8px;">
        <div style="font-size:13px;font-weight:800;color:var(--muted);">🥗 脂質オフ</div>
        <div class="grid-4">
          ${[1, 2, 3, 4].map((w) => `
            <button class="choice-btn ${st.activeSeries === 'lipid' && st.activeWeek === w ? 'active' : ''}" data-sw="lipid:${w}" type="button">${w}週目</button>
          `).join('')}
        </div>
      </div>

      <div style="display:flex;flex-direction:column;gap:8px;">
        <div style="font-size:13px;font-weight:800;color:var(--muted);">🥩 糖質オフ</div>
        <div class="grid-4">
          ${[1, 2, 3, 4].map((w) => `
            <button class="choice-btn ${st.activeSeries === 'carb' && st.activeWeek === w ? 'active' : ''}" data-sw="carb:${w}" type="button">${w}週目</button>
          `).join('')}
        </div>
      </div>
    `);

    document.getElementById('shCloseBtn').onclick = closeSheet;
    const jumpRecBtn = document.getElementById('shJumpRecBtn');
    if (jumpRecBtn) jumpRecBtn.onclick = () => handleSelectWeek(rec.series, rec.week, st.activeVer);
    document.querySelectorAll('[data-ver]').forEach((btn) => {
      btn.onclick = () => handleSelectWeek(st.activeSeries, st.activeWeek, btn.dataset.ver);
    });
    document.querySelectorAll('[data-sw]').forEach((btn) => {
      btn.onclick = () => {
        const [s, w] = btn.dataset.sw.split(':');
        handleSelectWeek(s, Number(w), st.activeVer);
      };
    });
  }

  function openStockSheet() {
    const stocks = getActiveWeekItems().filter((it) => it.isStock);
    const buyMap = data.state.stockBuyMap || {};
    openSheet(`
      <div class="sheet-head">
        <h2 style="margin:0;font-size:18px;font-weight:900;">🏠 出発前のストック確認</h2>
        <button class="sheet-close" id="shCloseBtn" type="button">完了</button>
      </div>
      <p style="margin:0;font-size:14px;color:var(--muted);line-height:1.5;">
        切れている物だけ<strong>「買う」</strong>を押すと、下のスーパー買い物リストに合流します。
      </p>
      <div style="display:flex;flex-direction:column;gap:10px;">
        ${stocks.map((st) => {
          const buying = !!buyMap[st.id];
          return `
            <button data-stock-id="${escHtml(st.id)}" type="button" style="width:100%;padding:14px;border-radius:16px;border:2px solid ${buying ? 'var(--primary)' : 'var(--border)'};background:${buying ? 'var(--primary-soft)' : 'var(--bg)'};display:flex;align-items:center;justify-content:space-between;gap:10px;text-align:left;cursor:pointer;">
              <div>
                <div style="font-size:17px;font-weight:800;">${escHtml(st.name)}</div>
                ${st.qty && st.qty !== '確認' ? `<div style="font-size:13px;color:var(--muted);margin-top:2px;">目安：${escHtml(st.qty)}</div>` : ''}
              </div>
              <span style="flex-shrink:0;padding:8px 14px;border-radius:12px;font-size:14px;font-weight:900;background:${buying ? 'var(--primary)' : 'var(--card)'};color:${buying ? 'var(--primary-fg)' : 'var(--fg)'};border:1px solid ${buying ? 'var(--primary)' : 'var(--border)'};">
                ${buying ? '✓ 買う' : '家にある'}
              </span>
            </button>
          `;
        }).join('')}
      </div>
    `);
    document.getElementById('shCloseBtn').onclick = closeSheet;
    document.querySelectorAll('[data-stock-id]').forEach((btn) => {
      btn.onclick = () => handleToggleStockBuy(btn.dataset.stockId);
    });
  }

  function openItemSheet(item) {
    const isSkipped = !!data.state.skippedMap[item.id];
    const uses = item.isExtra ? [] : findMenusUsingItem(item.name);
    openSheet(`
      <div class="sheet-head">
        <div>
          <h2 style="margin:0;font-size:21px;font-weight:900;">${escHtml(item.name)}</h2>
          <div style="font-size:16px;font-weight:800;color:var(--primary);margin-top:3px;">${escHtml(item.qty)}</div>
        </div>
        <button class="sheet-close" id="shCloseBtn" type="button">✕</button>
      </div>

      ${!item.isExtra ? `
        <div class="sheet-block">
          <div style="font-size:13px;font-weight:800;color:var(--muted);">🍽️ この食材を使う料理</div>
          ${uses.length ? `
            <ul style="margin:0;padding-left:18px;font-size:15px;font-weight:700;line-height:1.6;">
              ${uses.map((u) => `<li>${escHtml(u)}</li>`).join('')}
            </ul>
          ` : `<div style="font-size:14px;color:var(--muted);">献立タブまたはスプレッドシートで確認できます</div>`}
        </div>

        <div style="display:flex;flex-direction:column;gap:8px;">
          <label style="font-size:13px;font-weight:800;color:var(--muted);">💡 マイルール・代替メモ（シートへ保存）</label>
          <div style="display:flex;gap:8px;">
            <input id="shNoteInput" type="text" class="extra-input" value="${escHtml(item.note)}" placeholder="例：豚ロース可／水煮缶2缶でもOK" />
            <button id="shNoteSaveBtn" class="btn-primary" type="button">保存</button>
          </div>
        </div>

        <button id="shSkipBtn" class="full-btn" type="button">
          ${isSkipped ? '↩ 今週の買い物リストに戻す' : '⏭ 今週はこの食材をパス（買わない）'}
        </button>
      ` : `
        <div style="display:flex;flex-direction:column;gap:8px;">
          <div style="font-size:13px;font-weight:800;color:var(--muted);">カテゴリを変更</div>
          <div class="grid-2">
            ${Object.keys(CATEGORY_META).filter((c) => c !== 'stock_buy').map((c) => `
              <button class="choice-btn ${item.category === c ? 'active' : ''}" data-set-cat="${c}" type="button">${CATEGORY_META[c]}</button>
            `).join('')}
          </div>
        </div>
        <button id="shRemoveExtraBtn" class="full-btn danger" type="button">
          ${item.tag === 'Alexa' ? '🗑 このAlexaアイテムを削除' : '🗑 このついで買いを削除'}
        </button>
      `}
    `);

    document.getElementById('shCloseBtn').onclick = closeSheet;
    if (!item.isExtra) {
      document.getElementById('shNoteSaveBtn').onclick = () => {
        handleSaveNote(item.id, document.getElementById('shNoteInput').value.trim());
      };
      document.getElementById('shSkipBtn').onclick = () => handleToggleSkip(item.id);
    } else {
      document.getElementById('shRemoveExtraBtn').onclick = () => handleRemoveExtra(item.id);
      document.querySelectorAll('[data-set-cat]').forEach((b) => {
        b.onclick = () => handleSetExtraCategory(item.id, b.dataset.setCat);
      });
    }
  }

  function openLunchSheet() {
    openSheet(`
      <div class="sheet-head">
        <h2 style="margin:0;font-size:18px;font-weight:900;">🍱 ランチ分を追加</h2>
        <button class="sheet-close" id="shCloseBtn" type="button">✕</button>
      </div>
      <div class="sheet-block" style="gap:8px;">
        <div style="font-size:13px;font-weight:800;color:var(--primary);">📅 iCloudカレンダーから自動計算</div>
        <div style="font-size:12px;color:var(--muted);line-height:1.5;">
          平日5日 −（綾音出社日・お弁当おやすみ）− 1日<br />
          ※ 鶏むね肉 250g/日・卵 2個/日（2人合計）
        </div>
        <button id="shAutoLunchBtn" class="full-btn primary" type="button">📅 カレンダーから自動計算して追加</button>
      </div>
      <div style="display:flex;flex-direction:column;gap:8px;">
        <div style="font-size:13px;font-weight:800;color:var(--muted);">または日数を手動で選ぶ（上書き追加）</div>
        <div style="display:flex;flex-direction:column;gap:6px;">
          ${[1, 2, 3, 4, 5].map((d) => `
            <button class="choice-btn ${d === 3 ? 'active' : ''}" data-lunch-days="${d}" type="button" style="text-align:left;padding:10px 12px;font-size:14px;">
              <strong>${d}日分</strong>（鶏むね肉 ${d * 250}g ／ 卵 ${d * 2}個）
            </button>
          `).join('')}
        </div>
      </div>
    `);

    document.getElementById('shCloseBtn').onclick = closeSheet;
    document.getElementById('shAutoLunchBtn').onclick = async () => {
      const btn = document.getElementById('shAutoLunchBtn');
      if (btn.disabled) return;
      btn.disabled = true;
      btn.textContent = '⏳ カレンダー確認中…';
      try {
        const res = await apiPost({ action: 'calc_and_add_lunch' });
        if (res.state) data.state = res.state;
        saveCache();
        closeSheet();
        render();
        const info = res.lunchInfo || {};
        const exList = (info.excludedDays || []).map((x) => `${String(x.date || '').slice(5)} ${x.reasons.join('/')}`).join('、');
        if (info.lunchDays > 0) {
          showToast(`🍱 ${info.lunchDays}日分（鶏むね${info.chickenGrams}g・卵${info.eggsCount}個）を追加${exList ? '（除外：' + exList + '）' : ''}`);
        } else {
          showToast(`🍱 今週はランチ分0日でした${exList ? '（除外：' + exList + '）' : ''}`);
        }
      } catch (err) {
        btn.disabled = false;
        btn.textContent = '📅 カレンダーから自動計算して追加';
        showToast('⚠️ カレンダー取得に失敗しました。下の手動ボタンをお試しください');
      }
    };

    document.querySelectorAll('[data-lunch-days]').forEach((btn) => {
      btn.onclick = () => {
        const days = Number(btn.dataset.lunchDays);
        // 楽観的UI反映
        data.state.extrasList = (data.state.extrasList || []).filter((x) => !(x && x.tag === 'ランチ分' && !x.checked));
        const now = Date.now();
        data.state.extrasList.push(
          { id: 'ex_' + now + '_c', name: `鶏むね肉（${days * 250}g）`, category: 'meat', tag: 'ランチ分', checked: false, createdAt: now },
          { id: 'ex_' + (now + 1) + '_e', name: `卵（${days * 2}個）`, category: 'chilled', tag: 'ランチ分', checked: false, createdAt: now + 1 }
        );
        saveCache();
        closeSheet();
        showToast(`🍱 ランチ${days}日分（鶏むね${days * 250}g・卵${days * 2}個）を追加`);
        render();
        enqueueAction({ action: 'set_lunch_days', days });
      };
    });
  }

  function openCompleteConfirmSheet() {
    const st = data.state;
    const label = (st.activeSeries === 'lipid' ? '脂質オフ ' : '糖質オフ ') + st.activeWeek + '週目（' + (st.activeVer === '7d' ? '7日' : '5日') + '）';
    const nextRot = getNextRotation(st.activeSeries, st.activeWeek);
    openSheet(`
      <div class="sheet-head">
        <h2 style="margin:0;font-size:19px;font-weight:900;">🏁 買い物を完了しますか？</h2>
        <button class="sheet-close" id="shCloseBtn" type="button">✕</button>
      </div>
      <div class="sheet-block" style="font-size:14px;line-height:1.6;">
        <div><strong>「${escHtml(label)}」</strong> を履歴に記録します。</div>
        <div style="color:var(--primary);font-weight:800;">・自動で次回「${escHtml(nextRot.label)}」へ切替</div>
        <div style="color:var(--muted);">・チェックと今週パスをすべてリセット</div>
        <div style="color:var(--muted);">・今週のついで買いを自動消去</div>
      </div>
      <button id="shConfirmCompleteBtn" class="full-btn primary" type="button">完了して次回へ進む</button>
      <button id="shCancelCompleteBtn" class="full-btn" type="button">まだ買い物を続ける</button>
    `);
    document.getElementById('shCloseBtn').onclick = closeSheet;
    document.getElementById('shCancelCompleteBtn').onclick = closeSheet;
    document.getElementById('shConfirmCompleteBtn').onclick = handleCompleteShopping;
  }

  // ---- Rendering ----
  function renderShopTab() {
    const st = data.state;
    const all = getDisplayShoppingList();
    const skippedMap = st.skippedMap || {};
    const pending = all.filter((it) => !isItemChecked(it) && !skippedMap[it.id]);
    const done = all.filter((it) => isItemChecked(it) && !skippedMap[it.id]);
    const skipped = all.filter((it) => !!skippedMap[it.id]);

    const order = normalizeOrder(st.categoryOrder);
    let html = `
      <button id="openLunchBtn" class="stock-launcher" type="button">
        <span>🍱 ランチ分を追加（カレンダー自動計算）</span>
        <span class="stock-badge active">追加 ›</span>
      </button>
    `;

    let any = false;
    order.forEach((catId) => {
      const list = pending.filter((it) => it.category === catId);
      if (!list.length) return;
      any = true;
      html += `
        <section class="cat-section">
          <div class="cat-header">
            <span class="cat-title">${CATEGORY_META[catId] || catId}</span>
            <span class="cat-count">${list.length}品</span>
          </div>
          <div class="cat-list">
          ${list.map((it) => {
            const isOpen = !it.isExtra && ui.expandedItemId === it.id;
            const uses = isOpen ? findMenusUsingItemDetailed(it) : [];
            if (it.isExtra) {
              return `
                <div class="item-wrap">
                  <div class="item-card compact">
                    <button class="check-hit" data-check-id="${escHtml(it.id)}" type="button" aria-label="${escHtml(it.name)}をカゴに入れる">
                      <span class="check-circle" aria-hidden="true"></span>
                    </button>
                    <div class="item-body" data-more-id="${escHtml(it.id)}">
                      <div class="item-line">
                        <span class="item-name">${escHtml(it.name)}</span>
                        <span class="extra-tag">${escHtml(it.tag || 'ついで')}</span>
                      </div>
                    </div>
                    <button class="more-btn compact" data-more-id="${escHtml(it.id)}" type="button" aria-label="詳細">⋯</button>
                  </div>
                </div>
              `;
            }
            const qtyText = it.qty && it.qty !== '確認' ? it.qty : '';
            const inlineMeta = [qtyText, it.note ? `(${it.note})` : ''].filter(Boolean).join(' ');
            return `
              <div class="item-wrap">
                <div class="item-card compact">
                  <button class="check-hit" data-check-id="${escHtml(it.id)}" type="button" aria-label="${escHtml(it.name)}をカゴに入れる">
                    <span class="check-circle" aria-hidden="true"></span>
                  </button>
                  <div class="item-body" data-expand-id="${escHtml(it.id)}">
                    <div class="item-line">
                      <span class="item-name">${escHtml(it.name)}</span>${inlineMeta ? `<span class="item-meta">：${escHtml(inlineMeta)}</span>` : ''}
                    </div>
                  </div>
                  <button class="expand-chevron ${isOpen ? 'open' : ''}" data-expand-id="${escHtml(it.id)}" type="button" aria-label="用途・代替を開閉" aria-expanded="${isOpen ? 'true' : 'false'}">${isOpen ? '▴' : '▾'}</button>
                </div>
                ${isOpen ? `
                  <div class="item-accordion">
                    ${it.substitute ? `<div class="sub-badge">🔄 代替案：${escHtml(it.substitute)}</div>` : ''}
                    <div class="usage-heading">🍳 何に使うか（使う料理一覧）</div>
                    ${uses.length ? `
                      <div class="usage-list">
                        ${uses.map((u) => `
                          <div class="usage-row">
                            <span class="usage-text">${escHtml(u.day_label)}｜${escHtml(u.dish_name)}${u.ingredient_detail ? `（${escHtml(u.ingredient_detail)}）` : ''}</span>
                            ${u.image_file_id ? `<button class="photo-btn" data-photo-id="${escHtml(u.image_file_id)}" data-photo-title="${escHtml(u.day_label + ' ' + u.dish_name)}" type="button">📸 画像</button>` : ''}
                          </div>
                        `).join('')}
                      </div>
                    ` : `<div class="usage-empty">個別レシピ紐づけなし（常備・汎用）</div>`}
                    <div class="accordion-actions">
                      <button class="acc-action-btn" data-note-id="${escHtml(it.id)}" type="button">✏️ メモ編集</button>
                      <button class="acc-action-btn" data-skip-id="${escHtml(it.id)}" type="button">⏭ 今週パス</button>
                    </div>
                  </div>
                ` : ''}
              </div>
            `;
          }).join('')}
          </div>
        </section>
      `;
    });

    if (!any) {
      html += `
        <div class="empty-done-card">
          <div style="font-size:38px;">🎉</div>
          <div style="font-size:19px;font-weight:900;margin-top:6px;">すべてカゴに入りました！</div>
          <div style="font-size:14px;color:var(--muted);margin-top:4px;">下のボタンで履歴に記録＆リセットできます</div>
        </div>
      `;
    }

    const draft = ui.extraDraft || '';
    const selCat = ui.extraCat || guessCategory(draft);
    html += `
      <div class="extra-box" style="flex-direction:column;">
        <div style="display:flex;gap:8px;">
          <input id="extraInput" class="extra-input" type="text" value="${escHtml(draft)}" placeholder="➕ ついで買いを追加…" />
          <button id="extraAddBtn" class="btn-primary" type="button">追加</button>
        </div>
        <div style="display:flex;gap:6px;overflow-x:auto;padding-bottom:2px;">
          ${Object.keys(CATEGORY_META).filter((c) => c !== 'stock_buy').map((c) => `
            <button class="choice-btn ${c === selCat ? 'active' : ''}" data-extra-cat="${c}" type="button" style="flex-shrink:0;padding:8px 10px;font-size:13px;white-space:nowrap;">${CATEGORY_META[c]}</button>
          `).join('')}
        </div>
      </div>
    `;

    if (done.length || skipped.length) {
      html += `
        <div class="done-box">
          <button id="doneToggleBtn" class="done-toggle" type="button">
            <span>✅ カゴに入れた済み（${done.length}）${skipped.length ? '・パス（' + skipped.length + '）' : ''}</span>
            <span>${ui.doneOpen ? '▲' : '▼'}</span>
          </button>
          ${ui.doneOpen ? `
            <div class="done-list">
              ${done.map((it) => `
                <button class="done-row" data-uncheck-id="${escHtml(it.id)}" type="button">
                  <span class="strike">✓ ${escHtml(it.name)}（${escHtml(it.qty)}）</span>
                  <span class="undo">戻す</span>
                </button>
              `).join('')}
              ${skipped.map((it) => `
                <button class="done-row" data-unskip-id="${escHtml(it.id)}" type="button">
                  <span>⏭ パス：${escHtml(it.name)}</span>
                  <span class="undo">戻す</span>
                </button>
              `).join('')}
            </div>
          ` : ''}
        </div>
      `;
    }

    html += `
      <button id="completeBtn" class="complete-btn" type="button">
        🏁 買い物完了＆次回リセット
      </button>
    `;

    const main = document.getElementById('appMain');
    main.innerHTML = html;

    // Bind events
    document.getElementById('openLunchBtn').onclick = openLunchSheet;
    document.getElementById('completeBtn').onclick = openCompleteConfirmSheet;

    const extraInp = document.getElementById('extraInput');
    document.getElementById('extraAddBtn').onclick = () => {
      const c = ui.extraCat || guessCategory(extraInp.value);
      ui.extraDraft = '';
      handleAddExtra(extraInp.value, c);
    };
    extraInp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        const c = ui.extraCat || guessCategory(extraInp.value);
        ui.extraDraft = '';
        handleAddExtra(extraInp.value, c);
      }
    });
    extraInp.addEventListener('input', () => { ui.extraDraft = extraInp.value; });
    extraInp.addEventListener('change', () => {
      ui.extraDraft = extraInp.value;
      if (!ui.extraCat) render();
    });
    main.querySelectorAll('[data-extra-cat]').forEach((b) => {
      b.onclick = () => { ui.extraCat = b.dataset.extraCat; ui.extraDraft = extraInp.value; render(); };
    });

    const itemById = {};
    all.forEach((it) => { itemById[it.id] = it; });

    main.querySelectorAll('[data-check-id]').forEach((card) => {
      card.onclick = (e) => {
        e.stopPropagation();
        const it = itemById[card.dataset.checkId];
        if (it) handleToggleCheck(it);
      };
    });

    main.querySelectorAll('[data-expand-id]').forEach((el) => {
      el.onclick = (e) => {
        e.stopPropagation();
        const id = el.dataset.expandId;
        ui.expandedItemId = ui.expandedItemId === id ? null : id;
        render();
      };
    });

    main.querySelectorAll('[data-photo-id]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        openPhotoModal(btn.dataset.photoId, btn.dataset.photoTitle);
      };
    });

    main.querySelectorAll('[data-more-id]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const it = itemById[btn.dataset.moreId];
        if (it) openItemSheet(it);
      };
    });

    main.querySelectorAll('[data-note-id]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const it = itemById[btn.dataset.noteId];
        if (it) openItemSheet(it);
      };
    });

    main.querySelectorAll('[data-skip-id]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        ui.expandedItemId = null;
        handleToggleSkip(btn.dataset.skipId);
      };
    });

    const doneToggle = document.getElementById('doneToggleBtn');
    if (doneToggle) {
      doneToggle.onclick = () => {
        ui.doneOpen = !ui.doneOpen;
        render();
      };
    }

    main.querySelectorAll('[data-uncheck-id]').forEach((btn) => {
      btn.onclick = () => {
        const it = itemById[btn.dataset.uncheckId];
        if (it) handleToggleCheck(it);
      };
    });

    main.querySelectorAll('[data-unskip-id]').forEach((btn) => {
      btn.onclick = () => handleToggleSkip(btn.dataset.unskipId);
    });
  }

  function renderMenuTab() {
    const st = data.state;
    const weekMenus = data.menus
      .filter((m) => m.series === st.activeSeries && m.week === st.activeWeek)
      .sort((a, b) => a.dayNum - b.dayNum);

    const main = document.getElementById('appMain');
    if (!weekMenus.length) {
      main.innerHTML = `<div class="empty-done-card">献立データを読み込み中です…</div>`;
      return;
    }

    main.innerHTML = weekMenus.map((m) => {
      const is5dOff = st.activeVer === '5d' && m.dayNum > 5;
      const expanded = ui.expandedMenuDay === m.dayNum;
      return `
        <article class="menu-card ${is5dOff ? 'dimmed' : ''}" data-menu-day="${m.dayNum}">
          <div class="menu-card-top">
            <span class="day-badge">${escHtml(m.dayLabel)}${is5dOff ? '（5日Ver除外）' : ''}</span>
            <span class="nutr-badge">${escHtml(m.nutrition)}</span>
          </div>
          <div class="menu-main">${escHtml(m.mainDish)}</div>
          ${m.subDishes ? `<div class="menu-sub">${escHtml(m.subDishes)}</div>` : ''}
          <div class="menu-card-actions">
            ${expanded ? `<span style="font-size:12px;color:var(--primary);font-weight:700;">材料を閉じる ▴</span>` : `<span style="font-size:12px;color:var(--primary);font-weight:700;">タップで使う材料を見る ▾</span>`}
            ${m.image_file_id
              ? `<button class="photo-btn" data-photo-id="${escHtml(m.image_file_id)}" data-photo-title="${escHtml(m.dayLabel + '・' + m.mainDish)}" type="button">📸 レシピ画像</button>`
              : `<span class="photo-btn disabled" aria-disabled="true">画像未登録</span>`}
          </div>
          ${expanded ? `
            <div class="menu-ings">
              ${(m.dishes || []).map((d) => `
                <div>
                  <div style="font-weight:800;margin-bottom:2px;">・${escHtml(d.name)}</div>
                  <div style="color:var(--muted);padding-left:14px;line-height:1.5;">${escHtml((d.ingredients || []).join(' ／ '))}</div>
                </div>
              `).join('')}
            </div>
          ` : ''}
        </article>
      `;
    }).join('');

    main.querySelectorAll('[data-photo-id]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        openPhotoModal(btn.dataset.photoId, btn.dataset.photoTitle);
      };
    });

    main.querySelectorAll('[data-menu-day]').forEach((card) => {
      card.onclick = () => {
        const d = Number(card.dataset.menuDay);
        ui.expandedMenuDay = ui.expandedMenuDay === d ? null : d;
        render();
      };
    });
  }

  function renderSettingsTab() {
    const st = data.state;
    const order = normalizeOrder(st.categoryOrder);
    const main = document.getElementById('appMain');

    main.innerHTML = `
      <div style="display:flex;flex-direction:column;gap:8px;">
        <div class="section-heading">⚙️ スーパー売り場順（入口→レジ順）</div>
        ${order.map((catId, idx) => `
          <div class="order-row">
            <span style="font-size:15px;font-weight:800;">${idx + 1}. ${CATEGORY_META[catId] || catId}</span>
            <div class="order-btns">
              <button class="icon-btn" data-move="${idx}:-1" ${idx === 0 ? 'disabled' : ''} type="button">↑</button>
              <button class="icon-btn" data-move="${idx}:1" ${idx === order.length - 1 ? 'disabled' : ''} type="button">↓</button>
            </div>
          </div>
        `).join('')}
      </div>

      <div style="display:flex;flex-direction:column;gap:8px;">
        <div class="section-heading">📅 買い物履歴（ローテーション）</div>
        ${(data.history || []).slice(0, 16).map((h) => `
          <div class="history-row">
            <div>
              <div style="font-size:15px;font-weight:800;">${escHtml(h.label)}</div>
              <div style="font-size:13px;color:var(--muted);">${escHtml(h.completedAt)}</div>
            </div>
            <span class="ver-pill" style="background:var(--bg);color:var(--fg);border:1px solid var(--border);">${h.ver === '5d' ? '5日' : '7日'}</span>
          </div>
        `).join('')}
      </div>
    `;

    main.querySelectorAll('[data-move]').forEach((btn) => {
      btn.onclick = () => {
        const [idx, dir] = btn.dataset.move.split(':').map(Number);
        handleMoveCategory(idx, dir);
      };
    });
  }

  async function triggerAlexaSyncAction(btn, defaultLabel) {
    if (!btn || btn.disabled) return;
    btn.disabled = true;
    btn.textContent = '⏳ 取込中…';
    try {
      await apiPost({ action: 'trigger_alexa_sync' });
      showToast('🔄 Alexaリストを取込中…（約20秒で自動反映）');
    } catch (err) {
      const msg = String(err && err.message || '');
      if (msg.includes('github_pat_not_set')) {
        showToast('⚠️ 初期設定（GitHubトークン）が未完了です');
      } else {
        showToast('⚠️ Alexa取込の起動に失敗しました');
      }
    } finally {
      setTimeout(() => {
        if (btn && btn.isConnected) {
          btn.disabled = false;
          btn.textContent = defaultLabel;
        }
      }, 4000);
    }
  }

  function formatSyncMeta(meta) {
    if (!meta || !meta.at) return '毎週日曜 9:00 に自動同期';
    const d = new Date(meta.at);
    if (isNaN(d.getTime())) return '毎週日曜 9:00 に自動同期';
    const m = d.getMonth() + 1;
    const day = d.getDate();
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const cnt = typeof meta.count === 'number' ? `（${meta.count}件取込）` : '';
    return `最終同期：${m}/${day} ${hh}:${mm}${cnt}`;
  }

  function renderAlexaTab() {
    const st = data.state;
    const alexaAll = (st.extrasList || [])
      .filter((ex) => ex.tag === 'Alexa')
      .map((ex) => ({
        id: ex.id,
        category: CATEGORY_META[ex.category] ? ex.category : guessCategory(ex.name),
        name: ex.name,
        qty: 'Alexa',
        tag: 'Alexa',
        note: '',
        isExtra: true,
        extraChecked: !!ex.checked
      }));
    const pending = alexaAll.filter((it) => !it.extraChecked);
    const done = alexaAll.filter((it) => it.extraChecked);

    const main = document.getElementById('appMain');
    let html = `
      <div class="alexa-panel-head">
        <div>
          <div class="alexa-meta-title">🔊 Alexa 買い物リスト</div>
          <div class="alexa-meta-sub">${escHtml(formatSyncMeta(st.lastAlexaSync))}</div>
          <div class="alexa-meta-sub">※ 買い物タブにも自動で合流しています</div>
        </div>
        <button id="alexaTabSyncBtn" class="alexa-sync-btn" type="button">🔄 今すぐ同期</button>
      </div>
    `;

    if (pending.length) {
      html += `
        <section class="cat-section">
          <div class="cat-header">
            <span class="cat-title">未購入の Alexa リスト</span>
            <span class="cat-count">${pending.length}品</span>
          </div>
          <div class="cat-list">
            ${pending.map((it) => `
              <div class="item-wrap">
                <div class="item-card compact">
                  <button class="check-hit" data-check-id="${escHtml(it.id)}" type="button" aria-label="${escHtml(it.name)}をカゴに入れる">
                    <span class="check-circle" aria-hidden="true"></span>
                  </button>
                  <div class="item-body" data-more-id="${escHtml(it.id)}">
                    <div class="item-line">
                      <span class="item-name">${escHtml(it.name)}</span>
                      <span class="alexa-cat-pill">${escHtml(CATEGORY_META[it.category] || it.category)}</span>
                    </div>
                  </div>
                  <button class="more-btn compact" data-more-id="${escHtml(it.id)}" type="button" aria-label="詳細">⋯</button>
                </div>
              </div>
            `).join('')}
          </div>
        </section>
      `;
    } else {
      html += `
        <div class="empty-done-card">
          <div style="font-size:32px;">🔊</div>
          <div style="font-size:16px;font-weight:900;margin-top:6px;">Alexaリストに未購入品はありません</div>
          <div style="font-size:13px;color:var(--muted);margin-top:4px;">Echoに「アレクサ、買い物リストに〇〇を追加」と言うと、毎週日曜9時（または上のボタン）で取り込まれます</div>
        </div>
      `;
    }

    if (done.length) {
      html += `
        <div class="done-box">
          <button id="alexaDoneToggleBtn" class="done-toggle" type="button">
            <span>✅ カゴに入れた済み（${done.length}）</span>
            <span>${ui.doneOpen ? '▲' : '▼'}</span>
          </button>
          ${ui.doneOpen ? `
            <div class="done-list">
              ${done.map((it) => `
                <button class="done-row" data-uncheck-id="${escHtml(it.id)}" type="button">
                  <span class="strike">✓ ${escHtml(it.name)}</span>
                  <span class="undo">戻す</span>
                </button>
              `).join('')}
            </div>
          ` : ''}
        </div>
      `;
    }

    main.innerHTML = html;

    document.getElementById('alexaTabSyncBtn').onclick = () => {
      triggerAlexaSyncAction(document.getElementById('alexaTabSyncBtn'), '🔄 今すぐ同期');
    };

    const byId = {};
    alexaAll.forEach((it) => { byId[it.id] = it; });

    main.querySelectorAll('[data-check-id]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const it = byId[btn.dataset.checkId];
        if (it) handleToggleCheck(it);
      };
    });
    main.querySelectorAll('[data-more-id]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const it = byId[btn.dataset.moreId];
        if (it) openItemSheet(it);
      };
    });
    const dToggle = document.getElementById('alexaDoneToggleBtn');
    if (dToggle) {
      dToggle.onclick = () => { ui.doneOpen = !ui.doneOpen; render(); };
    }
    main.querySelectorAll('[data-uncheck-id]').forEach((btn) => {
      btn.onclick = () => {
        const it = byId[btn.dataset.uncheckId];
        if (it) handleToggleCheck(it);
      };
    });
  }

  function render() {
    const st = data.state;
    const prefix = st.activeSeries === 'lipid' ? '🥗 脂質オフ' : '🥩 糖質オフ';
    document.getElementById('headerWeekLabel').textContent = `${prefix} ${st.activeWeek}週目`;
    document.getElementById('headerVerBadge').textContent = st.activeVer === '5d' ? '5日' : '7日';

    const all = getDisplayShoppingList().filter((it) => !(st.skippedMap && st.skippedMap[it.id]));
    const doneCount = all.filter(isItemChecked).length;
    const remain = all.length - doneCount;
    const pct = all.length ? Math.round((doneCount / all.length) * 100) : 100;

    document.getElementById('remainCount').textContent = String(remain);
    document.getElementById('progressBar').style.width = `${pct}%`;

    ['shop', 'alexa', 'menu', 'settings'].forEach((t) => {
      const el = document.getElementById('tab-' + t);
      if (el) el.className = 'nav-btn' + (ui.tab === t ? ' active' : '');
    });

    if (ui.tab === 'shop') renderShopTab();
    else if (ui.tab === 'alexa') renderAlexaTab();
    else if (ui.tab === 'menu') renderMenuTab();
    else renderSettingsTab();
  }

  // ---- Boot & Auth ----
  function showLock(errMsg) {
    document.getElementById('appShell').style.display = 'none';
    document.getElementById('lockScreen').style.display = 'flex';
    document.getElementById('keyError').textContent = errMsg || '';
  }

  function showApp() {
    document.getElementById('lockScreen').style.display = 'none';
    document.getElementById('appShell').style.display = 'flex';
  }

  async function initWithKey(key) {
    accessKey = String(key || '').trim();
    if (!accessKey) {
      showLock('');
      return;
    }
    localStorage.setItem(STORAGE_KEY_TOKEN, accessKey);
    showApp();
    const hadCache = loadCache();
    loadQueue();
    if (hadCache) {
      render();
    }
    const res = await fetchBootstrap(hadCache);
    if (res === 'forbidden') {
      localStorage.removeItem(STORAGE_KEY_TOKEN);
      showLock('アクセスキーが正しくありません');
      return;
    }
    if (pendingQueue.length > 0) flushQueue();
    startPolling();
  }

  function boot() {
    // Wire static controls
    document.getElementById('weekTriggerBtn').onclick = openWeekSheet;
    document.getElementById('syncPillBtn').onclick = () => {
      if (pendingQueue.length > 0) flushQueue();
      else pollSync();
      showToast('最新状態を確認しました');
    };
    document.getElementById('sheetOverlay').onclick = (e) => {
      if (e.target.id === 'sheetOverlay') closeSheet();
    };
    document.getElementById('photoCloseBtn').onclick = closePhotoModal;
    document.getElementById('photoZoomBtn').onclick = togglePhotoZoom;
    document.getElementById('photoModalStage').onclick = (e) => {
      if (e.target.id === 'photoModalStage') closePhotoModal();
    };
    ['shop', 'alexa', 'menu', 'settings'].forEach((t) => {
      document.getElementById('tab-' + t).onclick = () => {
        ui.tab = t;
        closeSheet();
        render();
        window.scrollTo({ top: 0, behavior: 'instant' });
      };
    });

    document.getElementById('keySubmitBtn').onclick = () => {
      initWithKey(document.getElementById('keyInput').value);
    };
    document.getElementById('keyInput').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') initWithKey(e.target.value);
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && accessKey) {
        pollSync();
      }
    });
    window.addEventListener('online', () => {
      if (accessKey) {
        flushQueue();
        pollSync();
      }
    });

    // Register Service Worker
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }

    // Check ?key= in URL first, then localStorage
    const params = new URLSearchParams(location.search);
    const urlKey = params.get('key');
    if (urlKey) {
      localStorage.setItem(STORAGE_KEY_TOKEN, urlKey);
      // Clean URL so key isn't exposed in address bar screenshots
      try {
        history.replaceState(null, '', location.pathname);
      } catch (e) {}
      initWithKey(urlKey);
      return;
    }

    const savedKey = localStorage.getItem(STORAGE_KEY_TOKEN);
    if (savedKey) {
      initWithKey(savedKey);
    } else {
      showLock('');
    }
  }

  boot();
})();

(function () {
  'use strict';

  const AUTH_KEY = 'h27_auth_v1';
  const CACHE_CFG_KEY = 'h27_cache_config_v1';
  const CACHE_STATE_KEY = 'h27_cache_state_v1';

  let creds = null; // { owner, repo, token }
  let config = null;
  let state = { dailyLogs: [], workouts: [], expenses: [], clinic: {} };
  let stateSha = null;
  let audioCtx = null;
  let timerId = null;
  let remSec = 0;
  let waterSyncTimer = null;
  let selectedReaction = '';
  let toastTimer = null;

  // Register Service Worker for fast iPhone Home Screen & offline shell caching
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    });
  }

  /* ---------------- Utilities ---------------- */

  function esc(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function b64ToUtf8(b64) {
    const bin = atob(b64.replace(/\s+/g, ''));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }

  function utf8ToB64(str) {
    const bytes = new TextEncoder().encode(str);
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }

  function todayISO() {
    const d = new Date();
    const local = new Date(d.getTime() - d.getTimezoneOffset() * 60000);
    return local.toISOString().slice(0, 10);
  }

  function shiftISO(dateStr, days) {
    const parts = dateStr.split('-').map(Number);
    const d = new Date(parts[0], parts[1] - 1, parts[2] + days);
    const local = new Date(d.getTime() - d.getTimezoneOffset() * 60000);
    return local.toISOString().slice(0, 10);
  }

  function getMondayISO(dateStr) {
    const parts = dateStr.split('-').map(Number);
    const d = new Date(parts[0], parts[1] - 1, parts[2]);
    const day = d.getDay(); // 0=Sun..6=Sat
    const diff = day === 0 ? -6 : 1 - day;
    d.setDate(d.getDate() + diff);
    const local = new Date(d.getTime() - d.getTimezoneOffset() * 60000);
    return local.toISOString().slice(0, 10);
  }

  function nowHHMM() {
    const d = new Date();
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }

  function showToast(msg, isError) {
    const el = document.getElementById('toast');
    el.textContent = msg;
    el.className = 'toast' + (isError ? ' is-err' : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.className = 'toast hidden'; }, 3600);
  }

  function setSyncStatus(mode, text) {
    const dot = document.getElementById('syncDot');
    const lbl = document.getElementById('syncText');
    dot.className = 'dot' + (mode === 'syncing' ? ' syncing' : (mode === 'err' ? ' err' : ''));
    lbl.textContent = text;
  }

  function saveLocalCaches() {
    try {
      if (config) localStorage.setItem(CACHE_CFG_KEY, JSON.stringify(config));
      if (state) localStorage.setItem(CACHE_STATE_KEY, JSON.stringify(state));
    } catch (e) {}
  }

  /* ---------------- GitHub API Storage ---------------- */

  async function ghFetchFile(path) {
    const url = `https://api.github.com/repos/${encodeURIComponent(creds.owner)}/${encodeURIComponent(creds.repo)}/contents/${path}?_t=${Date.now()}`;
    const res = await fetch(url, {
      cache: 'no-store',
      headers: {
        Authorization: `Bearer ${creds.token}`,
        Accept: 'application/vnd.github+json'
      }
    });
    if (!res.ok) {
      const errBody = await res.json().catch(() => ({}));
      const err = new Error(errBody.message || `GitHub HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    const json = await res.json();
    const parsed = JSON.parse(b64ToUtf8(json.content));
    return { data: parsed, sha: json.sha };
  }

  async function ghWriteFile(path, obj, sha, message) {
    const url = `https://api.github.com/repos/${encodeURIComponent(creds.owner)}/${encodeURIComponent(creds.repo)}/contents/${path}`;
    const body = {
      message: message || `Update ${path}`,
      content: utf8ToB64(JSON.stringify(obj, null, 2)),
      sha: sha || undefined
    };
    const res = await fetch(url, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${creds.token}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(body)
    });
    if (!res.ok) {
      const errBody = await res.json().catch(() => ({}));
      const err = new Error(errBody.message || `GitHub PUT HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    const out = await res.json();
    return out.content && out.content.sha ? out.content.sha : null;
  }

  function normalizeState(raw) {
    const s = raw && typeof raw === 'object' ? raw : {};
    return {
      dailyLogs: Array.isArray(s.dailyLogs) ? s.dailyLogs : [],
      workouts: Array.isArray(s.workouts) ? s.workouts : [],
      expenses: Array.isArray(s.expenses) ? s.expenses : [],
      clinic: s.clinic && typeof s.clinic === 'object' ? s.clinic : {}
    };
  }

  async function loadAllFromGitHub(isInitial) {
    setSyncStatus('syncing', 'Syncing...');
    try {
      const [cfgRes, stateRes] = await Promise.all([
        ghFetchFile('config.json'),
        ghFetchFile('state.json')
      ]);
      config = cfgRes.data;
      state = normalizeState(stateRes.data);
      stateSha = stateRes.sha;
      saveLocalCaches();
      setSyncStatus('ok', 'Synced • Private GitHub');
      return true;
    } catch (err) {
      if (err.status === 401 || err.status === 403 || err.status === 404) {
        throw err;
      }
      // Offline fallback from local cache if available
      const cachedCfg = localStorage.getItem(CACHE_CFG_KEY);
      const cachedState = localStorage.getItem(CACHE_STATE_KEY);
      if (cachedCfg && cachedState) {
        config = JSON.parse(cachedCfg);
        state = normalizeState(JSON.parse(cachedState));
        setSyncStatus('err', 'Offline Cache');
        if (!isInitial) showToast('Offline mode: loaded cached data', true);
        return true;
      }
      throw err;
    }
  }

  async function commitState(mutatorFn, commitMsg) {
    setSyncStatus('syncing', 'Saving...');
    // Optimistically apply locally first so UI feels immediate
    mutatorFn(state);
    saveLocalCaches();

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const latest = await ghFetchFile('state.json');
        const freshState = normalizeState(latest.data);
        mutatorFn(freshState);
        const newSha = await ghWriteFile('state.json', freshState, latest.sha, commitMsg);
        state = freshState;
        stateSha = newSha;
        saveLocalCaches();
        setSyncStatus('ok', 'Synced • Private GitHub');
        return true;
      } catch (err) {
        if ((err.status === 409 || err.status === 422) && attempt === 0) {
          continue; // Retry once on SHA race
        }
        setSyncStatus('err', 'Sync Pending');
        showToast('Saved locally, GitHub sync failed: ' + err.message, true);
        return false;
      }
    }
    return false;
  }

  /* ---------------- Auth Flow ---------------- */

  async function initAuth() {
    const raw = localStorage.getItem(AUTH_KEY);
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.owner && parsed.repo && parsed.token) {
          creds = parsed;
          const cachedCfg = localStorage.getItem(CACHE_CFG_KEY);
          const cachedState = localStorage.getItem(CACHE_STATE_KEY);
          if (cachedCfg && cachedState) {
            config = JSON.parse(cachedCfg);
            state = normalizeState(JSON.parse(cachedState));
            bootstrapApp(true);
            try {
              await loadAllFromGitHub(false);
              buildDailyStaticUI();
              renderAll();
            } catch (e) {}
            return;
          }
          await loadAllFromGitHub(true);
          bootstrapApp(true);
          return;
        }
      } catch (err) {
        creds = null;
        showToast('Session expired or token invalid: ' + err.message, true);
      }
    }
    document.getElementById('authScreen').classList.remove('hidden');
    document.getElementById('appRoot').classList.add('hidden');
  }

  document.getElementById('authForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('btnUnlock');
    const owner = document.getElementById('inOwner').value.trim();
    const repo = document.getElementById('inRepo').value.trim();
    const token = document.getElementById('inToken').value.trim();
    const remember = document.getElementById('inRemember').checked;

    if (!owner || !repo || !token) return;
    creds = { owner, repo, token };
    btn.disabled = true;
    btn.textContent = 'Connecting...';
    try {
      await loadAllFromGitHub(true);
      if (remember) {
        localStorage.setItem(AUTH_KEY, JSON.stringify(creds));
      } else {
        localStorage.removeItem(AUTH_KEY);
      }
      bootstrapApp(false);
    } catch (err) {
      creds = null;
      showToast('Unlock failed: ' + err.message, true);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Unlock & Load Private Data';
    }
  });

  document.getElementById('btnLock').addEventListener('click', () => {
    if (!confirm('Sign out and clear saved GitHub token from this browser?')) return;
    localStorage.removeItem(AUTH_KEY);
    creds = null;
    document.getElementById('inToken').value = '';
    document.getElementById('appRoot').classList.add('hidden');
    document.getElementById('authScreen').classList.remove('hidden');
  });

  document.getElementById('btnRefresh').addEventListener('click', async () => {
    try {
      await loadAllFromGitHub(false);
      renderAll();
      showToast('Synced latest data from private GitHub!');
    } catch (err) {
      showToast('Refresh failed: ' + err.message, true);
    }
  });

  /* ---------------- Ring SVG Helper ---------------- */

  function ringSVG(pct, strokeColor) {
    const clamped = Math.max(0, Math.min(100, pct));
    const r = 20;
    const c = 2 * Math.PI * r;
    const offset = c - (clamped / 100) * c;
    return (
      '<svg class="ring-svg" viewBox="0 0 52 52">' +
      '<circle cx="26" cy="26" r="' + r + '" fill="none" stroke="var(--border-subtle)" stroke-width="5" />' +
      '<circle cx="26" cy="26" r="' + r + '" fill="none" stroke="' + strokeColor + '" stroke-width="5" stroke-linecap="round" ' +
      'stroke-dasharray="' + c.toFixed(1) + '" stroke-dashoffset="' + offset.toFixed(1) + '" transform="rotate(-90 26 26)" />' +
      '<text x="26" y="30" text-anchor="middle" font-size="11" font-weight="700" fill="var(--fg)">' + Math.round(clamped) + '%</text>' +
      '</svg>'
    );
  }

  /* ---------------- Meal & Macro Calculation ---------------- */

  function calcMealMacros(mealDef, mealEntry) {
    const checked = new Set((mealEntry && Array.isArray(mealEntry.items)) ? mealEntry.items : []);
    let kcal = 0, p = 0, f = 0, c = 0, fib = 0;

    let hasOilTrigger = true;
    if (Array.isArray(mealDef.oilTriggerIds) && mealDef.oilTriggerIds.length) {
      hasOilTrigger = mealDef.oilTriggerIds.some((id) => checked.has(id));
      if (hasOilTrigger && mealDef.baseOil) {
        kcal += Number(mealDef.baseOil.kcal) || 0;
        f += Number(mealDef.baseOil.f) || 0;
      }
    }

    (mealDef.items || []).forEach((it) => {
      if (!checked.has(it.id)) return;
      if (mealDef.oilSkipId && it.id === mealDef.oilSkipId && !hasOilTrigger) return;
      kcal += Number(it.kcal) || 0;
      p += Number(it.p) || 0;
      f += Number(it.f) || 0;
      c += Number(it.c) || 0;
      fib += Number(it.fib) || 0;
    });

    return {
      kcal: Math.max(0, Math.round(kcal)),
      p: Math.max(0, Math.round(p)),
      f: Math.max(0, Math.round(f)),
      c: Math.max(0, Math.round(c)),
      fib: Math.max(0, Math.round(fib))
    };
  }

  function calcAllDayMacros(dayEntry) {
    let kcal = 0, p = 0, f = 0, c = 0, fib = 0;
    const mealsMap = (dayEntry && dayEntry.meals) ? dayEntry.meals : {};
    (config.meals || []).forEach((m) => {
      const sub = calcMealMacros(m, mealsMap[m.id]);
      kcal += sub.kcal;
      p += sub.p;
      f += sub.f;
      c += sub.c;
      fib += sub.fib;
    });
    return { kcal, p, f, c, fib };
  }

  function readDailyFormData() {
    const date = document.getElementById('dailyDate').value || todayISO();
    const meals = {};
    (config.meals || []).forEach((m) => {
      const timeEl = document.getElementById('mealTime_' + m.id);
      const checked = [];
      (m.items || []).forEach((it) => {
        const cb = document.getElementById('mealItem_' + m.id + '_' + it.id);
        if (cb && cb.checked) checked.push(it.id);
      });
      const rec = {
        time: timeEl ? timeEl.value : (m.defaultTime || ''),
        items: checked
      };
      if (m.hasDishSelect) {
        const dishEl = document.getElementById('mealDish_' + m.id);
        rec.dish = dishEl ? dishEl.value : '';
      }
      if (m.hasFruitSelect) {
        const fruitEl = document.getElementById('mealFruit_' + m.id);
        rec.fruit = fruitEl ? fruitEl.value : '';
      }
      meals[m.id] = rec;
    });

    const activities = {};
    (config.activities || []).forEach((act) => {
      const cb = document.getElementById('actDone_' + act.id);
      const tm = document.getElementById('actTime_' + act.id);
      activities[act.id] = {
        done: Boolean(cb && cb.checked),
        time: tm ? tm.value : ''
      };
    });

    const activePulse = document.querySelector('#pulsePills .seg-btn.active');
    const activeSolo = document.querySelector('#soloPills .seg-btn.active');

    return {
      date,
      isBaseline: false,
      weight: parseFloat(document.getElementById('inWeight').value) || null,
      waist: parseFloat(document.getElementById('inWaist').value) || null,
      sleepHrs: parseFloat(document.getElementById('inSleepHrs').value) || null,
      rhr: parseInt(document.getElementById('inRhr').value, 10) || null,
      reflux: parseInt(document.getElementById('inReflux').value, 10) || 1,
      energy: parseInt(document.getElementById('inEnergy').value, 10) || 6,
      waterL: Math.max(0, Math.round((parseFloat(document.getElementById('inWaterL').value) || 0) * 100) / 100),
      pulse: {
        status: activePulse ? activePulse.dataset.val : '',
        time: document.getElementById('inPulseTime').value || ''
      },
      solo: {
        count: activeSolo ? activeSolo.dataset.val : '0',
        time: document.getElementById('inSoloTime').value || ''
      },
      meals,
      activities,
      note: document.getElementById('inDayNote').value.trim()
    };
  }

  /* ---------------- Dynamic UI Builders from Private Config ---------------- */

  function buildDailyStaticUI() {
    document.getElementById('hdrTitle').textContent = config.appTitle || 'Tracker';
    document.getElementById('hdrSub').textContent = config.subtitle || '';

    const pm = config.privateMarkers || {};
    document.getElementById('lblMarkersTitle').textContent = pm.sectionTitle || 'AM Check';
    document.getElementById('lblPulseName').textContent = pm.pulseLabel || 'Marker A';
    document.getElementById('lblSoloName').textContent = pm.soloLabel || 'Marker B';

    const pulseWrap = document.getElementById('pulsePills');
    pulseWrap.innerHTML = '';
    (pm.pulseOptions || ['', 'No', 'Light', 'Strong']).filter((x) => x !== '').forEach((opt) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'seg-btn';
      b.dataset.val = opt;
      b.textContent = opt;
      b.addEventListener('click', () => {
        const wasActive = b.classList.contains('active');
        pulseWrap.querySelectorAll('.seg-btn').forEach((x) => x.classList.remove('active'));
        if (!wasActive) {
          b.classList.add('active');
          if (!document.getElementById('inPulseTime').value) {
            document.getElementById('inPulseTime').value = nowHHMM();
          }
        }
      });
      pulseWrap.appendChild(b);
    });

    const soloWrap = document.getElementById('soloPills');
    soloWrap.innerHTML = '';
    (pm.soloOptions || ['0', '1', '2+']).forEach((opt) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'seg-btn';
      b.dataset.val = opt;
      b.textContent = opt;
      b.addEventListener('click', () => {
        soloWrap.querySelectorAll('.seg-btn').forEach((x) => x.classList.remove('active'));
        b.classList.add('active');
        if (opt !== '0' && !document.getElementById('inSoloTime').value) {
          document.getElementById('inSoloTime').value = nowHHMM();
        }
      });
      soloWrap.appendChild(b);
    });

    // Build Meal Breakdown Cards
    const mealContainer = document.getElementById('mealCardsContainer');
    mealContainer.innerHTML = '';
    (config.meals || []).forEach((m) => {
      const card = document.createElement('div');
      card.className = 'card meal-card';

      let presetsHtml = '';
      if (Array.isArray(m.presets) && m.presets.length) {
        presetsHtml = '<div class="meal-presets">' +
          m.presets.map((pr, idx) => `<button type="button" class="chip-btn meal-preset" data-meal="${esc(m.id)}" data-preset="${idx}">${esc(pr.label)}</button>`).join('') +
          `<button type="button" class="chip-btn meal-clear" data-meal="${esc(m.id)}">Clear</button>` +
          '</div>';
      }

      let extraSelectHtml = '';
      if (m.hasDishSelect) {
        const opts = (config.dishes || []).map((d) => `<option value="${esc(d)}">${esc(d)}</option>`).join('');
        extraSelectHtml += `<select id="mealDish_${esc(m.id)}"><option value="">Select dish...</option>${opts}</select>`;
      }
      if (m.hasFruitSelect) {
        const opts = (config.fruits || []).map((fr) => `<option value="${esc(fr)}">${esc(fr)}</option>`).join('');
        extraSelectHtml += `<select id="mealFruit_${esc(m.id)}"><option value="">Select today's fruit...</option>${opts}</select>`;
      }

      const itemsHtml = (m.items || []).map((it) => {
        const macroStr = it.kcal !== 0 || it.p !== 0
          ? `${it.kcal > 0 ? it.kcal : it.kcal} kcal &bull; ${it.p}g P`
          : 'Check';
        return (
          `<label class="meal-item-row">` +
          `<span class="meal-item-left">` +
          `<input type="checkbox" class="meal-item-cb" data-meal="${esc(m.id)}" id="mealItem_${esc(m.id)}_${esc(it.id)}" />` +
          `<span class="meal-item-title">${esc(it.label)}</span>` +
          `</span>` +
          `<span class="meal-item-macro">${macroStr}</span>` +
          `</label>`
        );
      }).join('');

      card.innerHTML =
        `<div class="row-between">` +
          `<div><h2>${esc(m.title)}</h2><div id="mealSub_${esc(m.id)}" class="muted tabular">0 kcal &bull; 0g P</div></div>` +
          `<input id="mealTime_${esc(m.id)}" type="time" value="${esc(m.defaultTime || '')}" class="time-mini" />` +
        `</div>` +
        presetsHtml +
        extraSelectHtml +
        `<div class="stack-sm">${itemsHtml}</div>`;

      mealContainer.appendChild(card);
    });

    // Meal Checkbox & Preset Listeners
    mealContainer.querySelectorAll('.meal-item-cb').forEach((cb) => {
      cb.addEventListener('change', () => {
        updateLiveDailyIndicators();
      });
    });

    mealContainer.querySelectorAll('.meal-preset').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mealId = btn.dataset.meal;
        const idx = parseInt(btn.dataset.preset, 10);
        const mealDef = (config.meals || []).find((x) => x.id === mealId);
        if (!mealDef || !mealDef.presets || !mealDef.presets[idx]) return;
        const targetIds = new Set(mealDef.presets[idx].items || []);
        (mealDef.items || []).forEach((it) => {
          const cb = document.getElementById(`mealItem_${mealId}_${it.id}`);
          if (cb) cb.checked = targetIds.has(it.id);
        });
        const tEl = document.getElementById(`mealTime_${mealId}`);
        if (tEl && !tEl.value && mealDef.defaultTime) tEl.value = mealDef.defaultTime;
        updateLiveDailyIndicators();
      });
    });

    mealContainer.querySelectorAll('.meal-clear').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mealId = btn.dataset.meal;
        const mealDef = (config.meals || []).find((x) => x.id === mealId);
        if (!mealDef) return;
        (mealDef.items || []).forEach((it) => {
          const cb = document.getElementById(`mealItem_${mealId}_${it.id}`);
          if (cb) cb.checked = false;
        });
        updateLiveDailyIndicators();
      });
    });

    // Activities Checklist with Time Pickers
    const actContainer = document.getElementById('activitiesContainer');
    actContainer.innerHTML = '';
    (config.activities || []).forEach((act) => {
      const row = document.createElement('div');
      row.className = 'act-row';
      row.innerHTML =
        `<label class="act-left">` +
          `<input type="checkbox" id="actDone_${esc(act.id)}" />` +
          `<span>${esc(act.label)}</span>` +
        `</label>` +
        `<input type="time" id="actTime_${esc(act.id)}" class="time-mini" />`;
      const cb = row.querySelector('input[type="checkbox"]');
      const tm = row.querySelector('input[type="time"]');
      cb.addEventListener('change', () => {
        if (cb.checked && !tm.value) {
          tm.value = act.defaultTime || nowHHMM();
        }
      });
      actContainer.appendChild(row);
    });

    // Populate Budget Dropdowns from Private Config
    const bud = config.budget || {};
    const catSel = document.getElementById('expCategory');
    catSel.innerHTML = (bud.categories || []).map((c) => `<option value="${esc(c.id)}">${esc(c.label)}</option>`).join('');

    const venSel = document.getElementById('expVendor');
    venSel.innerHTML = (bud.vendors || ['Costco', 'Amazon', 'Grocery', 'Restaurant / Takeout', 'Other'])
      .map((v) => `<option value="${esc(v)}">${esc(v)}</option>`).join('');

    const reactWrap = document.getElementById('dineReactionPills');
    reactWrap.innerHTML = '';
    const reactions = bud.reactions || ['Great', 'Normal', 'Mild Bloat', 'Reflux', 'Energy Crash'];
    selectedReaction = reactions[1] || 'Normal';
    reactions.forEach((r) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'seg-btn' + (r === selectedReaction ? ' active' : '');
      b.textContent = r;
      b.addEventListener('click', () => {
        selectedReaction = r;
        reactWrap.querySelectorAll('.seg-btn').forEach((x) => x.classList.remove('active'));
        b.classList.add('active');
      });
      reactWrap.appendChild(b);
    });

    // Populate Lift Selector from Private Workout Templates
    const liftNames = new Set();
    const tpls = config.workoutTemplates || {};
    ['primer', 'expert_acc', 'expert_int'].forEach((ph) => {
      if (!tpls[ph]) return;
      Object.values(tpls[ph]).forEach((arr) => arr.forEach((ex) => liftNames.add(ex.name)));
    });
    const liftSel = document.getElementById('chartLiftSelect');
    liftSel.innerHTML = [...liftNames].map((n) => `<option value="${esc(n)}">${esc(n)}</option>`).join('');
  }

  /* ---------------- Daily Load / Live Indicators ---------------- */

  function loadDayIntoForm(dateStr) {
    const found = state.dailyLogs.find((l) => l.date === dateStr);
    document.getElementById('inWeight').value = found && found.weight ? found.weight : '';
    document.getElementById('inWaist').value = found && found.waist ? found.waist : '';
    document.getElementById('inSleepHrs').value = found && found.sleepHrs ? found.sleepHrs : (found ? '' : '7.5');
    document.getElementById('inRhr').value = found && found.rhr ? found.rhr : '';
    document.getElementById('inReflux').value = String((found && found.reflux) || 1);
    const eng = (found && found.energy) || 6;
    document.getElementById('inEnergy').value = String(eng);
    document.getElementById('lblEnergy').textContent = eng + ' / 10';
    document.getElementById('inWaterL').value = found && found.waterL != null ? Number(found.waterL).toFixed(2) : '0.00';
    document.getElementById('inDayNote').value = (found && found.note) || '';

    // Private markers
    const pStatus = found && found.pulse ? found.pulse.status : '';
    document.getElementById('inPulseTime').value = (found && found.pulse && found.pulse.time) || '';
    document.querySelectorAll('#pulsePills .seg-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.val === pStatus);
    });
    const sCount = found && found.solo && found.solo.count != null ? String(found.solo.count) : '0';
    document.getElementById('inSoloTime').value = (found && found.solo && found.solo.time) || '';
    document.querySelectorAll('#soloPills .seg-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.val === sCount);
    });

    // Meals
    const mealsData = (found && found.meals) || {};
    (config.meals || []).forEach((m) => {
      const mData = mealsData[m.id] || {};
      const tEl = document.getElementById('mealTime_' + m.id);
      if (tEl) tEl.value = mData.time || m.defaultTime || '';
      const setItems = new Set(Array.isArray(mData.items) ? mData.items : []);
      (m.items || []).forEach((it) => {
        const cb = document.getElementById(`mealItem_${m.id}_${it.id}`);
        if (cb) cb.checked = setItems.has(it.id);
      });
      if (m.hasDishSelect) {
        const dEl = document.getElementById('mealDish_' + m.id);
        if (dEl) dEl.value = mData.dish || '';
      }
      if (m.hasFruitSelect) {
        const fEl = document.getElementById('mealFruit_' + m.id);
        if (fEl) fEl.value = mData.fruit || '';
      }
    });

    // Activities
    const actsData = (found && found.activities) || {};
    (config.activities || []).forEach((act) => {
      const aData = actsData[act.id] || {};
      const cb = document.getElementById('actDone_' + act.id);
      const tm = document.getElementById('actTime_' + act.id);
      if (cb) cb.checked = Boolean(aData.done);
      if (tm) tm.value = aData.time || '';
    });

    updateLiveDailyIndicators();
  }

  function updateLiveDailyIndicators() {
    const draft = readDailyFormData();
    const targets = config.targets || { startWeightKg: 82, goalWeightKg: 90, waterL: 2.8, kcalTarget: 2800 };

    // Meal subtotals
    (config.meals || []).forEach((m) => {
      const sub = calcMealMacros(m, draft.meals[m.id]);
      const el = document.getElementById('mealSub_' + m.id);
      if (el) el.textContent = `${sub.kcal} kcal • ${sub.p}g P • ${sub.f}g F • ${sub.c}g C`;
    });

    const tot = calcAllDayMacros(draft);
    document.getElementById('kpiKcal').textContent = tot.kcal.toLocaleString() + ' kcal';
    document.getElementById('kpiMacroSub').textContent = `${tot.p}g P • ${tot.f}g F • ${tot.c}g C • ${tot.fib}g Fib`;
    const kcalPct = ((tot.kcal / (targets.kcalTarget || 2800)) * 100);
    document.getElementById('ringKcal').innerHTML = ringSVG(kcalPct, 'var(--primary)');

    // Water
    const wL = draft.waterL || 0;
    const goalL = targets.waterL || 2.8;
    const waterPct = (wL / goalL) * 100;
    document.getElementById('kpiWater').textContent = wL.toFixed(2) + ' L';
    document.getElementById('kpiWaterSub').textContent = `Target ${goalL.toFixed(1)} L`;
    document.getElementById('ringWater').innerHTML = ringSVG(waterPct, 'var(--accent)');
    document.getElementById('lblWaterBar').textContent = `${wL.toFixed(2)} / ${goalL.toFixed(2)} L`;
    document.getElementById('waterBarFill').style.width = Math.min(100, waterPct).toFixed(0) + '%';
  }

  function refreshTopKPIs() {
    const targets = config.targets || { startWeightKg: 82, goalWeightKg: 90, waterL: 2.8 };
    const logs = [...state.dailyLogs].sort((a, b) => a.date.localeCompare(b.date));
    const latest = logs[logs.length - 1] || {};
    const curW = Number(latest.weight) || targets.startWeightKg;
    const curWaist = Number(latest.waist) || 32.0;

    document.getElementById('kpiWeightLbl').textContent = `Weight -> ${targets.goalWeightKg} kg`;
    document.getElementById('kpiWeight').textContent = curW.toFixed(1) + ' kg';
    document.getElementById('kpiWaist').textContent = `${curWaist.toFixed(1)}" waist • RHR ${latest.rhr || '--'}`;
    const span = Math.max(1, targets.goalWeightKg - targets.startWeightKg);
    const wPct = Math.max(4, Math.min(100, ((curW - targets.startWeightKg) / span) * 100));
    document.getElementById('ringWeight').innerHTML = ringSVG(wPct, 'var(--indigo)');

    // Phase Badge
    const now = todayISO();
    const rules = config.phaseRules || [];
    let phaseLabel = config.defaultPhaseLabel || 'Active';
    for (const r of rules) {
      if (now <= r.until) { phaseLabel = r.label; break; }
    }
    document.getElementById('phaseBadge').textContent = phaseLabel;

    // Weekly Budget & Consistency KPI
    const wkStart = getMondayISO(todayISO());
    const wkEnd = shiftISO(wkStart, 6);
    const wkSpend = state.expenses
      .filter((ex) => ex.date >= wkStart && ex.date <= wkEnd)
      .reduce((acc, ex) => acc + (Number(ex.price) || 0), 0);
    const realLogs = logs.filter((l) => !l.isBaseline).slice(-7);
    const sleepDays = realLogs.filter((l) => l.activities && l.activities.wakeOnTime && l.activities.wakeOnTime.done).length;
    const realWo = state.workouts.filter((w) => !w.isBaseline).slice(-7).length;
    document.getElementById('kpiWeekSpend').textContent = '$' + wkSpend.toFixed(2);
    document.getElementById('kpiConsistency').textContent = `${sleepDays}/7 sleep • ${realWo} workouts`;
    document.getElementById('ringConsistency').innerHTML = ringSVG((sleepDays / 7) * 100, 'var(--amber)');

    updateLiveDailyIndicators();
  }

  /* ---------------- Workout Tab ---------------- */

  function findLastExerciseSets(exName) {
    const sorted = [...state.workouts].sort((a, b) => b.date.localeCompare(a.date));
    for (const w of sorted) {
      const m = (w.exercises || []).find((e) => e.name === exName);
      if (m && Array.isArray(m.sets) && m.sets.length) return m.sets;
    }
    return null;
  }

  function renderWorkoutForm() {
    const tpls = config.workoutTemplates || {};
    const phase = document.getElementById('woPhase').value;
    const day = document.getElementById('woDay').value;
    const list = day.startsWith('Travel')
      ? (tpls[day] || [])
      : ((tpls[phase] && tpls[phase][day]) || []);
    const container = document.getElementById('woExercises');
    container.innerHTML = '';

    list.forEach((ex, idx) => {
      const prev = findLastExerciseSets(ex.name);
      const prevTxt = prev ? 'Last: ' + prev.map((s) => `${s.w}lb x ${s.r}`).join(' | ') : 'First logged session';

      let setsHtml = '';
      for (let s = 0; s < ex.sets; s++) {
        const defW = prev && prev[s] ? prev[s].w : (prev && prev[0] ? prev[0].w : '');
        const defR = prev && prev[s] ? prev[s].r : '';
        setsHtml +=
          `<div class="wo-set">` +
            `<span class="muted">S${s + 1}</span>` +
            `<input type="number" step="2.5" inputmode="decimal" data-ex="${idx}" data-set="${s}" data-field="w" value="${esc(defW)}" placeholder="lb" class="wo-input tabular" />` +
            `<span class="muted">&times;</span>` +
            `<input type="number" inputmode="numeric" data-ex="${idx}" data-set="${s}" data-field="r" value="${esc(defR)}" placeholder="reps" class="wo-input tabular" />` +
          `</div>`;
      }

      const card = document.createElement('div');
      card.className = 'subcard';
      card.innerHTML =
        `<div style="font-weight:700;font-size:13px;">${idx + 1}. ${esc(ex.name)}</div>` +
        `<div class="muted">Target: ${esc(ex.target)} &bull; <strong style="color:var(--accent);">${esc(prevTxt)}</strong></div>` +
        `<div class="wo-sets">${setsHtml}</div>`;
      container.appendChild(card);
    });
  }

  /* ---------------- Budget Module ---------------- */

  function refreshBudgetUI() {
    const mon = document.getElementById('budgetMonth').value || todayISO().slice(0, 7);
    const wkStart = getMondayISO(todayISO());
    const wkEnd = shiftISO(wkStart, 6);
    const targetBrk = (config.budget && config.budget.weeklyBreakfastTarget) || 20;

    let wkBrk = 0, wkLunch = 0, wkDine = 0, wkDineCount = 0;
    let moBulk = 0, moAmazon = 0, moCostco = 0, moAll = 0;
    const moCats = { breakfast_snack: 0, lunch_dinner: 0, amazon_costco: 0, dine_out: 0 };

    state.expenses.forEach((ex) => {
      const price = Number(ex.price) || 0;
      if (ex.date >= wkStart && ex.date <= wkEnd) {
        if (ex.category === 'breakfast_snack') wkBrk += price;
        else if (ex.category === 'lunch_dinner') wkLunch += price;
        else if (ex.category === 'dine_out') { wkDine += price; wkDineCount += 1; }
      }
      if (ex.date && ex.date.startsWith(mon)) {
        moAll += price;
        if (moCats[ex.category] !== undefined) moCats[ex.category] += price;
        if (ex.category === 'amazon_costco') {
          moBulk += price;
          if (ex.vendor === 'Amazon') moAmazon += price;
          else if (ex.vendor === 'Costco') moCostco += price;
        }
      }
    });

    document.getElementById('budWkBrk').textContent = '$' + wkBrk.toFixed(2);
    const brkPct = Math.min(100, (wkBrk / targetBrk) * 100);
    const barEl = document.getElementById('budWkBrkBar');
    barEl.style.width = brkPct.toFixed(0) + '%';
    barEl.style.background = wkBrk > targetBrk ? 'var(--rose)' : 'linear-gradient(90deg, var(--accent), var(--primary))';
    document.getElementById('budWkBrkSub').textContent = `${wkStart.slice(5)}..${wkEnd.slice(5)} • Target $${targetBrk.toFixed(0)}/wk`;

    document.getElementById('budWkLunch').textContent = '$' + wkLunch.toFixed(2);
    document.getElementById('budWkDine').textContent = '$' + wkDine.toFixed(2);
    document.getElementById('budWkDineSub').textContent = `${wkDineCount} meal(s) this week`;

    document.getElementById('budMoBulk').textContent = '$' + moBulk.toFixed(2);
    document.getElementById('budMoTotalSub').textContent = `Amazon $${moAmazon.toFixed(0)} • Costco $${moCostco.toFixed(0)} | Month All: $${moAll.toFixed(2)}`;
    document.getElementById('budMoHeader').textContent = `${mon} • Total $${moAll.toFixed(2)}`;

    // Monthly Category SVG Bars
    const rows = [
      { label: 'Breakfast+Snack', val: moCats.breakfast_snack, color: 'var(--accent)' },
      { label: 'Lunch+Dinner', val: moCats.lunch_dinner, color: 'var(--primary)' },
      { label: 'Amazon/Costco', val: moCats.amazon_costco, color: 'var(--indigo)' },
      { label: 'Dine-Out', val: moCats.dine_out, color: 'var(--amber)' }
    ];
    const maxV = Math.max(10, ...rows.map((r) => r.val));
    const W = 460, rowH = 34, H = rows.length * rowH + 14;
    let barsSvg = '';
    rows.forEach((r, idx) => {
      const y = idx * rowH + 10;
      const bw = Math.max(2, (r.val / maxV) * 230);
      barsSvg += `<text x="6" y="${y + 16}" font-size="12" fill="var(--fg)">${esc(r.label)}</text>`;
      barsSvg += `<rect x="135" y="${y + 4}" width="230" height="16" rx="8" fill="var(--border-subtle)" />`;
      barsSvg += `<rect x="135" y="${y + 4}" width="${bw.toFixed(1)}" height="16" rx="8" fill="${r.color}" />`;
      barsSvg += `<text x="376" y="${y + 16}" font-size="12" font-weight="700" fill="var(--fg)">$${r.val.toFixed(2)}</text>`;
    });
    document.getElementById('chartBudget').innerHTML = `<svg viewBox="0 0 ${W} ${H}" style="width:100%;min-width:290px;height:auto;">${barsSvg}</svg>`;

    // Dine-out Feeling Digest
    const dineLogs = state.expenses.filter((e) => e.category === 'dine_out' && e.date && e.date.startsWith(mon));
    const digestEl = document.getElementById('dineDigest');
    if (!dineLogs.length) {
      digestEl.textContent = 'No dine-out meals logged for ' + mon + ' yet.';
    } else {
      const triggers = dineLogs.filter((d) => d.reaction && d.reaction !== 'Great' && d.reaction !== 'Normal');
      digestEl.innerHTML =
        `<strong>${dineLogs.length} dine-out(s) in ${esc(mon)}:</strong> ` +
        (triggers.length
          ? `${triggers.length} caused reactions (${triggers.map((t) => `${esc(t.item)} @ ${esc(t.time || '--')} -> ${esc(t.reaction)}`).join('; ')})`
          : 'All digested cleanly (Great/Normal)! Look good.');
    }

    // Expense Ledger
    const sorted = [...state.expenses].sort((a, b) => (b.date + (b.time || '')).localeCompare(a.date + (a.time || '')));
    document.getElementById('expCount').textContent = `${sorted.length} entries`;
    const listEl = document.getElementById('expenseList');
    if (!sorted.length) {
      listEl.innerHTML = '<div class="muted" style="padding:18px 0;text-align:center;">No grocery or dine-out expenses logged yet.</div>';
      return;
    }

    const catMap = {};
    ((config.budget && config.budget.categories) || []).forEach((c) => { catMap[c.id] = c.label; });

    listEl.innerHTML = sorted.slice(0, 40).map((ex) => {
      let tagHtml = '';
      if (ex.category === 'dine_out' && ex.reaction) {
        const cls = (ex.reaction === 'Reflux' || ex.reaction === 'Energy Crash') ? 'bad' : (ex.reaction === 'Mild Bloat' ? 'warn' : '');
        tagHtml = `<span class="tag ${cls}">${esc(ex.reaction)}</span>`;
      }
      const noteTxt = ex.feelingNote || ex.note || '';
      return (
        `<div class="subcard stack-sm">` +
          `<div class="row-between">` +
            `<div><strong>${esc(ex.item)}</strong> <span class="tag neutral">${esc(ex.vendor || catMap[ex.category] || ex.category)}</span> ${tagHtml}</div>` +
            `<strong class="tabular">$${(Number(ex.price) || 0).toFixed(2)}</strong>` +
          `</div>` +
          `<div class="row-between">` +
            `<span class="muted">${esc(ex.date)} ${ex.time ? '@ ' + esc(ex.time) : ''} &bull; ${esc(catMap[ex.category] || ex.category)}${noteTxt ? ' &bull; ' + esc(noteTxt) : ''}</span>` +
            `<button type="button" class="btn-sm btn-danger exp-del" data-id="${esc(ex.id)}">Delete</button>` +
          `</div>` +
        `</div>`
      );
    }).join('');

    listEl.querySelectorAll('.exp-del').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!confirm('Delete this expense entry?')) return;
        const id = btn.dataset.id;
        await commitState((st) => {
          st.expenses = (st.expenses || []).filter((x) => x.id !== id);
        }, `Remove expense ${id}`);
        renderAll();
        showToast('Expense removed');
      });
    });
  }

  /* ---------------- SVG Charts Tab ---------------- */

  function drawLineSVG(containerId, seriesList, suffix, minFixed, maxFixed) {
    const el = document.getElementById(containerId);
    if (!seriesList.length || seriesList.every((s) => !s.points.length)) {
      el.innerHTML = '<div class="muted" style="padding:28px 0;text-align:center;">Log 1+ entries to see chart.</div>';
      return;
    }
    const vals = seriesList.flatMap((s) => s.points.map((p) => p.y));
    const minY = minFixed !== null ? minFixed : Math.floor(Math.min(...vals) - 2);
    const maxY = maxFixed !== null ? maxFixed : Math.ceil(Math.max(...vals) + 2);
    const span = Math.max(1, maxY - minY);
    const W = 500, H = 200, padL = 44, padR = 14, padT = 18, padB = 28;
    const pW = W - padL - padR, pH = H - padT - padB;
    const maxLen = Math.max(...seriesList.map((s) => s.points.length));

    let grid = '';
    for (let i = 0; i <= 4; i++) {
      const yVal = minY + (span * i) / 4;
      const yPx = padT + pH - (pH * i) / 4;
      grid += `<line x1="${padL}" y1="${yPx}" x2="${W - padR}" y2="${yPx}" stroke="var(--border-subtle)" stroke-dasharray="3,3" />`;
      grid += `<text x="${padL - 6}" y="${yPx + 4}" text-anchor="end" fill="var(--muted)" font-size="11">${yVal.toFixed(0)}${suffix}</text>`;
    }

    let paths = '';
    seriesList.forEach((s) => {
      const pts = s.points;
      if (!pts.length) return;
      const coords = pts.map((pt, idx) => ({
        x: pts.length === 1 ? padL + pW / 2 : padL + (pW * idx) / (maxLen - 1 || 1),
        y: padT + pH - ((pt.y - minY) / span) * pH,
        label: pt.label
      }));
      if (coords.length > 1) {
        const d = coords.map((c, i) => (i === 0 ? 'M ' : 'L ') + c.x.toFixed(1) + ' ' + c.y.toFixed(1)).join(' ');
        paths += `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="2.5" stroke-linecap="round" />`;
      }
      coords.forEach((c, idx) => {
        paths += `<circle cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="4" fill="${s.color}" />`;
        if (idx === 0 || idx === coords.length - 1 || coords.length <= 6) {
          paths += `<text x="${c.x.toFixed(1)}" y="${H - 6}" text-anchor="middle" fill="var(--muted)" font-size="11">${esc(c.label)}</text>`;
        }
      });
    });

    const legend = seriesList.map((s) =>
      `<span style="display:inline-flex;align-items:center;gap:5px;margin-right:12px;font-size:11px;"><span style="width:9px;height:9px;border-radius:50%;background:${s.color};display:inline-block;"></span>${esc(s.name)}</span>`
    ).join('');
    el.innerHTML = `<div style="margin-bottom:4px;">${legend}</div><svg viewBox="0 0 ${W} ${H}" style="width:100%;min-width:290px;height:auto;">${grid}${paths}</svg>`;
  }

  function renderWaterChart(logs) {
    const el = document.getElementById('chartWater');
    const pts = logs.filter((l) => l.waterL != null).map((l) => ({ label: l.date.slice(5), y: Number(l.waterL) || 0 }));
    if (!pts.length) {
      el.innerHTML = '<div class="muted" style="padding:28px 0;text-align:center;">Log daily water to view chart.</div>';
      return;
    }
    const goal = (config.targets && config.targets.waterL) || 2.8;
    const maxY = Math.max(3.5, Math.ceil(Math.max(...pts.map((p) => p.y))));
    const W = 500, H = 200, padL = 38, padR = 14, padT = 18, padB = 28;
    const pW = W - padL - padR, pH = H - padT - padB;
    const slotW = pW / pts.length;
    const barW = Math.min(28, slotW * 0.65);

    const goalY = padT + pH - (goal / maxY) * pH;
    let svg = `<line x1="${padL}" y1="${goalY}" x2="${W - padR}" y2="${goalY}" stroke="var(--accent)" stroke-dasharray="4,3" stroke-width="1.5" />`;
    svg += `<text x="${padL - 5}" y="${goalY + 4}" text-anchor="end" font-size="11" fill="var(--accent)">${goal}L</text>`;

    pts.forEach((pt, idx) => {
      const h = (pt.y / maxY) * pH;
      const x = padL + idx * slotW + (slotW - barW) / 2;
      const y = padT + pH - h;
      const col = pt.y >= goal ? 'var(--accent)' : 'var(--primary)';
      svg += `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(2, h).toFixed(1)}" rx="4" fill="${col}" />`;
      if (idx === 0 || idx === pts.length - 1 || pts.length <= 7) {
        svg += `<text x="${(x + barW / 2).toFixed(1)}" y="${H - 6}" text-anchor="middle" font-size="11" fill="var(--muted)">${esc(pt.label)}</text>`;
      }
    });
    el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" style="width:100%;min-width:290px;height:auto;">${svg}</svg>`;
  }

  function renderCharts() {
    const targets = config.targets || { startWeightKg: 82, goalWeightKg: 90 };
    document.getElementById('chartWeightGoal').textContent = `${targets.startWeightKg} -> ${targets.goalWeightKg} kg`;

    const logs = [...state.dailyLogs].sort((a, b) => a.date.localeCompare(b.date)).slice(-14);
    const wPts = logs.filter((l) => l.weight).map((l) => ({ label: l.date.slice(5), y: Number(l.weight) }));
    drawLineSVG('chartWeight', [{ name: 'Weight (kg)', color: 'var(--indigo)', points: wPts }], 'kg', targets.startWeightKg - 4, targets.goalWeightKg + 2);

    renderWaterChart(logs);

    const ePts = logs.filter((l) => l.energy).map((l) => ({ label: l.date.slice(5), y: Number(l.energy) }));
    const rPts = logs.filter((l) => l.reflux).map((l) => ({ label: l.date.slice(5), y: Number(l.reflux) }));
    const pulsePts = logs
      .filter((l) => l.pulse && l.pulse.status)
      .map((l) => ({ label: l.date.slice(5), y: l.pulse.status === 'Strong' ? 9 : (l.pulse.status === 'Light' ? 5 : 1) }));
    const pmName = (config.privateMarkers && config.privateMarkers.pulseLabel) || 'Signal';
    const bioSeries = [
      { name: 'Energy (1-10)', color: 'var(--accent)', points: ePts },
      { name: 'Reflux (1-5)', color: 'var(--amber)', points: rPts }
    ];
    if (pulsePts.length) bioSeries.push({ name: pmName, color: 'var(--primary)', points: pulsePts });
    drawLineSVG('chartBio', bioSeries, '', 0, 10);

    const liftName = document.getElementById('chartLiftSelect').value || '';
    const liftKey = liftName.toLowerCase().includes('pull-up') ? 'pull-up' : liftName.toLowerCase();
    const wos = [...state.workouts].sort((a, b) => a.date.localeCompare(b.date));
    const liftPts = [];
    wos.forEach((w) => {
      const ex = (w.exercises || []).find((e) => e.name.toLowerCase().includes(liftKey));
      if (ex && ex.sets && ex.sets.length) {
        const topW = Math.max(...ex.sets.map((s) => Number(s.w) || 0));
        if (topW > 0) liftPts.push({ label: w.date.slice(5), y: topW });
      }
    });
    drawLineSVG('chartLift', [{ name: liftName + ' (Top lb)', color: 'var(--primary)', points: liftPts }], 'lb', null, null);
  }

  /* ---------------- Clinic & Logs Tab ---------------- */

  function renderClinicAndLogs() {
    const cEl = document.getElementById('clinicList');
    cEl.innerHTML = '';
    (config.clinicItems || []).forEach((item) => {
      const row = document.createElement('label');
      row.className = 'subcard row-wrap';
      row.style.alignItems = 'flex-start';
      row.style.cursor = 'pointer';
      const checked = Boolean(state.clinic && state.clinic[item.id]);
      row.innerHTML =
        `<input type="checkbox" ${checked ? 'checked' : ''} />` +
        `<div style="flex:1;min-width:0;">` +
          `<div style="font-size:12.5px;font-weight:600;">${esc(item.label)}</div>` +
          (item.note ? `<div class="muted">${esc(item.note)}</div>` : '') +
        `</div>`;
      row.querySelector('input').addEventListener('change', async (e) => {
        const val = e.target.checked;
        await commitState((st) => {
          st.clinic = st.clinic || {};
          st.clinic[item.id] = val;
        }, `Update checklist ${item.id}`);
        showToast('Checklist synced');
      });
      cEl.appendChild(row);
    });

    const items = [];
    state.dailyLogs.forEach((l) => {
      const m = calcAllDayMacros(l);
      items.push({
        kind: 'Day Log',
        date: l.date,
        text: `${l.weight || '-'} kg | ${l.waterL != null ? Number(l.waterL).toFixed(2) : '0.00'}L water | ${m.kcal} kcal (${m.p}g P) | Energy ${l.energy || '-'}/10`
      });
    });
    state.workouts.forEach((w) => {
      items.push({
        kind: 'Workout',
        date: w.date,
        text: `${w.day} (${w.phase}) ${w.time ? '@ ' + w.time : ''} • ${(w.exercises || []).length} lifts • ${w.cardioMin || 0}m Z2`
      });
    });
    state.expenses.forEach((ex) => {
      items.push({
        kind: 'Spend',
        date: ex.date,
        text: `$${(Number(ex.price) || 0).toFixed(2)} • ${ex.item} (${ex.vendor || ex.category})`
      });
    });
    items.sort((a, b) => b.date.localeCompare(a.date));
    document.getElementById('recentLogs').innerHTML = items.slice(0, 20).map((it) =>
      `<div class="subcard"><div class="row-between"><strong>${esc(it.kind)}</strong><span class="muted">${esc(it.date)}</span></div>` +
      `<div class="muted" style="margin-top:3px;">${esc(it.text)}</div></div>`
    ).join('');
  }

  /* ---------------- Render Orchestration & Listeners ---------------- */

  function renderAll() {
    loadDayIntoForm(document.getElementById('dailyDate').value || todayISO());
    refreshTopKPIs();
    renderWorkoutForm();
    refreshBudgetUI();
    renderCharts();
    renderClinicAndLogs();
  }

  function bootstrapApp(fromSaved) {
    document.getElementById('authScreen').classList.add('hidden');
    document.getElementById('appRoot').classList.remove('hidden');

    buildDailyStaticUI();

    const today = todayISO();
    document.getElementById('dailyDate').value = today;
    document.getElementById('woDate').value = today;
    document.getElementById('expDate').value = today;
    document.getElementById('expTime').value = nowHHMM();
    document.getElementById('budgetMonth').value = today.slice(0, 7);

    // Auto-select current training phase & weekday (Mon-Fri)
    const dowNames = ['Mon', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Mon'];
    const dow = dowNames[new Date().getDay()];
    const woDayEl = document.getElementById('woDay');
    if (woDayEl && dow) woDayEl.value = dow;
    const woPhaseEl = document.getElementById('woPhase');
    if (woPhaseEl) {
      if (today <= '2027-01-17') woPhaseEl.value = 'primer';
      else if (today <= '2027-02-07') woPhaseEl.value = 'expert_acc';
      else woPhaseEl.value = 'expert_int';
    }

    renderAll();

    if (fromSaved) {
      // Non-blocking background sync after immediate cached UI boot if already cached, else already loaded
      showToast('Synced & ready');
    }
  }

  // Tab Navigation
  document.querySelectorAll('.nav-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.tab;
      document.querySelectorAll('.nav-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      ['daily', 'gym', 'budget', 'charts', 'sync'].forEach((t) => {
        document.getElementById('tab-' + t).classList.toggle('hidden', t !== target);
      });
      if (target === 'charts') renderCharts();
      if (target === 'budget') refreshBudgetUI();
      if (target === 'sync') renderClinicAndLogs();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
  });

  // Daily Date Navigation
  document.getElementById('dailyDate').addEventListener('change', (e) => loadDayIntoForm(e.target.value));
  document.getElementById('btnDayPrev').addEventListener('click', () => {
    const el = document.getElementById('dailyDate');
    el.value = shiftISO(el.value || todayISO(), -1);
    loadDayIntoForm(el.value);
  });
  document.getElementById('btnDayNext').addEventListener('click', () => {
    const el = document.getElementById('dailyDate');
    el.value = shiftISO(el.value || todayISO(), 1);
    loadDayIntoForm(el.value);
  });
  document.getElementById('btnDayToday').addEventListener('click', () => {
    const el = document.getElementById('dailyDate');
    el.value = todayISO();
    loadDayIntoForm(el.value);
  });

  document.getElementById('inEnergy').addEventListener('input', (e) => {
    document.getElementById('lblEnergy').textContent = e.target.value + ' / 10';
  });

  // Quick Water Controls (updates live + debounced GitHub sync so kitchen taps stick!)
  function queueWaterSave() {
    updateLiveDailyIndicators();
    clearTimeout(waterSyncTimer);
    waterSyncTimer = setTimeout(async () => {
      const entry = readDailyFormData();
      const ok = await commitState((st) => {
        st.dailyLogs = (st.dailyLogs || []).filter((l) => l.date !== entry.date);
        st.dailyLogs.push(entry);
      }, `Update hydration ${entry.date} (${entry.waterL}L)`);
      if (ok) {
        refreshTopKPIs();
        showToast(`Water synced: ${entry.waterL.toFixed(2)} L`);
      }
    }, 1000);
  }

  document.querySelectorAll('.water-add').forEach((btn) => {
    btn.addEventListener('click', () => {
      const delta = parseFloat(btn.dataset.delta) || 0;
      const el = document.getElementById('inWaterL');
      const cur = parseFloat(el.value) || 0;
      const next = Math.max(0, Math.round((cur + delta) * 100) / 100);
      el.value = next.toFixed(2);
      queueWaterSave();
    });
  });

  document.getElementById('inWaterL').addEventListener('change', queueWaterSave);

  async function saveDayHandler() {
    clearTimeout(waterSyncTimer);
    const btnTop = document.getElementById('btnSaveDayTop');
    const btnBot = document.getElementById('btnSaveDayBottom');
    const entry = readDailyFormData();
    btnTop.disabled = true;
    btnBot.disabled = true;
    btnBot.textContent = 'Syncing to GitHub...';

    const ok = await commitState((st) => {
      st.dailyLogs = (st.dailyLogs || []).filter((l) => l.date !== entry.date);
      st.dailyLogs.push(entry);
    }, `Log day ${entry.date}`);

    btnTop.disabled = false;
    btnBot.disabled = false;
    btnBot.textContent = 'Save & Sync Day to GitHub';

    refreshTopKPIs();
    renderCharts();
    renderClinicAndLogs();
    if (ok) showToast(`Synced daily check-in for ${entry.date}`);
  }

  document.getElementById('btnSaveDayTop').addEventListener('click', saveDayHandler);
  document.getElementById('btnSaveDayBottom').addEventListener('click', saveDayHandler);

  // Workout Save & Timer
  document.getElementById('woPhase').addEventListener('change', renderWorkoutForm);
  document.getElementById('woDay').addEventListener('change', renderWorkoutForm);
  document.getElementById('chartLiftSelect').addEventListener('change', renderCharts);

  document.getElementById('btnSaveWorkout').addEventListener('click', async () => {
    const btn = document.getElementById('btnSaveWorkout');
    const date = document.getElementById('woDate').value || todayISO();
    const phase = document.getElementById('woPhase').value;
    const day = document.getElementById('woDay').value;
    const tpls = config.workoutTemplates || {};
    const list = day.startsWith('Travel') ? (tpls[day] || []) : ((tpls[phase] && tpls[phase][day]) || []);
    const exercises = list.map((ex, idx) => {
      const sets = [];
      for (let s = 0; s < ex.sets; s++) {
        const wEl = document.querySelector(`.wo-input[data-ex="${idx}"][data-set="${s}"][data-field="w"]`);
        const rEl = document.querySelector(`.wo-input[data-ex="${idx}"][data-set="${s}"][data-field="r"]`);
        const w = parseFloat(wEl && wEl.value) || 0;
        const r = parseInt(rEl && rEl.value, 10) || 0;
        if (w > 0 || r > 0) sets.push({ w, r });
      }
      return { name: ex.name, sets };
    });

    const woEntry = {
      date,
      isBaseline: false,
      phase,
      day,
      time: document.getElementById('woTime').value || '06:30',
      warmup: document.getElementById('woWarmup').checked,
      pelvic: document.getElementById('woPelvic').checked,
      cardioMin: parseInt(document.getElementById('woCardioMin').value, 10) || 0,
      exercises
    };

    btn.disabled = true;
    btn.textContent = 'Syncing...';
    const ok = await commitState((st) => {
      st.workouts = (st.workouts || []).filter((w) => !(w.date === date && w.day === day));
      st.workouts.push(woEntry);
    }, `Log ${day} workout (${date})`);

    btn.disabled = false;
    btn.textContent = 'Save & Sync Workout';
    refreshTopKPIs();
    renderCharts();
    renderClinicAndLogs();
    if (ok) showToast(`Synced ${day} workout for ${date}`);
  });

  function unlockAudio() {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      if (!audioCtx) audioCtx = new Ctx();
      if (audioCtx.state === 'suspended') audioCtx.resume();
    } catch (e) {}
  }

  function beepDone() {
    try { if (navigator.vibrate) navigator.vibrate([200, 100, 200]); } catch (e) {}
    try {
      if (!audioCtx) return;
      if (audioCtx.state === 'suspended') audioCtx.resume();
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = 'sine';
      osc.frequency.value = 880;
      gain.gain.value = 0.08;
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start();
      setTimeout(() => { try { osc.stop(); } catch (e) {} }, 260);
    } catch (e) {}
  }

  function updateTimerDisplay() {
    const m = String(Math.floor(remSec / 60)).padStart(2, '0');
    const s = String(remSec % 60).padStart(2, '0');
    document.getElementById('timerDisplay').textContent = `${m}:${s}`;
  }

  document.querySelectorAll('.timer-btn[data-sec]').forEach((b) => {
    b.addEventListener('click', () => {
      unlockAudio();
      clearInterval(timerId);
      remSec = parseInt(b.dataset.sec, 10);
      updateTimerDisplay();
      timerId = setInterval(() => {
        remSec -= 1;
        if (remSec <= 0) {
          clearInterval(timerId);
          remSec = 0;
          updateTimerDisplay();
          beepDone();
          showToast('Rest complete — start next set!');
        } else {
          updateTimerDisplay();
        }
      }, 1000);
    });
  });

  document.getElementById('timerStop').addEventListener('click', () => {
    clearInterval(timerId);
    remSec = 0;
    updateTimerDisplay();
  });

  // Budget Form Behavior
  document.getElementById('expCategory').addEventListener('change', (e) => {
    const cat = e.target.value;
    const isDine = cat === 'dine_out';
    document.getElementById('dineOutFields').classList.toggle('hidden', !isDine);
    document.getElementById('expGeneralNoteWrap').classList.toggle('hidden', isDine);
    const venEl = document.getElementById('expVendor');
    if (cat === 'amazon_costco') venEl.value = 'Costco';
    else if (cat === 'dine_out') venEl.value = 'Restaurant / Takeout';
    else venEl.value = 'Grocery';
  });

  document.getElementById('budgetMonth').addEventListener('change', refreshBudgetUI);

  document.getElementById('expenseForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('btnAddExpense');
    const cat = document.getElementById('expCategory').value;
    const isDine = cat === 'dine_out';
    const entry = {
      id: 'exp_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
      date: document.getElementById('expDate').value || todayISO(),
      time: document.getElementById('expTime').value || nowHHMM(),
      category: cat,
      vendor: document.getElementById('expVendor').value,
      item: document.getElementById('expItem').value.trim(),
      price: Math.round((parseFloat(document.getElementById('expPrice').value) || 0) * 100) / 100,
      reaction: isDine ? selectedReaction : '',
      feelingNote: isDine ? document.getElementById('expFeelingNote').value.trim() : '',
      note: !isDine ? document.getElementById('expNote').value.trim() : ''
    };

    btn.disabled = true;
    btn.textContent = 'Syncing...';
    const ok = await commitState((st) => {
      st.expenses = st.expenses || [];
      st.expenses.push(entry);
    }, `Log expense $${entry.price.toFixed(2)} (${entry.item})`);

    btn.disabled = false;
    btn.textContent = 'Save & Sync Expense';

    document.getElementById('expItem').value = '';
    document.getElementById('expPrice').value = '';
    document.getElementById('expFeelingNote').value = '';
    document.getElementById('expNote').value = '';
    refreshTopKPIs();
    refreshBudgetUI();
    renderClinicAndLogs();
    if (ok) showToast(`Added $${entry.price.toFixed(2)} expense`);
  });

  // Weekly Summary Copy + Export / Import JSON
  document.getElementById('btnCopySummary').addEventListener('click', () => {
    const recent = [...state.dailyLogs].filter((l) => !l.isBaseline).sort((a, b) => a.date.localeCompare(b.date)).slice(-7);
    const weights = recent.map((d) => d.weight).filter(Boolean);
    const avgW = weights.length ? (weights.reduce((a, b) => a + b, 0) / weights.length).toFixed(2) : 'N/A';
    const waters = recent.map((d) => d.waterL).filter((v) => v != null);
    const avgWater = waters.length ? (waters.reduce((a, b) => a + b, 0) / waters.length).toFixed(2) : 'N/A';
    const sleepOn = recent.filter((d) => d.activities && d.activities.wakeOnTime && d.activities.wakeOnTime.done).length;
    const wkStart = getMondayISO(todayISO());
    const wkEx = state.expenses.filter((e) => e.date >= wkStart);
    const wkSum = wkEx.reduce((a, b) => a + (Number(b.price) || 0), 0);
    const pmName = (config.privateMarkers && config.privateMarkers.pulseLabel) || 'AM';
    const pulseStrong = recent.filter((d) => d.pulse && (d.pulse.status === 'Strong' || d.pulse.status === 'Light')).length;
    const recentWo = [...state.workouts].filter((w) => !w.isBaseline).slice(-5);

    const summary = [
      `Weekly Check-In (${todayISO()})`,
      `• Days Logged: ${recent.length}/7 | Avg Weight: ${avgW} kg | Avg Water: ${avgWater} L`,
      `• Sleep On-Schedule: ${sleepOn}/7 | ${pmName}: ${pulseStrong}/${recent.length}`,
      `• This Week Food Spend: $${wkSum.toFixed(2)}`,
      `• Workouts Logged: ${recentWo.length}`,
      ...recentWo.map((w) => `  - ${w.date} ${w.day}: ${(w.exercises || []).filter((e) => e.sets && e.sets.length).map((e) => `${e.name} (${e.sets[0].w}x${e.sets[0].r})`).slice(0, 3).join(', ')}`)
    ].join('\n');

    const openBox = () => {
      const box = document.getElementById('copyFallbackBox');
      const ta = document.getElementById('copyFallbackText');
      ta.value = summary;
      box.classList.remove('hidden');
      ta.focus();
      ta.select();
      showToast('Tap inside the box above to copy your summary');
    };

    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(summary).then(
        () => showToast('Weekly summary copied!'),
        openBox
      );
    } else {
      openBox();
    }
  });

  document.getElementById('btnCloseCopyBox').addEventListener('click', () => {
    document.getElementById('copyFallbackBox').classList.add('hidden');
  });

  document.getElementById('btnExportJson').addEventListener('click', () => {
    const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `tracker_backup_${todayISO()}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast('Backup JSON downloaded');
  });

  document.getElementById('fileImport').addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        const parsed = normalizeState(JSON.parse(reader.result));
        const ok = await commitState((st) => {
          st.dailyLogs = parsed.dailyLogs;
          st.workouts = parsed.workouts;
          st.expenses = parsed.expenses;
          st.clinic = parsed.clinic;
        }, 'Import JSON backup');
        renderAll();
        if (ok) showToast('Backup imported & synced to private GitHub!');
      } catch (err) {
        showToast('Invalid JSON backup file', true);
      }
    };
    reader.readAsText(file);
  });

  // Boot
  initAuth();
})();

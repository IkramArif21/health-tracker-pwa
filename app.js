(function () {
  'use strict';

  const AUTH_KEY = 'h27_auth_v1';
  const CACHE_CFG_KEY = 'h27_cache_config_v1';
  const CACHE_STATE_KEY = 'h27_cache_state_v1';
  const QUEUE_KEY = 'h27_pending_ops_v1';
  const DRAFT_PREFIX = 'h27_draft_day_';

  let creds = null;
  let config = null;
  let state = { dailyLogs: [], workouts: [], expenses: [], clinic: {} };
  let pendingOps = loadPendingQueue();
  let isFlushing = false;

  let audioCtx = null;
  let timerId = null;
  let remSec = 0;
  let waterSyncTimer = null;
  let selectedReaction = '';
  let toastTimer = null;
  const expandedMeals = new Set();
  const MICRO_KEYS = ['ca', 'fe', 'mg', 'zn', 'k', 'na', 'vitA', 'vitC', 'vitD', 'vitE', 'vitK', 'b12'];
  let activeCustomMeals = {};
  let foodModalMealId = null;
  let foodSearchPool = [];
  let selectedFoodDef = null;

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    });
  }

  /* ---------------- Generic Utilities ---------------- */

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
    const day = d.getDay();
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
    toastTimer = setTimeout(() => { el.className = 'toast hidden'; }, 3400);
  }

  function setSyncStatus(mode, text) {
    const dot = document.getElementById('syncDot');
    const lbl = document.getElementById('syncText');
    dot.className = 'dot' + (mode === 'syncing' ? ' syncing' : (mode === 'err' ? ' err' : ''));
    lbl.textContent = text;
    updateQueueBadge();
  }

  function saveLocalCaches() {
    try {
      if (config) localStorage.setItem(CACHE_CFG_KEY, JSON.stringify(config));
      if (state) localStorage.setItem(CACHE_STATE_KEY, JSON.stringify(state));
    } catch (e) {}
  }

  function loadPendingQueue() {
    try {
      const raw = localStorage.getItem(QUEUE_KEY);
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr : [];
    } catch (e) {
      return [];
    }
  }

  function savePendingQueue() {
    try {
      localStorage.setItem(QUEUE_KEY, JSON.stringify(pendingOps));
    } catch (e) {}
    updateQueueBadge();
  }

  function updateQueueBadge() {
    const btn = document.getElementById('btnQueueSync');
    if (!btn) return;
    if (pendingOps.length > 0) {
      btn.textContent = `Flush Queue (${pendingOps.length})`;
      btn.classList.remove('hidden');
    } else {
      btn.classList.add('hidden');
    }
  }

  function downloadFile(filename, mime, content) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  }

  function csvCell(v) {
    const s = String(v == null ? '' : v);
    if (/[,"\n\r]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
    return s;
  }

  /* ---------------- GitHub REST API + Offline Sync Queue ---------------- */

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
    return { data: JSON.parse(b64ToUtf8(json.content)), sha: json.sha };
  }

  async function ghWriteFile(path, obj, sha, message) {
    const url = `https://api.github.com/repos/${encodeURIComponent(creds.owner)}/${encodeURIComponent(creds.repo)}/contents/${path}`;
    const res = await fetch(url, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${creds.token}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        message: message || `Update ${path}`,
        content: utf8ToB64(JSON.stringify(obj, null, 2)),
        sha: sha || undefined
      })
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

  async function ghWriteBinaryFile(path, base64Content, message) {
    const url = `https://api.github.com/repos/${encodeURIComponent(creds.owner)}/${encodeURIComponent(creds.repo)}/contents/${path}`;
    const res = await fetch(url, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${creds.token}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        message: message || `Upload ${path}`,
        content: base64Content
      })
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

  async function ghDeleteFileIfExists(path, message) {
    const base = `https://api.github.com/repos/${encodeURIComponent(creds.owner)}/${encodeURIComponent(creds.repo)}/contents/${path}`;
    const getRes = await fetch(`${base}?_t=${Date.now()}`, {
      cache: 'no-store',
      headers: {
        Authorization: `Bearer ${creds.token}`,
        Accept: 'application/vnd.github+json'
      }
    });
    if (getRes.status === 404) return true;
    if (!getRes.ok) throw new Error(`GitHub lookup HTTP ${getRes.status}`);
    const meta = await getRes.json();
    const delRes = await fetch(base, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${creds.token}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        message: message || `Remove ${path}`,
        sha: meta.sha
      })
    });
    if (!delRes.ok && delRes.status !== 404) {
      throw new Error(`GitHub DELETE HTTP ${delRes.status}`);
    }
    return true;
  }

  async function ghDownloadRawBlob(path, mimeType) {
    const url = `https://api.github.com/repos/${encodeURIComponent(creds.owner)}/${encodeURIComponent(creds.repo)}/contents/${path}?_t=${Date.now()}`;
    const res = await fetch(url, {
      cache: 'no-store',
      headers: {
        Authorization: `Bearer ${creds.token}`,
        Accept: 'application/vnd.github.raw'
      }
    });
    if (!res.ok) throw new Error(`Download failed (HTTP ${res.status})`);
    const buf = await res.arrayBuffer();
    return new Blob([buf], { type: mimeType || 'application/pdf' });
  }

  function readFileAsBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const res = String(reader.result || '');
        const comma = res.indexOf(',');
        resolve(comma >= 0 ? res.slice(comma + 1) : res);
      };
      reader.onerror = () => reject(new Error('Could not read selected file'));
      reader.readAsDataURL(file);
    });
  }

  function normalizeState(raw) {
    const s = raw && typeof raw === 'object' ? raw : {};
    return {
      dailyLogs: Array.isArray(s.dailyLogs) ? s.dailyLogs : [],
      workouts: Array.isArray(s.workouts) ? s.workouts : [],
      expenses: Array.isArray(s.expenses) ? s.expenses : [],
      clinic: s.clinic && typeof s.clinic === 'object' ? s.clinic : {},
      labReports: Array.isArray(s.labReports) ? s.labReports : []
    };
  }

  function applyOpToState(st, op) {
    if (!op || !op.kind) return;
    if (op.kind === 'upsertDay') {
      const entry = op.payload;
      st.dailyLogs = (st.dailyLogs || []).filter((l) => l.date !== entry.date);
      st.dailyLogs.push(entry);
    } else if (op.kind === 'upsertWorkout') {
      const wo = op.payload;
      st.workouts = (st.workouts || []).filter((w) => !(w.date === wo.date && w.day === wo.day));
      st.workouts.push(wo);
    } else if (op.kind === 'upsertExpense') {
      const ex = op.payload;
      st.expenses = (st.expenses || []).filter((x) => x.id !== ex.id);
      st.expenses.push(ex);
    } else if (op.kind === 'deleteExpense') {
      const id = op.payload;
      st.expenses = (st.expenses || []).filter((x) => x.id !== id);
    } else if (op.kind === 'setClinic') {
      st.clinic = st.clinic || {};
      st.clinic[op.payload.id] = Boolean(op.payload.val);
    } else if (op.kind === 'addLabReport') {
      const r = op.payload;
      st.labReports = (st.labReports || []).filter((x) => x.id !== r.id);
      st.labReports.push(r);
    } else if (op.kind === 'deleteLabReport') {
      const id = op.payload;
      st.labReports = (st.labReports || []).filter((x) => x.id !== id);
    } else if (op.kind === 'importBackup') {
      const p = normalizeState(op.payload);
      st.dailyLogs = p.dailyLogs;
      st.workouts = p.workouts;
      st.expenses = p.expenses;
      st.clinic = p.clinic;
      st.labReports = p.labReports;
    }
  }

  async function flushSyncQueue() {
    if (isFlushing || !creds || !pendingOps.length) return true;
    isFlushing = true;
    setSyncStatus('syncing', `Syncing (${pendingOps.length})...`);
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const opsSnapshot = [...pendingOps];
          const latest = await ghFetchFile('state.json');
          const freshState = normalizeState(latest.data);
          opsSnapshot.forEach((op) => applyOpToState(freshState, op));
          const msg = opsSnapshot.length === 1 ? opsSnapshot[0].msg : `Sync ${opsSnapshot.length} queued updates`;
          await ghWriteFile('state.json', freshState, latest.sha, msg);
          pendingOps = pendingOps.slice(opsSnapshot.length);
          savePendingQueue();
          state = freshState;
          saveLocalCaches();
          setSyncStatus('ok', 'Synced • Private GitHub');
          return true;
        } catch (err) {
          if ((err.status === 409 || err.status === 422) && attempt === 0) continue;
          setSyncStatus('err', `Queued (${pendingOps.length})`);
          return false;
        }
      }
      return false;
    } finally {
      isFlushing = false;
    }
  }

  async function commitConfig(mutatorFn, commitMsg) {
    setSyncStatus('syncing', 'Saving menu...');
    mutatorFn(config);
    saveLocalCaches();
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const latest = await ghFetchFile('config.json');
        const freshCfg = latest.data || {};
        mutatorFn(freshCfg);
        await ghWriteFile('config.json', freshCfg, latest.sha, commitMsg);
        config = freshCfg;
        saveLocalCaches();
        setSyncStatus(pendingOps.length ? 'err' : 'ok', pendingOps.length ? `Queued (${pendingOps.length})` : 'Synced • Private GitHub');
        return true;
      } catch (err) {
        if ((err.status === 409 || err.status === 422) && attempt === 0) continue;
        setSyncStatus('err', 'Menu save error');
        showToast('Could not update Pantry/Config on GitHub: ' + err.message, true);
        return false;
      }
    }
    return false;
  }

  async function queueAndSyncOp(kind, payload, msg) {
    const op = { kind, payload, msg, ts: Date.now() };
    applyOpToState(state, op);
    pendingOps.push(op);
    savePendingQueue();
    saveLocalCaches();
    return flushSyncQueue();
  }

  async function loadAllFromGitHub(isInitial) {
    setSyncStatus('syncing', 'Syncing...');
    try {
      if (pendingOps.length) await flushSyncQueue();
      const [cfgRes, stateRes] = await Promise.all([
        ghFetchFile('config.json'),
        ghFetchFile('state.json')
      ]);
      config = cfgRes.data;
      const remoteState = normalizeState(stateRes.data);
      pendingOps.forEach((op) => applyOpToState(remoteState, op));
      state = remoteState;
      saveLocalCaches();
      setSyncStatus(pendingOps.length ? 'err' : 'ok', pendingOps.length ? `Queued (${pendingOps.length})` : 'Synced • Private GitHub');
      return true;
    } catch (err) {
      if (err.status === 401 || err.status === 403 || err.status === 404) throw err;
      const cachedCfg = localStorage.getItem(CACHE_CFG_KEY);
      const cachedState = localStorage.getItem(CACHE_STATE_KEY);
      if (cachedCfg && cachedState) {
        config = JSON.parse(cachedCfg);
        state = normalizeState(JSON.parse(cachedState));
        setSyncStatus('err', pendingOps.length ? `Offline (${pendingOps.length} queued)` : 'Offline Cache');
        if (!isInitial) showToast('Offline mode: using local cache', true);
        return true;
      }
      throw err;
    }
  }

  window.addEventListener('online', () => {
    if (pendingOps.length && creds) {
      flushSyncQueue().then((ok) => {
        if (ok) {
          renderAll();
          showToast('Connection restored — queued edits synced!');
        }
      });
    }
  });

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
      if (remember) localStorage.setItem(AUTH_KEY, JSON.stringify(creds));
      else localStorage.removeItem(AUTH_KEY);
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
      buildDailyStaticUI();
      renderAll();
      showToast('Synced latest data from private GitHub!');
    } catch (err) {
      showToast('Refresh failed: ' + err.message, true);
    }
  });

  document.getElementById('btnQueueSync').addEventListener('click', async () => {
    const ok = await flushSyncQueue();
    if (ok) {
      renderAll();
      showToast('All queued edits synced to GitHub!');
    } else {
      showToast('Still unable to sync queue — check internet.', true);
    }
  });

  /* ---------------- Graphics: Concentric Rings & Animated Wave Bottle ---------------- */

  function renderConcentricRings(kcalPct, waterPct, habitPct) {
    const specs = [
      { r: 46, pct: kcalPct, color: 'var(--primary)', label: 'Fuel', val: `${Math.round(kcalPct)}%` },
      { r: 34, pct: waterPct, color: 'var(--accent)', label: 'Water', val: `${Math.round(waterPct)}%` },
      { r: 22, pct: habitPct, color: 'var(--amber)', label: 'Habits', val: `${Math.round(habitPct)}%` }
    ];
    let svg = '<svg class="hero-rings-svg" viewBox="0 0 112 112">';
    specs.forEach((s) => {
      const clamped = Math.max(0, Math.min(100, s.pct));
      const c = 2 * Math.PI * s.r;
      const off = c - (clamped / 100) * c;
      svg += `<circle cx="56" cy="56" r="${s.r}" fill="none" stroke="var(--border-subtle)" stroke-width="8" />`;
      svg += `<circle class="ring-arc" cx="56" cy="56" r="${s.r}" fill="none" stroke="${s.color}" stroke-width="8" stroke-linecap="round" ` +
        `stroke-dasharray="${c.toFixed(1)}" stroke-dashoffset="${off.toFixed(1)}" transform="rotate(-90 56 56)" />`;
    });
    svg += '</svg>';
    document.getElementById('heroRings').innerHTML = svg;

    document.getElementById('heroRingLegend').innerHTML = specs.map((s) =>
      `<div class="ring-leg-row"><span class="ring-swatch" style="background:${s.color};"></span>` +
      `<span class="muted" style="min-width:44px;">${s.label}</span><strong class="tabular">${s.val}</strong></div>`
    ).join('');
  }

  function renderWaterBottle(waterL, goalL) {
    const pct = Math.max(0, Math.min(100, (waterL / Math.max(0.5, goalL)) * 100));
    const fillTop = 64 - (pct / 100) * 48; // SVG y inside flask [16..64]
    const waveCol = pct >= 100 ? '#10b981' : 'var(--accent)';
    const waveBack = pct >= 100 ? 'rgba(16,185,129,0.35)' : 'rgba(13,148,136,0.35)';
    const svg =
      `<svg class="water-svg" viewBox="0 0 58 74">` +
        `<defs><clipPath id="bottleClip"><rect x="11" y="16" width="36" height="50" rx="10" /></clipPath></defs>` +
        `<rect x="21" y="6" width="16" height="7" rx="3" fill="var(--border)" />` +
        `<rect x="11" y="16" width="36" height="50" rx="10" fill="var(--card)" stroke="var(--border)" stroke-width="2.2" />` +
        `<g clip-path="url(#bottleClip)">` +
          `<path d="M8 ${fillTop + 2} Q 20 ${fillTop - 3} 30 ${fillTop + 2} T 52 ${fillTop + 2} L 52 70 L 8 70 Z" fill="${waveBack}" />` +
          `<path d="M8 ${fillTop} Q 19 ${fillTop + 4} 29 ${fillTop} T 52 ${fillTop} L 52 70 L 8 70 Z" fill="${waveCol}" />` +
        `</g>` +
        `<text x="29" y="46" text-anchor="middle" font-size="11" font-weight="700" fill="${pct > 52 ? '#ffffff' : 'var(--fg)'}">${Math.round(pct)}%</text>` +
      `</svg>`;
    document.getElementById('waterBottleSvg').innerHTML = svg;
  }

  /* ---------------- Nutrition, Drafts & Insights Math ---------------- */

  function emptyMicros() {
    const out = {};
    MICRO_KEYS.forEach((k) => { out[k] = 0; });
    return out;
  }

  function addMicros(target, src) {
    if (!src) return;
    MICRO_KEYS.forEach((k) => {
      target[k] = (target[k] || 0) + (Number(src[k]) || 0);
    });
  }

  function calcMealMacros(mealDef, mealEntry) {
    const checked = new Set((mealEntry && Array.isArray(mealEntry.items)) ? mealEntry.items : []);
    const customItems = (mealEntry && Array.isArray(mealEntry.customItems)) ? mealEntry.customItems : [];
    let kcal = 0, p = 0, f = 0, c = 0, fib = 0;
    const micros = emptyMicros();

    let hasOilTrigger = true;
    if (Array.isArray(mealDef.oilTriggerIds) && mealDef.oilTriggerIds.length) {
      hasOilTrigger = mealDef.oilTriggerIds.some((id) => checked.has(id));
      if (hasOilTrigger && mealDef.baseOil) {
        kcal += Number(mealDef.baseOil.kcal) || 0;
        f += Number(mealDef.baseOil.f) || 0;
        addMicros(micros, mealDef.baseOil.micros);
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
      addMicros(micros, it.micros);
    });

    customItems.forEach((ci) => {
      kcal += Number(ci.kcal) || 0;
      p += Number(ci.p) || 0;
      f += Number(ci.f) || 0;
      c += Number(ci.c) || 0;
      fib += Number(ci.fib) || 0;
      addMicros(micros, ci.micros);
    });

    MICRO_KEYS.forEach((k) => { micros[k] = Math.max(0, micros[k]); });

    return {
      kcal: Math.max(0, Math.round(kcal)),
      p: Math.max(0, Math.round(p)),
      f: Math.max(0, Math.round(f)),
      c: Math.max(0, Math.round(c)),
      fib: Math.max(0, Math.round(fib)),
      micros,
      checkedCount: checked.size + customItems.length
    };
  }

  function calcAllDayMacros(dayEntry) {
    let kcal = 0, p = 0, f = 0, c = 0, fib = 0;
    const micros = emptyMicros();
    const mealsMap = (dayEntry && dayEntry.meals) ? dayEntry.meals : {};
    (config.meals || []).forEach((m) => {
      const sub = calcMealMacros(m, mealsMap[m.id]);
      kcal += sub.kcal; p += sub.p; f += sub.f; c += sub.c; fib += sub.fib;
      addMicros(micros, sub.micros);
    });
    return { kcal, p, f, c, fib, micros };
  }

  function latestKnownWeight() {
    const weighted = [...state.dailyLogs].filter((l) => l.weight && Number(l.weight) > 0).sort((a, b) => a.date.localeCompare(b.date));
    if (weighted.length) return Number(weighted[weighted.length - 1].weight);
    return (config.targets && config.targets.startWeightKg) || 82;
  }

  function calcDailyEnergy(dayEntry) {
    const w = (dayEntry && dayEntry.weight && Number(dayEntry.weight) > 0) ? Number(dayEntry.weight) : latestKnownWeight();
    const prof = config.profile || { age: 30, heightCm: 175, sex: 'male', deskFactor: 1.22 };
    const bmr = 10 * w + 6.25 * (prof.heightCm || 175) - 5 * (prof.age || 30) + (prof.sex === 'female' ? -161 : 5);
    const deskBase = Math.round(bmr * (prof.deskFactor || 1.22));

    const watchActive = dayEntry && dayEntry.activeKcal ? Number(dayEntry.activeKcal) : 0;
    if (watchActive > 0) {
      const restBase = Math.round(bmr * 1.15);
      return {
        bmr: Math.round(bmr),
        baseBurn: restBase,
        walkBurn: 0,
        gymBurn: 0,
        activeBurn: Math.round(watchActive),
        totalBurn: restBase + Math.round(watchActive),
        sourceLabel: `Rest ${restBase} + Watch ${Math.round(watchActive)}`
      };
    }

    // Walks / Steps
    const acts = (dayEntry && dayEntry.activities) || {};
    let walkCount = 0;
    Object.keys(acts).forEach((k) => {
      if (k.toLowerCase().includes('walk') && acts[k] && acts[k].done) walkCount += 1;
    });
    let walkBurn = walkCount * Math.round(0.68 * w);
    const steps = dayEntry && dayEntry.steps ? Number(dayEntry.steps) : 0;
    if (steps > 3000) {
      const stepBurn = Math.round((steps - 3000) * 0.04 * (w / 80));
      walkBurn = Math.max(walkBurn, stepBurn);
    }

    // Gym lifting + Zone 2 cardio
    let gymBurn = 0;
    const dayWos = (state.workouts || []).filter((wo) => wo.date === (dayEntry && dayEntry.date));
    dayWos.forEach((wo) => {
      if (wo.warmup) gymBurn += 35;
      let setsCount = 0;
      (wo.exercises || []).forEach((ex) => {
        (ex.sets || []).forEach((s) => {
          if (s.done || Number(s.w) > 0 || Number(s.r) > 0) setsCount += 1;
        });
      });
      gymBurn += setsCount * Math.round(0.14 * w);
      gymBurn += (Number(wo.cardioMin) || 0) * Math.round(0.105 * w);
    });

    const activeBurn = walkBurn + gymBurn;
    return {
      bmr: Math.round(bmr),
      baseBurn: deskBase,
      walkBurn,
      gymBurn,
      activeBurn,
      totalBurn: deskBase + activeBurn,
      sourceLabel: `Base ${deskBase} + Walk ${walkBurn} + Gym ${gymBurn}`
    };
  }

  function calcAdaptiveRealBurn() {
    const tr = calcRollingWeightTrend().points;
    if (tr.length < 7) return null;
    const recentPts = tr.slice(-14);
    const startPt = recentPts[0];
    const endPt = recentPts[recentPts.length - 1];
    const days = Math.max(1, (new Date(endPt.date) - new Date(startPt.date)) / 86400000);
    if (days < 6) return null;
    const spanLogs = state.dailyLogs.filter((l) => !l.isBaseline && l.date >= startPt.date && l.date <= endPt.date);
    const intakes = spanLogs.map((l) => calcAllDayMacros(l).kcal).filter((k) => k >= 1000);
    if (intakes.length < 5) return null;
    const avgIntake = intakes.reduce((a, b) => a + b, 0) / intakes.length;
    const deltaKg = endPt.trend - startPt.trend;
    return Math.round(avgIntake - (deltaKg * 7700) / days);
  }

  function calcCoachScorecard() {
    const allSorted = [...state.dailyLogs].sort((a, b) => a.date.localeCompare(b.date));
    const real = allSorted.filter((l) => !l.isBaseline).slice(-7);
    const sample = real.length ? real : allSorted.slice(-7);
    const targets = config.targets || { waterL: 2.8, proteinTarget: 145, kcalTarget: 2800 };

    if (!sample.length) {
      return {
        score: 0, grade: '--', badgeCls: '',
        verdict: 'Log your first day to get automated coaching feedback.',
        great: ['Ready to launch'], improve: ['Log today meals, water, and workout']
      };
    }

    const great = [], improve = [];
    let score = 0;

    // 1. Nutrition & Balance (30 pts)
    const daysWithKcal = sample.map((l) => ({ m: calcAllDayMacros(l), e: calcDailyEnergy(l) })).filter((x) => x.m.kcal > 0);
    if (daysWithKcal.length) {
      const avgIn = daysWithKcal.reduce((a, b) => a + b.m.kcal, 0) / daysWithKcal.length;
      const avgBurn = daysWithKcal.reduce((a, b) => a + b.e.totalBurn, 0) / daysWithKcal.length;
      const avgNet = avgIn - avgBurn;
      const avgP = daysWithKcal.reduce((a, b) => a + b.m.p, 0) / daysWithKcal.length;

      if (avgP >= 125) {
        score += 15;
        great.push(`Protein averaging ${Math.round(avgP)}g/day (strong lean-gain support).`);
      } else {
        score += Math.round((avgP / 125) * 15);
        improve.push(`Protein is ${Math.round(avgP)}g/day — aim for ~135-145g by completing your scheduled protein servings.`);
      }

      if (avgNet >= 100 && avgNet <= 450) {
        score += 15;
        great.push(`Daily energy balance is +${Math.round(avgNet)} kcal/day (ideal steady lean-gain zone).`);
      } else if (avgNet < 100) {
        score += Math.max(4, Math.round(((avgIn / Math.max(1, avgBurn)) * 12)));
        improve.push(`Net balance is ${Math.round(avgNet)} kcal/day (too low to gain weight) — complete pre-gym + bedtime meals.`);
      } else {
        score += 9;
        improve.push(`Net surplus is high (+${Math.round(avgNet)} kcal/day) — trim added cooking fats to keep gains lean.`);
      }
    } else {
      improve.push('Check off your meal items daily so nutrition & surplus can be scored.');
    }

    // 2. Gym Consistency (25 pts)
    const wkStart = getMondayISO(todayISO());
    const wkEnd = shiftISO(wkStart, 6);
    const wkWo = state.workouts.filter((w) => !w.isBaseline && w.date >= wkStart && w.date <= wkEnd).length;
    const gymPts = Math.min(25, Math.round((wkWo / 5) * 25));
    score += gymPts;
    if (wkWo >= 4) great.push(`${wkWo}/5 workouts logged this week — great consistency.`);
    else if (real.length > 0) improve.push(`${wkWo}/5 workouts this week — lock in your 6:30 AM sessions (or use Travel Mode).`);

    // 3. Hydration & Digestion (20 pts)
    const waters = sample.map((l) => l.waterL).filter((v) => v != null);
    const avgW = waters.length ? waters.reduce((a, b) => a + b, 0) / waters.length : 0;
    const goalW = targets.waterL || 2.8;
    score += Math.min(12, Math.round((avgW / goalW) * 12));
    if (avgW >= 2.5) great.push(`Hydration averaging ${avgW.toFixed(2)} L/day.`);
    else improve.push(`Hydration averaging ${avgW.toFixed(2)} L/day — tap +0.5L after waking and before meals toward ${goalW} L.`);

    const refluxes = sample.map((l) => Number(l.reflux) || 0).filter((v) => v > 0);
    const avgRef = refluxes.length ? refluxes.reduce((a, b) => a + b, 0) / refluxes.length : 2;
    if (avgRef <= 2.0) {
      score += 8;
      great.push(`Digestion smooth (avg reflux/bloat ${avgRef.toFixed(1)}/5).`);
    } else {
      score += avgRef <= 3.0 ? 5 : 2;
      improve.push(`Reflux/bloat averaged ${avgRef.toFixed(1)}/5 — keep dinner earlier pre-bed, avoid heavy triggers, and check spice tolerance.`);
    }

    // 4. Sleep & Recovery (15 pts)
    const sleeps = sample.map((l) => Number(l.sleepHrs) || 0).filter((v) => v > 0);
    const avgSlp = sleeps.length ? sleeps.reduce((a, b) => a + b, 0) / sleeps.length : 0;
    const wakeOk = sample.filter((l) => l.activities && l.activities.wakeOnTime && l.activities.wakeOnTime.done).length;
    if (avgSlp >= 7.5 && wakeOk >= Math.ceil(sample.length * 0.7)) {
      score += 15;
      great.push(`Strong sleep routine (${avgSlp.toFixed(1)}h avg, ${wakeOk}/${sample.length} on-schedule mornings).`);
    } else {
      score += Math.min(12, Math.round((avgSlp / 8) * 10 + (wakeOk / Math.max(1, sample.length)) * 5));
      improve.push(`Sleep recovery: ${avgSlp.toFixed(1)}h avg (${wakeOk}/${sample.length} on-schedule) — zero naps + zero screens in bed.`);
    }

    // 5. Budget Discipline (10 pts)
    const wkBrkSpend = state.expenses.filter((e) => e.date >= wkStart && e.date <= wkEnd && e.category === 'breakfast_snack')
      .reduce((a, b) => a + (Number(b.price) || 0), 0);
    const brkBudget = (config.budget && config.budget.weeklyBreakfastTarget) || 20;
    if (wkBrkSpend <= brkBudget) {
      score += 10;
      great.push(`Personal breakfast/snack budget on target ($${wkBrkSpend.toFixed(2)} / $${brkBudget}).`);
    } else {
      score += 4;
      improve.push(`Breakfast/snack spending is $${wkBrkSpend.toFixed(2)} vs $${brkBudget} weekly target.`);
    }

    score = Math.max(0, Math.min(100, score));
    const grade = score >= 90 ? 'A+' : score >= 82 ? 'A' : score >= 74 ? 'B+' : score >= 65 ? 'B' : score >= 55 ? 'C+' : 'C';
    const badgeCls = score >= 78 ? 'good' : (score >= 60 ? '' : 'warn');
    const verdict = !real.length
      ? 'Currently showing Baseline preview — start logging on Jan 4 for live weekly grading!'
      : (score >= 82 ? "You're doing great — stay steady on this trajectory!"
        : score >= 65 ? 'Solid momentum — fix the 1-2 items below to dial in lean mass & recovery.'
          : 'Needs a reset on the highlighted habits below before pushing intensity.');

    if (!great.length) great.push('Tracking started — keep logging daily!');
    if (!improve.length) improve.push('Nothing glaring to fix right now — keep hitting progressive overload!');

    return { score, grade, badgeCls, verdict, great, improve };
  }

  function calcRollingWeightTrend() {
    const weighted = [...state.dailyLogs]
      .filter((l) => l.weight && Number(l.weight) > 0)
      .sort((a, b) => a.date.localeCompare(b.date));
    const trendPts = weighted.map((row, idx) => {
      const start = Math.max(0, idx - 6);
      const slice = weighted.slice(start, idx + 1);
      const avg = slice.reduce((acc, x) => acc + Number(x.weight), 0) / slice.length;
      return { date: row.date, label: row.date.slice(5), raw: Number(row.weight), trend: avg };
    });
    let ratePerWk = null;
    if (trendPts.length >= 2) {
      const first = trendPts[Math.max(0, trendPts.length - 8)];
      const last = trendPts[trendPts.length - 1];
      const days = Math.max(1, (new Date(last.date) - new Date(first.date)) / 86400000);
      ratePerWk = ((last.trend - first.trend) / days) * 7;
    }
    return { points: trendPts, ratePerWk };
  }

  function computeInsights() {
    const realLogs = state.dailyLogs.filter((l) => !l.isBaseline);
    const logs = realLogs.length >= 2 ? realLogs : state.dailyLogs;
    const chips = [];
    const details = [];

    // 1. Meal timing / cutoff vs reflux
    const earlyRef = [], lateRef = [];
    logs.forEach((l) => {
      if (!l.reflux) return;
      const din = l.meals && l.meals.dinner;
      if (!din) return;
      const hasCutoff = Array.isArray(din.items) && din.items.some((id) => id.toLowerCase().includes('cutoff'));
      const isEarlyTime = din.time && din.time <= '19:00';
      if (hasCutoff || isEarlyTime) earlyRef.push(Number(l.reflux));
      else if (din.time) lateRef.push(Number(l.reflux));
    });
    if (earlyRef.length && lateRef.length) {
      const eAvg = (earlyRef.reduce((a, b) => a + b, 0) / earlyRef.length).toFixed(1);
      const lAvg = (lateRef.reduce((a, b) => a + b, 0) / lateRef.length).toFixed(1);
      const msg = `Early dinner reflux avg: ${eAvg}/5 vs later: ${lAvg}/5`;
      chips.push(msg);
      details.push({ title: 'Evening Cutoff vs Reflux', body: `${msg} (${earlyRef.length} early vs ${lateRef.length} later nights).` });
    }

    // 2. Sleep >= 7.5h vs Energy & Signal
    const goodSlp = logs.filter((l) => l.sleepHrs && Number(l.sleepHrs) >= 7.5);
    const shortSlp = logs.filter((l) => l.sleepHrs && Number(l.sleepHrs) < 7.5);
    if (goodSlp.length && shortSlp.length) {
      const gE = (goodSlp.reduce((a, b) => a + (Number(b.energy) || 0), 0) / goodSlp.length).toFixed(1);
      const sE = (shortSlp.reduce((a, b) => a + (Number(b.energy) || 0), 0) / shortSlp.length).toFixed(1);
      const msg = `Sleep >=7.5h energy: ${gE}/10 vs <7.5h: ${sE}/10`;
      chips.push(msg);
      details.push({ title: 'Sleep vs Daytime Energy', body: msg });
    }

    // 3. Weekly Gym & Hydration
    const wkStart = getMondayISO(todayISO());
    const wkEnd = shiftISO(wkStart, 6);
    const wkWo = state.workouts.filter((w) => !w.isBaseline && w.date >= wkStart && w.date <= wkEnd).length;
    const recentWater = logs.slice(-7).map((l) => l.waterL).filter((v) => v != null);
    const avgWater = recentWater.length ? (recentWater.reduce((a, b) => a + b, 0) / recentWater.length).toFixed(2) : null;
    if (avgWater !== null) {
      const goal = (config.targets && config.targets.waterL) || 2.8;
      chips.push(`7d Hydration avg: ${avgWater}/${goal} L • Gym ${wkWo}/5`);
      details.push({ title: 'Weekly Execution', body: `Averaging ${avgWater} L/day water across recent logs and ${wkWo}/5 workouts this week.` });
    }

    // 4. Rolling Weight Rate
    const tr = calcRollingWeightTrend();
    if (tr.ratePerWk !== null) {
      const sign = tr.ratePerWk >= 0 ? '+' : '';
      chips.push(`Weight pace: ${sign}${tr.ratePerWk.toFixed(2)} kg/wk`);
      details.push({ title: 'Clean Gain Pace', body: `7-day rolling weight trend is ${sign}${tr.ratePerWk.toFixed(2)} kg/week (target ~+0.25 kg/week).` });
    }

    // 5. Dine-out reaction summary
    const triggers = state.expenses.filter((ex) => ex.category === 'dine_out' && ex.reaction && ex.reaction !== 'Great' && ex.reaction !== 'Normal');
    if (triggers.length) {
      details.push({
        title: 'Dine-Out Trigger Alerts',
        body: triggers.slice(-4).map((t) => `${t.item} (${t.time || '--'}) -> ${t.reaction}`).join(' • ')
      });
    }

    if (!chips.length) {
      chips.push('Log 2+ days to unlock personalized timing, reflux, sleep & weight pace insights.');
    }
    return { chips, details };
  }

  /* ---------------- Daily Drafts & Form Serialization ---------------- */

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
        items: checked,
        customItems: Array.isArray(activeCustomMeals[m.id]) ? activeCustomMeals[m.id] : []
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
      activities[act.id] = { done: Boolean(cb && cb.checked), time: tm ? tm.value : '' };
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
      steps: parseInt(document.getElementById('inSteps').value, 10) || null,
      activeKcal: parseInt(document.getElementById('inActiveKcal').value, 10) || null,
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

  function saveDraftForDate(entry) {
    try {
      localStorage.setItem(DRAFT_PREFIX + entry.date, JSON.stringify(entry));
      document.getElementById('unsavedBadge').classList.remove('hidden');
    } catch (e) {}
  }

  function clearDraftForDate(dateStr) {
    try {
      localStorage.removeItem(DRAFT_PREFIX + dateStr);
      document.getElementById('unsavedBadge').classList.add('hidden');
    } catch (e) {}
  }

  function loadDraftForDate(dateStr) {
    try {
      const raw = localStorage.getItem(DRAFT_PREFIX + dateStr);
      return raw ? JSON.parse(raw) : null;
    } catch (e) {
      return null;
    }
  }

  /* ---------------- Dynamic UI Builder from Private Config ---------------- */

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
          if (!document.getElementById('inPulseTime').value) document.getElementById('inPulseTime').value = nowHHMM();
        }
        onDailyFieldTouched();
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
        if (opt !== '0' && !document.getElementById('inSoloTime').value) document.getElementById('inSoloTime').value = nowHHMM();
        onDailyFieldTouched();
      });
      soloWrap.appendChild(b);
    });

    // Collapsible Meal Breakdown Cards
    const mealContainer = document.getElementById('mealCardsContainer');
    mealContainer.innerHTML = '';
    (config.meals || []).forEach((m, idx) => {
      if (expandedMeals.size === 0 && idx === 0) expandedMeals.add(m.id);
      const isOpen = expandedMeals.has(m.id);
      const card = document.createElement('div');
      card.className = 'card meal-card' + (isOpen ? '' : ' is-collapsed');
      card.id = 'mealCard_' + m.id;

      let presetsHtml = '';
      if (Array.isArray(m.presets) && m.presets.length) {
        presetsHtml = '<div class="meal-presets">' +
          m.presets.map((pr, pIdx) => `<button type="button" class="chip-btn meal-preset" data-meal="${esc(m.id)}" data-preset="${pIdx}">${esc(pr.label)}</button>`).join('') +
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
        const macroStr = it.kcal !== 0 || it.p !== 0 ? `${it.kcal} kcal • ${it.p}g P` : 'Check';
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
        `<div class="meal-header" data-toggle-meal="${esc(m.id)}">` +
          `<div class="meal-head-left">` +
            `<div class="meal-head-title">` +
              `<strong>${esc(m.title)}</strong>` +
              `<span id="mealCountBadge_${esc(m.id)}" class="tag neutral">0 checked</span>` +
              `<button type="button" class="help-btn meal-help-btn" data-help="meals" aria-label="Meal Info">?</button>` +
            `</div>` +
            `<div id="mealSub_${esc(m.id)}" class="muted tabular">0 kcal &bull; 0g P</div>` +
          `</div>` +
          `<div class="row-wrap" style="flex-shrink:0;">` +
            `<input id="mealTime_${esc(m.id)}" type="time" value="${esc(m.defaultTime || '')}" class="time-mini" />` +
            `<span class="chevron">&#9660;</span>` +
          `</div>` +
        `</div>` +
        `<div class="meal-body">${presetsHtml}${extraSelectHtml}<div class="stack-sm">${itemsHtml}</div>` +
        `<div id="mealCustomList_${esc(m.id)}" class="stack-sm"></div>` +
        `<div><button type="button" class="chip-btn meal-add-food" data-meal="${esc(m.id)}">+ Add Extra Food &amp; Quantity</button></div>` +
        `</div>`;

      const header = card.querySelector('.meal-header');
      const timeInput = card.querySelector(`#mealTime_${m.id}`);
      timeInput.addEventListener('click', (ev) => ev.stopPropagation());
      timeInput.addEventListener('change', onDailyFieldTouched);
      const helpBtn = card.querySelector('.meal-help-btn');
      if (helpBtn) {
        helpBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          openHelpModal('meals');
        });
      }

      header.addEventListener('click', () => {
        if (expandedMeals.has(m.id)) expandedMeals.delete(m.id);
        else expandedMeals.add(m.id);
        card.classList.toggle('is-collapsed', !expandedMeals.has(m.id));
      });

      mealContainer.appendChild(card);
    });

    mealContainer.querySelectorAll('.meal-item-cb, select').forEach((el) => {
      el.addEventListener('change', onDailyFieldTouched);
    });

    mealContainer.querySelectorAll('.meal-preset').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mealId = btn.dataset.meal;
        const pIdx = parseInt(btn.dataset.preset, 10);
        const mealDef = (config.meals || []).find((x) => x.id === mealId);
        if (!mealDef || !mealDef.presets || !mealDef.presets[pIdx]) return;
        const targetIds = new Set(mealDef.presets[pIdx].items || []);
        (mealDef.items || []).forEach((it) => {
          const cb = document.getElementById(`mealItem_${mealId}_${it.id}`);
          if (cb) cb.checked = targetIds.has(it.id);
        });
        const tEl = document.getElementById(`mealTime_${mealId}`);
        if (tEl && !tEl.value && mealDef.defaultTime) tEl.value = mealDef.defaultTime;
        onDailyFieldTouched();
      });
    });

    mealContainer.querySelectorAll('.meal-add-food').forEach((btn) => {
      btn.addEventListener('click', () => openFoodModal(btn.dataset.meal));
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
        onDailyFieldTouched();
      });
    });

    mealContainer.querySelectorAll('.meal-add-food').forEach((btn) => {
      btn.addEventListener('click', () => openFoodModal(btn.dataset.meal));
    });

    // Activities Checklist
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
        if (cb.checked && !tm.value) tm.value = act.defaultTime || nowHHMM();
        onDailyFieldTouched();
      });
      tm.addEventListener('change', onDailyFieldTouched);
      actContainer.appendChild(row);
    });

    // Budget Dropdowns
    const bud = config.budget || {};
    document.getElementById('expCategory').innerHTML = (bud.categories || [])
      .map((c) => `<option value="${esc(c.id)}">${esc(c.label)}</option>`).join('');
    document.getElementById('expVendor').innerHTML = (bud.vendors || ['Costco', 'Amazon', 'Grocery', 'Restaurant / Takeout', 'Other'])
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

    // Lifts Dropdown
    const liftNames = new Set();
    const tpls = config.workoutTemplates || {};
    ['primer', 'expert_acc', 'expert_int'].forEach((ph) => {
      if (!tpls[ph]) return;
      Object.values(tpls[ph]).forEach((arr) => arr.forEach((ex) => liftNames.add(ex.name)));
    });
    document.getElementById('chartLiftSelect').innerHTML = [...liftNames]
      .map((n) => `<option value="${esc(n)}">${esc(n)}</option>`).join('');

    // Pantry badge & key indicator
    const pantry = Array.isArray(config.foodDb) ? config.foodDb : [];
    const pBadge = document.getElementById('pantryCountBadge');
    if (pBadge) pBadge.textContent = `${pantry.length} pantry foods`;
    const keyInp = document.getElementById('inUsdaKey');
    if (keyInp && config.usdaApiKey) keyInp.placeholder = 'USDA key saved (enter new to replace)';
  }

  function onDailyFieldTouched() {
    const draft = readDailyFormData();
    saveDraftForDate(draft);
    updateLiveDailyIndicators();
  }

  /* ---------------- Daily Form Load & Live Rings ---------------- */

  function loadDayIntoForm(dateStr) {
    const draft = loadDraftForDate(dateStr);
    const saved = state.dailyLogs.find((l) => l.date === dateStr);
    const source = draft || saved;
    document.getElementById('unsavedBadge').classList.toggle('hidden', !draft);

    document.getElementById('inWeight').value = source && source.weight ? source.weight : '';
    document.getElementById('inWaist').value = source && source.waist ? source.waist : '';
    document.getElementById('inSleepHrs').value = source && source.sleepHrs ? source.sleepHrs : (source ? '' : '7.5');
    document.getElementById('inRhr').value = source && source.rhr ? source.rhr : '';
    document.getElementById('inSteps').value = source && source.steps ? source.steps : '';
    document.getElementById('inActiveKcal').value = source && source.activeKcal ? source.activeKcal : '';
    document.getElementById('inReflux').value = String((source && source.reflux) || 1);
    const eng = (source && source.energy) || 6;
    document.getElementById('inEnergy').value = String(eng);
    document.getElementById('lblEnergy').textContent = eng + ' / 10';
    document.getElementById('inWaterL').value = source && source.waterL != null ? Number(source.waterL).toFixed(2) : '0.00';
    document.getElementById('inDayNote').value = (source && source.note) || '';

    const pStatus = source && source.pulse ? source.pulse.status : '';
    document.getElementById('inPulseTime').value = (source && source.pulse && source.pulse.time) || '';
    document.querySelectorAll('#pulsePills .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.val === pStatus));

    const sCount = source && source.solo && source.solo.count != null ? String(source.solo.count) : '0';
    document.getElementById('inSoloTime').value = (source && source.solo && source.solo.time) || '';
    document.querySelectorAll('#soloPills .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.val === sCount));

    const mealsData = (source && source.meals) || {};
    activeCustomMeals = {};
    (config.meals || []).forEach((m) => {
      const mData = mealsData[m.id] || {};
      const tEl = document.getElementById('mealTime_' + m.id);
      if (tEl) tEl.value = mData.time || m.defaultTime || '';
      const setItems = new Set(Array.isArray(mData.items) ? mData.items : []);
      (m.items || []).forEach((it) => {
        const cb = document.getElementById(`mealItem_${m.id}_${it.id}`);
        if (cb) cb.checked = setItems.has(it.id);
      });
      activeCustomMeals[m.id] = Array.isArray(mData.customItems) ? JSON.parse(JSON.stringify(mData.customItems)) : [];
      renderMealCustomList(m.id);
      if (m.hasDishSelect) {
        const dEl = document.getElementById('mealDish_' + m.id);
        if (dEl) dEl.value = mData.dish || '';
      }
      if (m.hasFruitSelect) {
        const fEl = document.getElementById('mealFruit_' + m.id);
        if (fEl) fEl.value = mData.fruit || '';
      }
    });

    const actsData = (source && source.activities) || {};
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

    (config.meals || []).forEach((m) => {
      const sub = calcMealMacros(m, draft.meals[m.id]);
      const el = document.getElementById('mealSub_' + m.id);
      if (el) el.textContent = `${sub.kcal} kcal • ${sub.p}g P • ${sub.f}g F • ${sub.c}g C`;
      const badge = document.getElementById('mealCountBadge_' + m.id);
      if (badge) {
        badge.textContent = `${sub.checkedCount} checked`;
        badge.className = 'tag ' + (sub.checkedCount > 0 ? '' : 'neutral');
      }
    });

    const tot = calcAllDayMacros(draft);
    const eng = calcDailyEnergy(draft);
    const net = tot.kcal - eng.totalBurn;
    const netSign = net >= 0 ? '+' : '';
    document.getElementById('kpiKcal').textContent = `${tot.kcal.toLocaleString()} / ${eng.totalBurn.toLocaleString()} kcal`;
    document.getElementById('kpiMacroSub').textContent = `Net ${netSign}${net} • ${tot.p}g P • ${tot.f}g F • ${tot.c}g C`;
    document.getElementById('dailyBurnSummary').innerHTML =
      `Est. Burned: <strong>${eng.totalBurn.toLocaleString()} kcal</strong> (${esc(eng.sourceLabel)}) &bull; ` +
      `Net: <strong class="${net >= 0 ? 'net-pos' : 'net-neg'}">${netSign}${net} kcal</strong>`;
    const kcalPct = (tot.kcal / Math.max(1500, eng.totalBurn + 250)) * 100;

    const wL = draft.waterL || 0;
    const goalL = targets.waterL || 2.8;
    const waterPct = (wL / goalL) * 100;
    renderWaterBottle(wL, goalL);
    document.getElementById('lblWaterBar').textContent = `${wL.toFixed(2)} / ${goalL.toFixed(2)} L`;
    document.getElementById('waterBarFill').style.width = Math.min(100, waterPct).toFixed(0) + '%';

    const actsList = config.activities || [];
    const doneActs = actsList.filter((a) => draft.activities[a.id] && draft.activities[a.id].done).length;
    const habitPct = actsList.length ? (doneActs / actsList.length) * 100 : 0;

    renderConcentricRings(kcalPct, waterPct, habitPct);
    const metCount = renderMicroGrid('dailyMicroGrid', tot.micros);
    const totalRdas = (config.microRdas || []).length || 12;
    const sumTag = document.getElementById('microSummaryTag');
    if (sumTag) {
      sumTag.textContent = `${metCount}/${totalRdas} >=75% RDA`;
      sumTag.className = 'tag ' + (metCount >= 9 ? '' : (metCount >= 5 ? 'warn' : 'neutral'));
    }
    renderMicroBoostHints(tot.micros, tot.kcal);
  }

  function renderMicroBoostHints(micros, totalKcal) {
    const hintEl = document.getElementById('microBoostHint');
    if (!hintEl) return;
    if (totalKcal < 800 || !Array.isArray(config.foodDb) || !config.foodDb.length) {
      hintEl.classList.add('hidden');
      return;
    }
    const rdas = (config.microRdas || []).filter((r) => !r.isCap);
    const lowList = rdas
      .map((r) => ({ r, pct: ((Number(micros[r.id]) || 0) / (r.target || 1)) }))
      .filter((x) => x.pct < 0.65)
      .sort((a, b) => a.pct - b.pct)
      .slice(0, 2);

    if (!lowList.length) {
      hintEl.innerHTML = '<strong>All tracked micronutrients well covered today!</strong>';
      hintEl.classList.remove('hidden');
      return;
    }
    const parts = lowList.map(({ r }) => {
      const bestFoods = [...config.foodDb]
        .filter((f) => f.per100g && Number(f.per100g[r.id]) > 0)
        .sort((a, b) => {
          const av = Number(a.per100g[r.id]) * ((a.servingG || 100) / 100);
          const bv = Number(b.per100g[r.id]) * ((b.servingG || 100) / 100);
          return bv - av;
        })
        .slice(0, 2)
        .map((f) => f.name);
      return `<strong>${esc(r.label)}</strong> low &rarr; add ${bestFoods.map(esc).join(' or ')}`;
    });
    hintEl.innerHTML = `<strong>Smart Food Boosts:</strong> ${parts.join(' &bull; ')}`;
    hintEl.classList.remove('hidden');
  }

  function renderMicroGrid(containerId, micros) {
    const el = document.getElementById(containerId);
    if (!el) return 0;
    const rdas = config.microRdas || [
      { id: 'ca', label: 'Calcium', unit: 'mg', target: 1000, ul: 2500 },
      { id: 'mg', label: 'Magnesium', unit: 'mg', target: 420, ul: null },
      { id: 'zn', label: 'Zinc', unit: 'mg', target: 11, ul: 40 },
      { id: 'fe', label: 'Iron', unit: 'mg', target: 8, ul: 45 },
      { id: 'k', label: 'Potassium', unit: 'mg', target: 3400, ul: null },
      { id: 'na', label: 'Sodium', unit: 'mg', target: 1500, ul: 2300, isCap: true },
      { id: 'vitA', label: 'Vitamin A', unit: 'mcg', target: 900, ul: 3000 },
      { id: 'vitC', label: 'Vitamin C', unit: 'mg', target: 90, ul: 2000 },
      { id: 'vitD', label: 'Vitamin D', unit: 'IU', target: 600, ul: 4000 },
      { id: 'vitE', label: 'Vitamin E', unit: 'mg', target: 15, ul: 1000 },
      { id: 'vitK', label: 'Vitamin K', unit: 'mcg', target: 120, ul: null },
      { id: 'b12', label: 'Vitamin B12', unit: 'mcg', target: 2.4, ul: null }
    ];
    let metCount = 0;
    el.innerHTML = rdas.map((r) => {
      const val = Number((micros && micros[r.id]) || 0);
      const pct = Math.round((val / (r.target || 1)) * 100);
      const dispVal = val >= 10 ? Math.round(val).toLocaleString() : val.toFixed(1);
      let barCls = '';
      if (r.isCap) {
        if (val > (r.ul || 2300)) barCls = 'high';
        else if (val > r.target) barCls = 'low';
        if (val <= (r.ul || 2300) && val >= 500) metCount += 1;
      } else {
        if (r.ul && val > r.ul) barCls = 'high';
        else if (pct < 60) barCls = 'low';
        if (pct >= 75) metCount += 1;
      }
      const capLabel = r.isCap && r.ul ? `${dispVal} / <${r.ul} ${r.unit}` : `${dispVal} / ${r.target} ${r.unit} (${pct}%)`;
      const fillW = Math.min(100, Math.max(2, r.isCap ? (val / (r.ul || 2300)) * 100 : pct));
      return (
        `<div class="micro-item">` +
          `<div class="row-between"><span>${esc(r.label)}</span><span class="muted tabular">${esc(capLabel)}</span></div>` +
          `<div class="micro-bar-track"><div class="micro-bar-fill ${barCls}" style="width:${fillW.toFixed(0)}%"></div></div>` +
        `</div>`
      );
    }).join('');
    return metCount;
  }

  function renderMealCustomList(mealId) {
    const el = document.getElementById('mealCustomList_' + mealId);
    if (!el) return;
    const arr = activeCustomMeals[mealId] || [];
    if (!arr.length) { el.innerHTML = ''; return; }
    el.innerHTML = arr.map((ci, idx) =>
      `<div class="custom-food-pill">` +
        `<div><strong>${esc(ci.qtyLabel)} ${esc(ci.name)}</strong><div class="muted tabular">${ci.kcal} kcal &bull; ${ci.p}g P &bull; ${ci.f}g F &bull; ${ci.c}g C</div></div>` +
        `<button type="button" class="btn-sm btn-danger rm-custom-food" data-meal="${esc(mealId)}" data-idx="${idx}">&times;</button>` +
      `</div>`
    ).join('');
    el.querySelectorAll('.rm-custom-food').forEach((btn) => {
      btn.addEventListener('click', () => {
        const i = parseInt(btn.dataset.idx, 10);
        activeCustomMeals[mealId] = (activeCustomMeals[mealId] || []).filter((_, x) => x !== i);
        renderMealCustomList(mealId);
        onDailyFieldTouched();
      });
    });
  }

  /* ---------------- Auto Food Search, USDA FDC & Quantity Calculator ---------------- */

  function computeFoodPortion(food, qty, unit) {
    const q = Math.max(0.01, Number(qty) || 1);
    let grams = q * 100;
    let label = `${q} ${unit}`;
    if (unit === 'g' || unit === 'ml') {
      grams = q;
      label = `${q}${unit}`;
    } else if (unit === 'oz') {
      grams = q * 28.3495;
      label = `${q} oz`;
    } else if (unit === 'tbsp') {
      grams = q * (food.tbspG || 15);
      label = `${q} tbsp`;
    } else if (unit === 'tsp') {
      grams = q * (food.tspG || 5);
      label = `${q} tsp`;
    } else if (unit === 'cup') {
      grams = q * (food.cupG || 240);
      label = `${q} cup`;
    } else {
      grams = q * (food.servingG || 100);
      label = `${q}x (${food.servingLabel || (food.servingG || 100) + 'g'})`;
    }
    const factor = grams / 100;
    const p100 = food.per100g || {};
    const micros = {};
    MICRO_KEYS.forEach((k) => {
      micros[k] = Math.round(((Number(p100[k]) || 0) * factor) * 10) / 10;
    });
    return {
      name: food.name,
      qty: q,
      unit,
      qtyLabel: label,
      grams: Math.round(grams),
      kcal: Math.round((Number(p100.kcal) || 0) * factor),
      p: Math.round((Number(p100.p) || 0) * factor * 10) / 10,
      f: Math.round((Number(p100.f) || 0) * factor * 10) / 10,
      c: Math.round((Number(p100.c) || 0) * factor * 10) / 10,
      fib: Math.round((Number(p100.fib) || 0) * factor * 10) / 10,
      micros
    };
  }

  function extractUsdaNutrients(foodNutrients) {
    const out = { kcal: 0, p: 0, f: 0, c: 0, fib: 0 };
    MICRO_KEYS.forEach((k) => { out[k] = 0; });
    (foodNutrients || []).forEach((n) => {
      const id = Number(n.nutrientId);
      const num = String(n.nutrientNumber || '');
      const unit = String(n.unitName || '').toUpperCase();
      const val = Number(n.value) || 0;
      if ((id === 1008 || num === '208' || id === 2047 || id === 2048) && unit === 'KCAL') {
        if (!out.kcal || id === 1008 || num === '208') out.kcal = val;
      } else if (id === 1003 || num === '203') out.p = val;
      else if (id === 1004 || num === '204') out.f = val;
      else if (id === 1005 || num === '205') out.c = val;
      else if (id === 1079 || num === '291') out.fib = val;
      else if (id === 1087 || num === '301') out.ca = val;
      else if (id === 1089 || num === '303') out.fe = val;
      else if (id === 1090 || num === '304') out.mg = val;
      else if (id === 1092 || num === '306') out.k = val;
      else if (id === 1093 || num === '307') out.na = val;
      else if (id === 1095 || num === '309') out.zn = val;
      else if (id === 1106 || num === '320') out.vitA = val;
      else if ((id === 1104 || num === '318') && !out.vitA) out.vitA = val * 0.3;
      else if (id === 1162 || num === '401') out.vitC = val;
      else if (id === 1110 || num === '324') out.vitD = unit === 'UG' ? val * 40 : val;
      else if (id === 1114 || num === '328') { if (!out.vitD) out.vitD = val * 40; }
      else if (id === 1109 || num === '323') out.vitE = val;
      else if (id === 1185 || num === '430') out.vitK = val;
      else if (id === 1178 || num === '418') out.b12 = val;
    });
    return out;
  }

  function openFoodModal(mealId) {
    foodModalMealId = mealId;
    const mealDef = (config.meals || []).find((m) => m.id === mealId);
    document.getElementById('foodModalTitle').textContent = `Add Food to ${mealDef ? mealDef.title : mealId}`;
    document.getElementById('inFoodQuery').value = '';
    selectedFoodDef = null;
    document.getElementById('foodSelectedBox').classList.add('hidden');
    document.getElementById('foodModalWrap').classList.remove('hidden');
    filterPantryResults('');
    setTimeout(() => document.getElementById('inFoodQuery').focus(), 40);
  }

  function filterPantryResults(query) {
    const q = query.trim().toLowerCase();
    const pantry = Array.isArray(config.foodDb) ? config.foodDb : [];
    const matches = q
      ? pantry.filter((f) => f.name.toLowerCase().includes(q)).slice(0, 8)
      : pantry.slice(0, 8);
    foodSearchPool = matches.map((f) => ({ ...f, source: 'Pantry' }));
    renderFoodSearchResults(q);
  }

  function renderFoodSearchResults(queryText) {
    const el = document.getElementById('foodSearchResults');
    if (!foodSearchPool.length) {
      el.innerHTML = `<div class="muted" style="padding:8px;">No pantry match for "${esc(queryText)}". Tap <strong>Search USDA</strong> above to look it up automatically!</div>`;
      return;
    }
    el.innerHTML = foodSearchPool.map((f, idx) =>
      `<button type="button" class="search-res-item ${selectedFoodDef && selectedFoodDef.name === f.name && selectedFoodDef.source === f.source ? 'active' : ''}" data-idx="${idx}">` +
        `<div style="min-width:0;flex:1;"><strong style="font-size:12.5px;">${esc(f.name)}</strong><div class="muted">${esc(f.servingLabel || '100g')} &bull; ${esc(f.source)}</div></div>` +
        `<span class="muted tabular">${Math.round((f.per100g && f.per100g.kcal) || 0)} kcal/100g</span>` +
      `</button>`
    ).join('');
    el.querySelectorAll('.search-res-item').forEach((btn) => {
      btn.addEventListener('click', () => {
        selectedFoodDef = foodSearchPool[parseInt(btn.dataset.idx, 10)];
        renderFoodSearchResults(queryText);
        showSelectedFoodConfig();
      });
    });
  }

  function showSelectedFoodConfig() {
    if (!selectedFoodDef) return;
    document.getElementById('foodSelectedBox').classList.remove('hidden');
    document.getElementById('lblSelectedFood').textContent = selectedFoodDef.name;
    document.getElementById('lblSelectedSource').textContent = selectedFoodDef.source || 'Pantry';
    const isUsda = selectedFoodDef.source === 'USDA';
    document.getElementById('saveToPantryWrap').classList.toggle('hidden', !isUsda);

    const unitSel = document.getElementById('inFoodUnit');
    const srvOpt = unitSel.querySelector('option[value="serving"]');
    if (srvOpt) srvOpt.textContent = selectedFoodDef.servingLabel ? `serving (${selectedFoodDef.servingLabel})` : 'serving (100g)';
    updateFoodCalcPreview();
  }

  function updateFoodCalcPreview() {
    if (!selectedFoodDef) return;
    const qty = document.getElementById('inFoodQty').value;
    const unit = document.getElementById('inFoodUnit').value;
    const calc = computeFoodPortion(selectedFoodDef, qty, unit);
    const m = calc.micros;
    const topMicros = [
      m.k ? `K ${Math.round(m.k)}mg` : '',
      m.ca ? `Ca ${Math.round(m.ca)}mg` : '',
      m.mg ? `Mg ${Math.round(m.mg)}mg` : '',
      m.zn ? `Zn ${m.zn}mg` : '',
      m.vitC ? `VitC ${Math.round(m.vitC)}mg` : '',
      m.vitD ? `VitD ${Math.round(m.vitD)}IU` : ''
    ].filter(Boolean).join(' • ');
    document.getElementById('foodCalcPreview').innerHTML =
      `<strong>${calc.grams}g &rarr; ${calc.kcal} kcal</strong> &bull; ${calc.p}g P &bull; ${calc.f}g F &bull; ${calc.c}g C &bull; ${calc.fib}g Fib` +
      (topMicros ? `<div style="margin-top:3px;">Micros: ${esc(topMicros)}</div>` : '');
  }

  function refreshTopHero() {
    const targets = config.targets || { startWeightKg: 82, goalWeightKg: 90, waterL: 2.8 };
    const logs = [...state.dailyLogs].sort((a, b) => a.date.localeCompare(b.date));
    const latest = logs[logs.length - 1] || {};
    const curW = Number(latest.weight) || targets.startWeightKg;
    const curWaist = Number(latest.waist) || 32.0;

    const tr = calcRollingWeightTrend();
    const rateTxt = tr.ratePerWk !== null ? `${tr.ratePerWk >= 0 ? '+' : ''}${tr.ratePerWk.toFixed(2)} kg/wk` : 'Need 2d+';
    document.getElementById('kpiWeightLbl').textContent = `Weight (${targets.startWeightKg}->${targets.goalWeightKg} kg)`;
    document.getElementById('kpiWeight').textContent = curW.toFixed(1) + ' kg';
    document.getElementById('kpiTrendSub').textContent = `Trend ${rateTxt} • ${curWaist.toFixed(1)}"`;

    const now = todayISO();
    const rules = config.phaseRules || [];
    let phaseLabel = config.defaultPhaseLabel || 'Active';
    for (const r of rules) {
      if (now <= r.until) { phaseLabel = r.label; break; }
    }
    document.getElementById('phaseBadge').textContent = phaseLabel;

    const wkStart = getMondayISO(now);
    const wkEnd = shiftISO(wkStart, 6);
    const wkSpend = state.expenses
      .filter((ex) => ex.date >= wkStart && ex.date <= wkEnd)
      .reduce((acc, ex) => acc + (Number(ex.price) || 0), 0);
    const realLogs = logs.filter((l) => !l.isBaseline).slice(-7);
    const sleepDays = realLogs.filter((l) => l.activities && l.activities.wakeOnTime && l.activities.wakeOnTime.done).length;
    const wkWo = state.workouts.filter((w) => !w.isBaseline && w.date >= wkStart && w.date <= wkEnd).length;
    document.getElementById('kpiWeekSpend').textContent = '$' + wkSpend.toFixed(2);
    const coach = calcCoachScorecard();
    document.getElementById('kpiConsistency').textContent = `Coach: ${coach.grade} (${coach.score}/100) • ${wkWo}/5 gym`;

    // Populate Coach Scorecard Card in Charts Tab
    const badgeEl = document.getElementById('coachGradeBadge');
    badgeEl.className = 'grade-badge ' + coach.badgeCls;
    document.getElementById('coachGradeLetter').textContent = coach.grade;
    document.getElementById('coachScoreNum').textContent = `${coach.score}/100`;
    document.getElementById('coachVerdictSub').textContent = coach.verdict;
    document.getElementById('coachGreatList').innerHTML = coach.great.map((x) => `<li>${esc(x)}</li>`).join('');
    document.getElementById('coachImproveList').innerHTML = coach.improve.map((x) => `<li>${esc(x)}</li>`).join('');

    // Smart Insights Strip (Score chip jumps straight to Charts Scorecard)
    const { chips, details } = computeInsights();
    const strip = document.getElementById('smartInsights');
    strip.innerHTML =
      `<button type="button" id="chipCoachJump" class="insight-chip" style="border-color:var(--primary);font-weight:700;">Score ${esc(coach.grade)} (${coach.score}/100) &rarr;</button>` +
      chips.map((c) => `<span class="insight-chip">${esc(c)}</span>`).join('');
    strip.classList.remove('hidden');
    const jumpBtn = document.getElementById('chipCoachJump');
    if (jumpBtn) {
      jumpBtn.addEventListener('click', () => {
        const chBtn = document.querySelector('.nav-btn[data-tab="charts"]');
        if (chBtn) chBtn.click();
      });
    }

    const patEl = document.getElementById('patternCard');
    if (patEl) {
      patEl.innerHTML = details.length
        ? details.map((d) => `<div class="subcard"><strong>${esc(d.title)}</strong><div class="muted" style="margin-top:2px;">${esc(d.body)}</div></div>`).join('')
        : '<div class="muted">Log 2+ days of meals, sleep, and workouts to reveal automatic personal trends.</div>';
    }

    updateLiveDailyIndicators();
  }

  /* ---------------- Hevy-Style Workout Logger (Set Checks + Auto Rest + Live PRs) ---------------- */

  function getHistoricalBest(exName, excludeDate) {
    let bestW = 0;
    let best1RM = 0;
    state.workouts.forEach((w) => {
      if (w.date === excludeDate) return;
      const m = (w.exercises || []).find((e) => e.name === exName);
      if (!m || !Array.isArray(m.sets)) return;
      m.sets.forEach((s) => {
        const wNum = Number(s.w) || 0;
        const rNum = Number(s.r) || 0;
        if (wNum > bestW) bestW = wNum;
        const e1 = wNum * (1 + rNum / 30);
        if (e1 > best1RM) best1RM = e1;
      });
    });
    return { bestW, best1RM };
  }

  function findLastExerciseSets(exName, exactDate, exactDay) {
    const exactWo = state.workouts.find((w) => w.date === exactDate && w.day === exactDay);
    if (exactWo) {
      const m = (exactWo.exercises || []).find((e) => e.name === exName);
      if (m && Array.isArray(m.sets) && m.sets.length) return { sets: m.sets, fromExact: true };
    }
    const sorted = [...state.workouts].sort((a, b) => b.date.localeCompare(a.date));
    for (const w of sorted) {
      const m = (w.exercises || []).find((e) => e.name === exName);
      if (m && Array.isArray(m.sets) && m.sets.length) return { sets: m.sets, fromExact: false };
    }
    return null;
  }

  function updateWorkoutSessionStats() {
    const phase = document.getElementById('woPhase').value;
    const day = document.getElementById('woDay').value;
    const woDate = document.getElementById('woDate').value || todayISO();
    const tpls = config.workoutTemplates || {};
    const list = day.startsWith('Travel') ? (tpls[day] || []) : ((tpls[phase] && tpls[phase][day]) || []);

    let totalSets = 0, doneSets = 0, volume = 0;
    list.forEach((ex, idx) => {
      const hist = getHistoricalBest(ex.name, woDate);
      let isPR = false;
      for (let s = 0; s < ex.sets; s++) {
        totalSets += 1;
        const wEl = document.querySelector(`.wo-input[data-ex="${idx}"][data-set="${s}"][data-field="w"]`);
        const rEl = document.querySelector(`.wo-input[data-ex="${idx}"][data-set="${s}"][data-field="r"]`);
        const row = document.querySelector(`.wo-set-row[data-ex="${idx}"][data-set="${s}"]`);
        const w = parseFloat(wEl && wEl.value) || 0;
        const r = parseInt(rEl && rEl.value, 10) || 0;
        const done = Boolean(row && row.classList.contains('is-done'));
        if (done) {
          doneSets += 1;
          volume += w * r;
          const e1 = w * (1 + r / 30);
          if (hist.bestW > 0 && w > 0 && (w > hist.bestW || e1 > hist.best1RM + 0.5)) {
            isPR = true;
          }
        }
      }
      const prTag = document.getElementById('woPr_' + idx);
      if (prTag) prTag.classList.toggle('hidden', !isPR);
    });

    document.getElementById('woSessionStats').textContent = `${doneSets}/${totalSets} sets • ${Math.round(volume).toLocaleString()} lb vol`;
  }

  function renderWorkoutForm() {
    const tpls = config.workoutTemplates || {};
    const phase = document.getElementById('woPhase').value;
    const day = document.getElementById('woDay').value;
    const woDate = document.getElementById('woDate').value || todayISO();
    const list = day.startsWith('Travel') ? (tpls[day] || []) : ((tpls[phase] && tpls[phase][day]) || []);
    const container = document.getElementById('woExercises');
    container.innerHTML = '';

    const exactWo = state.workouts.find((w) => w.date === woDate && w.day === day);
    if (exactWo) {
      document.getElementById('woTime').value = exactWo.time || '06:30';
      document.getElementById('woWarmup').checked = Boolean(exactWo.warmup);
      document.getElementById('woPelvic').checked = Boolean(exactWo.pelvic);
      document.getElementById('woCardioMin').value = exactWo.cardioMin != null ? exactWo.cardioMin : 10;
    }

    list.forEach((ex, idx) => {
      const found = findLastExerciseSets(ex.name, woDate, day);
      const prev = found ? found.sets : null;
      const prevTxt = prev ? (found.fromExact ? 'Logged today' : 'Last: ' + prev.map((s) => `${s.w}lb×${s.r}`).join(' | ')) : 'First logged session';

      // Double Progression check: if previous session hit upper rep target on all sets, suggest weight bump
      let readyOverload = false;
      if (prev && !found.fromExact && !/cluster|neg|round/i.test(ex.target || '')) {
        const mRange = String(ex.target || '').match(/x\s*\d+\s*[-–]\s*(\d+)|x\s*(\d+)/i);
        const upperRep = mRange ? parseInt(mRange[1] || mRange[2], 10) : 0;
        if (upperRep > 0 && prev.length >= ex.sets && prev.every((s) => Number(s.w) > 0 && Number(s.r) >= upperRep)) {
          readyOverload = true;
        }
      }

      let rowsHtml = '';
      for (let s = 0; s < ex.sets; s++) {
        const defW = prev && prev[s] ? prev[s].w : (prev && prev[0] ? prev[0].w : '');
        const defR = prev && prev[s] ? prev[s].r : '';
        const isDone = Boolean(found && found.fromExact && prev[s] && prev[s].done);
        rowsHtml +=
          `<div class="wo-set-row ${isDone ? 'is-done' : ''}" data-ex="${idx}" data-set="${s}">` +
            `<span class="muted" style="font-weight:700;">S${s + 1}</span>` +
            `<input type="number" step="2.5" inputmode="decimal" data-ex="${idx}" data-set="${s}" data-field="w" value="${esc(defW)}" placeholder="lb" class="wo-input tabular" />` +
            `<span class="muted" style="text-align:center;">&times;</span>` +
            `<input type="number" inputmode="numeric" data-ex="${idx}" data-set="${s}" data-field="r" value="${esc(defR)}" placeholder="reps" class="wo-input tabular" />` +
            `<button type="button" class="set-check-btn" data-ex="${idx}" data-set="${s}" title="Mark set done">${isDone ? '&#10003;' : '&#10003;'}</button>` +
          `</div>`;
      }

      const card = document.createElement('div');
      card.className = 'subcard';
      card.innerHTML =
        `<div class="row-between">` +
          `<div>` +
            `<div class="row-wrap"><strong style="font-size:13px;">${idx + 1}. ${esc(ex.name)}</strong><span id="woPr_${idx}" class="tag pr hidden">PR!</span>${readyOverload ? '<span class="tag">Ready: +2.5-5 lb!</span>' : ''}</div>` +
            `<div class="muted">Target: ${esc(ex.target)} &bull; <strong style="color:var(--accent);">${esc(prevTxt)}</strong></div>` +
          `</div>` +
        `</div>` +
        `<div class="wo-set-list">${rowsHtml}</div>`;
      container.appendChild(card);
    });

    container.querySelectorAll('.wo-input').forEach((inp) => {
      inp.addEventListener('change', updateWorkoutSessionStats);
    });

    container.querySelectorAll('.set-check-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const ex = btn.dataset.ex;
        const s = btn.dataset.set;
        const row = container.querySelector(`.wo-set-row[data-ex="${ex}"][data-set="${s}"]`);
        const nowDone = !row.classList.contains('is-done');
        row.classList.toggle('is-done', nowDone);
        updateWorkoutSessionStats();
        if (nowDone) {
          const autoSec = parseInt(document.getElementById('autoRestSec').value, 10) || 0;
          if (autoSec > 0) startRestTimer(autoSec);
        }
      });
    });

    updateWorkoutSessionStats();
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
          : 'All digested cleanly (Great/Normal)!');
    }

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
        await queueAndSyncOp('deleteExpense', id, `Remove expense ${id}`);
        renderAll();
        showToast('Expense deleted');
      });
    });
  }

  /* ---------------- Charts & 12-Week Consistency Heatmap ---------------- */

  function renderConsistencyHeatmap() {
    const el = document.getElementById('heatmapContainer');
    const today = todayISO();
    const curMon = getMondayISO(today);
    const startMon = shiftISO(curMon, -11 * 7); // 12 weeks ending current week

    const dayMap = {};
    state.dailyLogs.forEach((l) => { dayMap[l.date] = l; });
    const woSet = new Set(state.workouts.filter((w) => !w.isBaseline).map((w) => w.date));

    const cell = 15, gap = 4, padL = 28, padT = 18;
    const W = padL + 12 * (cell + gap) + 8;
    const H = padT + 7 * (cell + gap) + 8;
    const dayLabels = ['M', 'T', 'W', 'T', 'F', 'S', 'S'];
    let svg = '';
    dayLabels.forEach((dl, r) => {
      if (r % 2 === 0) svg += `<text x="6" y="${padT + r * (cell + gap) + 11}" font-size="10" fill="var(--muted)">${dl}</text>`;
    });

    const colors = ['var(--border-subtle)', 'rgba(13,148,136,0.3)', 'rgba(13,148,136,0.65)', 'var(--accent)'];

    for (let c = 0; c < 12; c++) {
      const colDate = shiftISO(startMon, c * 7);
      if (c === 0 || colDate.slice(8) <= '07') {
        svg += `<text x="${padL + c * (cell + gap)}" y="11" font-size="10" fill="var(--muted)">${colDate.slice(5, 7)}/${colDate.slice(8)}</text>`;
      }
      for (let r = 0; r < 7; r++) {
        const dStr = shiftISO(colDate, r);
        if (dStr > today) continue;
        const dLog = dayMap[dStr];
        const hasWo = woSet.has(dStr);
        let score = 0;
        let detail = `${dStr}: No logs yet`;
        if (dLog) {
          const m = calcAllDayMacros(dLog);
          const water = Number(dLog.waterL) || 0;
          score = 1;
          if (m.kcal >= 1800 && water >= 2.0) score = 2;
          if (hasWo || (m.kcal >= 2200 && water >= 2.5)) score = hasWo ? 3 : 2;
          detail = `${dStr} • ${m.kcal} kcal • ${water.toFixed(1)}L${hasWo ? ' • Gym ✓' : ''}`;
        } else if (hasWo) {
          score = 2;
          detail = `${dStr} • Gym ✓`;
        }
        const x = padL + c * (cell + gap);
        const y = padT + r * (cell + gap);
        svg += `<rect class="hm-tile" data-detail="${esc(detail)}" x="${x}" y="${y}" width="${cell}" height="${cell}" rx="3.5" fill="${colors[score]}" style="cursor:pointer;" />`;
      }
    }
    el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" style="width:100%;max-width:480px;height:auto;">${svg}</svg>`;
    el.querySelectorAll('.hm-tile').forEach((tile) => {
      tile.addEventListener('click', () => {
        const det = document.getElementById('heatmapDetail');
        det.textContent = tile.dataset.detail;
        det.className = 'tag';
      });
    });
  }

  function renderWeightTrendChart() {
    const el = document.getElementById('chartWeight');
    const targets = config.targets || { startWeightKg: 82, goalWeightKg: 90 };
    document.getElementById('chartWeightGoal').textContent = `${targets.startWeightKg} -> ${targets.goalWeightKg} kg`;

    const tr = calcRollingWeightTrend().points.slice(-18);
    if (!tr.length) {
      el.innerHTML = '<div class="muted" style="padding:28px 0;text-align:center;">Log weight entries to track your rolling trend.</div>';
      return;
    }

    const allY = tr.flatMap((p) => [p.raw, p.trend]);
    const minY = Math.floor(Math.min(targets.startWeightKg - 2, ...allY) - 1);
    const maxY = Math.ceil(Math.max(targets.goalWeightKg, ...allY) + 1);
    const span = Math.max(1, maxY - minY);
    const W = 500, H = 200, padL = 44, padR = 14, padT = 18, padB = 28;
    const pW = W - padL - padR, pH = H - padT - padB;

    let grid = '';
    for (let i = 0; i <= 4; i++) {
      const yVal = minY + (span * i) / 4;
      const yPx = padT + pH - (pH * i) / 4;
      grid += `<line x1="${padL}" y1="${yPx}" x2="${W - padR}" y2="${yPx}" stroke="var(--border-subtle)" stroke-dasharray="3,3" />`;
      grid += `<text x="${padL - 6}" y="${yPx + 4}" text-anchor="end" fill="var(--muted)" font-size="11">${yVal.toFixed(0)}kg</text>`;
    }

    const rawCoords = tr.map((pt, idx) => ({
      x: tr.length === 1 ? padL + pW / 2 : padL + (pW * idx) / (tr.length - 1),
      yRaw: padT + pH - ((pt.raw - minY) / span) * pH,
      yTr: padT + pH - ((pt.trend - minY) / span) * pH,
      label: pt.label
    }));

    let paths = '';
    if (rawCoords.length > 1) {
      const dRaw = rawCoords.map((c, i) => (i === 0 ? 'M ' : 'L ') + c.x.toFixed(1) + ' ' + c.yRaw.toFixed(1)).join(' ');
      paths += `<path d="${dRaw}" fill="none" stroke="var(--muted)" stroke-opacity="0.4" stroke-width="1.5" stroke-dasharray="3,3" />`;
      const dTr = rawCoords.map((c, i) => (i === 0 ? 'M ' : 'L ') + c.x.toFixed(1) + ' ' + c.yTr.toFixed(1)).join(' ');
      paths += `<path d="${dTr}" fill="none" stroke="var(--indigo)" stroke-width="3" stroke-linecap="round" />`;
    }
    rawCoords.forEach((c, idx) => {
      paths += `<circle cx="${c.x.toFixed(1)}" cy="${c.yRaw.toFixed(1)}" r="3" fill="var(--muted)" fill-opacity="0.65" />`;
      paths += `<circle cx="${c.x.toFixed(1)}" cy="${c.yTr.toFixed(1)}" r="3.8" fill="var(--indigo)" />`;
      if (idx === 0 || idx === rawCoords.length - 1 || rawCoords.length <= 6) {
        paths += `<text x="${c.x.toFixed(1)}" y="${H - 6}" text-anchor="middle" fill="var(--muted)" font-size="11">${esc(c.label)}</text>`;
      }
    });

    const legend =
      '<div style="margin-bottom:4px;font-size:11px;">' +
      '<span style="margin-right:12px;"><span style="display:inline-block;width:9px;height:9px;border-radius:50%;background:var(--indigo);margin-right:4px;"></span>7d Trend</span>' +
      '<span><span style="display:inline-block;width:9px;height:9px;border-radius:50%;background:var(--muted);opacity:0.6;margin-right:4px;"></span>Daily Scale</span>' +
      '</div>';
    el.innerHTML = legend + `<svg viewBox="0 0 ${W} ${H}" style="width:100%;min-width:290px;height:auto;">${grid}${paths}</svg>`;
  }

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

  function renderEnergyChartAndLedger() {
    const logs = [...state.dailyLogs].sort((a, b) => a.date.localeCompare(b.date));
    const recent = logs.slice(-14);
    const inPts = recent.map((l) => ({ label: l.date.slice(5), y: calcAllDayMacros(l).kcal }));
    const burnPts = recent.map((l) => ({ label: l.date.slice(5), y: calcDailyEnergy(l).totalBurn }));
    drawLineSVG('chartCalories', [
      { name: 'Calories In', color: 'var(--accent)', points: inPts },
      { name: 'Calories Burned', color: 'var(--amber)', points: burnPts }
    ], '', 0, null);

    const adaptive = calcAdaptiveRealBurn();
    document.getElementById('adaptiveBurnBadge').textContent = adaptive
      ? `BMR + Walks + Gym + Cardio • Empirical 14d Real Burn from Scale Weight: ~${adaptive.toLocaleString()} kcal/day`
      : 'BMR + Walks + Gym + Cardio (log 7+ weighed days to unlock Empirical Real-World TDEE)';

    const tbody = document.getElementById('energyLedgerBody');
    const newestFirst = [...logs].reverse();
    if (!newestFirst.length) {
      tbody.innerHTML = '<tr><td colspan="7" class="muted" style="text-align:center;padding:16px;">No daily logs yet.</td></tr>';
      return;
    }
    tbody.innerHTML = newestFirst.map((l) => {
      const m = calcAllDayMacros(l);
      const e = calcDailyEnergy(l);
      const net = m.kcal - e.totalBurn;
      const netTxt = `${net >= 0 ? '+' : ''}${net}`;
      return (
        `<tr>` +
          `<td>${esc(l.date)}</td>` +
          `<td>${m.kcal.toLocaleString()}</td>` +
          `<td><strong>${e.totalBurn.toLocaleString()}</strong></td>` +
          `<td class="muted">${esc(e.sourceLabel)}</td>` +
          `<td class="${net >= 0 ? 'net-pos' : 'net-neg'}">${netTxt}</td>` +
          `<td>${m.p}g</td>` +
          `<td>${l.weight ? Number(l.weight).toFixed(1) + ' kg' : '-'}</td>` +
        `</tr>`
      );
    }).join('');
  }

  function renderCharts() {
    renderEnergyChartAndLedger();
    renderConsistencyHeatmap();
    renderWeightTrendChart();

    const logs = [...state.dailyLogs].sort((a, b) => a.date.localeCompare(b.date)).slice(-14);
    renderWaterChart(logs);

    const microSample = logs.filter((l) => !l.isBaseline).slice(-7);
    const avgSample = microSample.length ? microSample : logs.slice(-7);
    const avgMicros = emptyMicros();
    if (avgSample.length) {
      avgSample.forEach((l) => addMicros(avgMicros, calcAllDayMacros(l).micros));
      MICRO_KEYS.forEach((k) => { avgMicros[k] = avgMicros[k] / avgSample.length; });
    }
    renderMicroGrid('weeklyMicroGrid', avgMicros);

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

  /* ---------------- Clinic Checklist & Logs ---------------- */

  function renderLabReports() {
    const listEl = document.getElementById('labReportsList');
    if (!listEl) return;
    const reports = [...(state.labReports || [])].sort((a, b) =>
      String(b.date || '').localeCompare(String(a.date || '')) ||
      String(b.uploadedAt || '').localeCompare(String(a.uploadedAt || ''))
    );
    if (!reports.length) {
      listEl.innerHTML = '<div class="muted" style="padding:8px 0;">No lab reports uploaded yet. Upload a PDF or clear photo above for AI review.</div>';
      return;
    }
    listEl.innerHTML = '';
    reports.forEach((r) => {
      const analyzed = r.status === 'analyzed';
      const card = document.createElement('div');
      card.className = 'subcard lab-item';
      card.innerHTML =
        `<div class="row-between">` +
          `<strong style="font-size:12.5px;word-break:break-word;">${esc(r.filename || r.path)}</strong>` +
          `<span class="tag ${analyzed ? 'lab-status-done' : 'lab-status-pending'}">${analyzed ? 'Analyzed &#10003;' : 'Pending AI Review'}</span>` +
        `</div>` +
        `<div class="muted">${esc(r.date || '')} &bull; ${esc(r.sizeKB || 0)} KB${r.note ? ' &bull; ' + esc(r.note) : ''}</div>` +
        (r.summary ? `<div class="lab-ai-box"><strong>AI Clinical Summary:</strong>\n${esc(r.summary)}</div>` : '') +
        (r.adjustments ? `<div class="lab-ai-box lab-ai-adj"><strong>Strategy Adjustments:</strong>\n${esc(r.adjustments)}</div>` : '') +
        (r.reviewedAt ? `<div class="muted" style="font-size:11px;">Reviewed ${esc(r.reviewedAt)} &bull; Educational guidance only; confirm abnormal results with a clinician.</div>` : '') +
        `<div class="row-wrap" style="justify-content:flex-end;">` +
          `<button type="button" class="btn-sm lab-dl-btn">Download</button>` +
          `<button type="button" class="btn-sm btn-danger lab-del-btn">Delete</button>` +
        `</div>`;

      card.querySelector('.lab-dl-btn').addEventListener('click', async () => {
        try {
          const blob = await ghDownloadRawBlob(r.path, r.mime);
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = r.filename || 'lab_report.pdf';
          a.click();
          setTimeout(() => URL.revokeObjectURL(url), 4000);
        } catch (err) {
          showToast(err.message, true);
        }
      });

      card.querySelector('.lab-del-btn').addEventListener('click', async () => {
        if (!confirm(`Delete ${r.filename || 'this lab report'} from private storage?`)) return;
        try {
          await ghDeleteFileIfExists(r.path, `Delete lab report ${r.filename || r.id}`);
          await queueAndSyncOp('deleteLabReport', r.id, `Remove lab metadata ${r.filename || r.id}`);
          renderLabReports();
          renderClinicAndLogs();
          showToast('Lab report deleted');
        } catch (err) {
          showToast('Delete failed: ' + err.message, true);
        }
      });

      listEl.appendChild(card);
    });
  }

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
        await queueAndSyncOp('setClinic', { id: item.id, val }, `Checklist ${item.id}=${val}`);
        showToast('Checklist synced');
      });
      cEl.appendChild(row);
    });

    renderLabReports();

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
    (state.labReports || []).forEach((r) => {
      items.push({
        kind: 'Lab Report',
        date: r.date || '',
        text: `${r.filename || r.path} • ${r.status === 'analyzed' ? 'Analyzed' : 'Pending AI Review'}`
      });
    });
    items.sort((a, b) => b.date.localeCompare(a.date));
    document.getElementById('recentLogs').innerHTML = items.slice(0, 20).map((it) =>
      `<div class="subcard"><div class="row-between"><strong>${esc(it.kind)}</strong><span class="muted">${esc(it.date)}</span></div>` +
      `<div class="muted" style="margin-top:3px;">${esc(it.text)}</div></div>`
    ).join('');
  }

  /* ---------------- Orchestration & Events ---------------- */

  function renderAll() {
    loadDayIntoForm(document.getElementById('dailyDate').value || todayISO());
    refreshTopHero();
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
    const inLabDateEl = document.getElementById('inLabDate');
    if (inLabDateEl) inLabDateEl.value = today;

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
    if (fromSaved && !pendingOps.length) showToast('Ready & synced');
  }

  // Tabs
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

  // Meal Expand/Collapse All
  document.getElementById('btnExpandMeals').addEventListener('click', () => {
    (config.meals || []).forEach((m) => {
      expandedMeals.add(m.id);
      const card = document.getElementById('mealCard_' + m.id);
      if (card) card.classList.remove('is-collapsed');
    });
  });
  document.getElementById('btnCollapseMeals').addEventListener('click', () => {
    expandedMeals.clear();
    (config.meals || []).forEach((m) => {
      const card = document.getElementById('mealCard_' + m.id);
      if (card) card.classList.add('is-collapsed');
    });
  });

  // Date Nav & Field Touch Auto-Draft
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

  ['inWeight', 'inWaist', 'inSleepHrs', 'inRhr', 'inSteps', 'inActiveKcal', 'inReflux', 'inPulseTime', 'inSoloTime', 'inDayNote'].forEach((id) => {
    document.getElementById(id).addEventListener('change', onDailyFieldTouched);
  });
  document.getElementById('inEnergy').addEventListener('input', (e) => {
    document.getElementById('lblEnergy').textContent = e.target.value + ' / 10';
    onDailyFieldTouched();
  });

  // Water quick taps + debounced sync
  function queueWaterSave() {
    onDailyFieldTouched();
    clearTimeout(waterSyncTimer);
    waterSyncTimer = setTimeout(async () => {
      const entry = readDailyFormData();
      const ok = await queueAndSyncOp('upsertDay', entry, `Update hydration ${entry.date} (${entry.waterL}L)`);
      clearDraftForDate(entry.date);
      refreshTopHero();
      renderCharts();
      showToast(ok ? `Water synced: ${entry.waterL.toFixed(2)} L` : `Water cached offline (${entry.waterL.toFixed(2)} L)`, !ok);
    }, 1000);
  }

  document.querySelectorAll('.water-add').forEach((btn) => {
    btn.addEventListener('click', () => {
      const delta = parseFloat(btn.dataset.delta) || 0;
      const el = document.getElementById('inWaterL');
      const cur = parseFloat(el.value) || 0;
      el.value = Math.max(0, Math.round((cur + delta) * 100) / 100).toFixed(2);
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

    const ok = await queueAndSyncOp('upsertDay', entry, `Log day ${entry.date}`);
    clearDraftForDate(entry.date);

    btnTop.disabled = false;
    btnBot.disabled = false;
    btnBot.textContent = 'Save & Sync Day to GitHub';

    refreshTopHero();
    renderCharts();
    renderClinicAndLogs();
    showToast(ok ? `Synced check-in for ${entry.date}` : `Queued offline for ${entry.date}`, !ok);
  }

  document.getElementById('btnSaveDayTop').addEventListener('click', saveDayHandler);
  document.getElementById('btnSaveDayBottom').addEventListener('click', saveDayHandler);

  // Workout Save + Rest Timer
  document.getElementById('woPhase').addEventListener('change', renderWorkoutForm);
  document.getElementById('woDay').addEventListener('change', renderWorkoutForm);
  document.getElementById('woDate').addEventListener('change', renderWorkoutForm);
  document.getElementById('chartLiftSelect').addEventListener('change', renderCharts);

  async function saveWorkoutHandler() {
    const btn = document.getElementById('btnSaveWorkout');
    const btnTop = document.getElementById('btnSaveWorkoutTop');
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
        const row = document.querySelector(`.wo-set-row[data-ex="${idx}"][data-set="${s}"]`);
        const w = parseFloat(wEl && wEl.value) || 0;
        const r = parseInt(rEl && rEl.value, 10) || 0;
        const done = Boolean(row && row.classList.contains('is-done'));
        if (w > 0 || r > 0 || done) sets.push({ w, r, done });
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
    btnTop.disabled = true;
    btn.textContent = 'Syncing...';
    const ok = await queueAndSyncOp('upsertWorkout', woEntry, `Log ${day} workout (${date})`);
    btn.disabled = false;
    btnTop.disabled = false;
    btn.textContent = 'Save & Sync Workout';

    refreshTopHero();
    renderWorkoutForm();
    renderCharts();
    renderClinicAndLogs();
    showToast(ok ? `Synced ${day} workout for ${date}` : `Queued ${day} workout offline`, !ok);
  }

  document.getElementById('btnSaveWorkout').addEventListener('click', saveWorkoutHandler);
  document.getElementById('btnSaveWorkoutTop').addEventListener('click', saveWorkoutHandler);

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

  function startRestTimer(seconds) {
    unlockAudio();
    clearInterval(timerId);
    remSec = seconds;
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
  }

  document.querySelectorAll('.timer-btn[data-sec]').forEach((b) => {
    b.addEventListener('click', () => startRestTimer(parseInt(b.dataset.sec, 10)));
  });

  document.getElementById('timerStop').addEventListener('click', () => {
    clearInterval(timerId);
    remSec = 0;
    updateTimerDisplay();
  });

  // Budget Form & Exports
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
    const ok = await queueAndSyncOp('upsertExpense', entry, `Expense $${entry.price.toFixed(2)} (${entry.item})`);
    btn.disabled = false;
    btn.textContent = 'Save & Sync Expense';

    document.getElementById('expItem').value = '';
    document.getElementById('expPrice').value = '';
    document.getElementById('expFeelingNote').value = '';
    document.getElementById('expNote').value = '';
    refreshTopHero();
    refreshBudgetUI();
    renderClinicAndLogs();
    showToast(ok ? `Added $${entry.price.toFixed(2)} expense` : `Queued $${entry.price.toFixed(2)} offline`, !ok);
  });

  document.getElementById('btnExportExpensesCsv').addEventListener('click', () => {
    const headers = ['date', 'time', 'category', 'vendor', 'item', 'price_usd', 'reaction', 'notes'];
    const lines = [headers.join(',')];
    [...state.expenses].sort((a, b) => a.date.localeCompare(b.date)).forEach((ex) => {
      lines.push([
        ex.date, ex.time || '', ex.category, ex.vendor || '', ex.item,
        (Number(ex.price) || 0).toFixed(2), ex.reaction || '', ex.feelingNote || ex.note || ''
      ].map(csvCell).join(','));
    });
    downloadFile(`expenses_${todayISO()}.csv`, 'text/csv;charset=utf-8', lines.join('\n'));
    showToast('Expenses CSV exported');
  });

  function exportEnergyCsvFile(prefix) {
    const headers = ['date', 'weight_kg', 'waist_in', 'sleep_hrs', 'rhr_bpm', 'steps', 'water_L', 'kcal_in', 'kcal_burned', 'base_burn', 'walk_burn', 'gym_burn', 'net_kcal', 'protein_g', 'fat_g', 'carbs_g', 'fiber_g', 'energy', 'reflux', 'note'];
    const lines = [headers.join(',')];
    [...state.dailyLogs].sort((a, b) => a.date.localeCompare(b.date)).forEach((l) => {
      const m = calcAllDayMacros(l);
      const e = calcDailyEnergy(l);
      lines.push([
        l.date, l.weight || '', l.waist || '', l.sleepHrs || '', l.rhr || '', l.steps || '',
        l.waterL != null ? l.waterL : '', m.kcal, e.totalBurn, e.baseBurn, e.walkBurn, e.gymBurn,
        m.kcal - e.totalBurn, m.p, m.f, m.c, m.fib, l.energy || '', l.reflux || '', l.note || ''
      ].map(csvCell).join(','));
    });
    downloadFile(`${prefix}_${todayISO()}.csv`, 'text/csv;charset=utf-8', lines.join('\n'));
    showToast('Daily energy & logs CSV exported');
  }

  document.getElementById('btnExportDailyCsv').addEventListener('click', () => exportEnergyCsvFile('daily_logs'));
  document.getElementById('btnExportEnergyCsv').addEventListener('click', () => exportEnergyCsvFile('energy_balance'));

  // Summary Copy & JSON Backup
  document.getElementById('btnCopySummary').addEventListener('click', () => {
    const recent = [...state.dailyLogs].filter((l) => !l.isBaseline).sort((a, b) => a.date.localeCompare(b.date)).slice(-7);
    const weights = recent.map((d) => d.weight).filter(Boolean);
    const avgW = weights.length ? (weights.reduce((a, b) => a + b, 0) / weights.length).toFixed(2) : 'N/A';
    const waters = recent.map((d) => d.waterL).filter((v) => v != null);
    const avgWater = waters.length ? (waters.reduce((a, b) => a + b, 0) / waters.length).toFixed(2) : 'N/A';
    const inArr = recent.map((d) => calcAllDayMacros(d).kcal).filter((k) => k > 0);
    const burnArr = recent.map((d) => calcDailyEnergy(d).totalBurn);
    const avgIn = inArr.length ? Math.round(inArr.reduce((a, b) => a + b, 0) / inArr.length) : 'N/A';
    const avgBurn = burnArr.length ? Math.round(burnArr.reduce((a, b) => a + b, 0) / burnArr.length) : 'N/A';
    const coach = calcCoachScorecard();
    const sleepOn = recent.filter((d) => d.activities && d.activities.wakeOnTime && d.activities.wakeOnTime.done).length;
    const wkStart = getMondayISO(todayISO());
    const wkSum = state.expenses.filter((e) => e.date >= wkStart).reduce((a, b) => a + (Number(b.price) || 0), 0);
    const pmName = (config.privateMarkers && config.privateMarkers.pulseLabel) || 'AM';
    const pulseCount = recent.filter((d) => d.pulse && (d.pulse.status === 'Strong' || d.pulse.status === 'Light')).length;
    const tr = calcRollingWeightTrend();
    const rateTxt = tr.ratePerWk !== null ? ` (${tr.ratePerWk >= 0 ? '+' : ''}${tr.ratePerWk.toFixed(2)} kg/wk)` : '';
    const recentWo = [...state.workouts].filter((w) => !w.isBaseline).slice(-5);
    const pendingLabs = (state.labReports || []).filter((r) => r.status !== 'analyzed');

    const summary = [
      `Weekly Check-In (${todayISO()}) • Coach Score: ${coach.grade} (${coach.score}/100)`,
      `• Days Logged: ${recent.length}/7 | Avg Weight: ${avgW} kg${rateTxt} | Avg Water: ${avgWater} L`,
      `• Avg Energy Balance: ${avgIn} kcal In vs ${avgBurn} kcal Burned`,
      `• Sleep On-Schedule: ${sleepOn}/7 | ${pmName}: ${pulseCount}/${recent.length}`,
      `• This Week Food Spend: $${wkSum.toFixed(2)}`,
      `• Workouts Logged: ${recentWo.length}`,
      ...(pendingLabs.length ? [`• Pending Lab Reports for AI Review: ${pendingLabs.map((r) => `${r.filename} (${r.date})`).join(', ')}`] : []),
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
      navigator.clipboard.writeText(summary).then(() => showToast('Weekly summary copied!'), openBox);
    } else {
      openBox();
    }
  });

  document.getElementById('btnCloseCopyBox').addEventListener('click', () => {
    document.getElementById('copyFallbackBox').classList.add('hidden');
  });

  document.getElementById('btnExportJson').addEventListener('click', () => {
    downloadFile(`tracker_backup_${todayISO()}.json`, 'application/json', JSON.stringify(state, null, 2));
    showToast('Backup JSON downloaded');
  });

  // Food Modal Listeners & USDA Search
  document.getElementById('btnCloseFoodModal').addEventListener('click', () => {
    document.getElementById('foodModalWrap').classList.add('hidden');
  });

  document.getElementById('inFoodQuery').addEventListener('input', (e) => {
    filterPantryResults(e.target.value);
  });

  document.getElementById('inFoodQty').addEventListener('input', updateFoodCalcPreview);
  document.getElementById('inFoodUnit').addEventListener('change', updateFoodCalcPreview);

  document.getElementById('btnUsdaSearch').addEventListener('click', async () => {
    const q = document.getElementById('inFoodQuery').value.trim();
    if (!q) return showToast('Type a food name first', true);
    const btn = document.getElementById('btnUsdaSearch');
    btn.disabled = true;
    btn.textContent = 'Searching...';
    const key = (config && config.usdaApiKey) ? config.usdaApiKey : 'DEMO_KEY';
    const url = `https://api.nal.usda.gov/fdc/v1/foods/search?api_key=${encodeURIComponent(key)}&dataType=Foundation,SR%20Legacy,Survey%20(FNDDS)&pageSize=7&query=${encodeURIComponent(q)}`;
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`USDA HTTP ${res.status}`);
      const data = await res.json();
      let foods = Array.isArray(data.foods) ? data.foods : [];
      if (!foods.length) {
        const r2 = await fetch(`https://api.nal.usda.gov/fdc/v1/foods/search?api_key=${encodeURIComponent(key)}&pageSize=6&query=${encodeURIComponent(q)}`);
        const d2 = await r2.json();
        foods = Array.isArray(d2.foods) ? d2.foods : [];
      }
      if (!foods.length) {
        showToast('No USDA results found — try simpler words like "mango" or "rice"', true);
      } else {
        foodSearchPool = foods.map((f) => {
          const per100g = extractUsdaNutrients(f.foodNutrients);
          let srvG = f.servingSize && f.servingSizeUnit && String(f.servingSizeUnit).toLowerCase() === 'g' ? Number(f.servingSize) : 100;
          let srvLbl = srvG !== 100 ? `${srvG}g serving` : '100g';
          let cupG = 240;
          if (Array.isArray(f.foodMeasures) && f.foodMeasures.length) {
            const firstM = f.foodMeasures.find((m) => m.gramWeight > 0);
            if (firstM) {
              srvG = Number(firstM.gramWeight);
              srvLbl = `${firstM.disseminationText || '1 serving'} (${Math.round(srvG)}g)`;
            }
            const cupM = f.foodMeasures.find((m) => String(m.disseminationText || '').toLowerCase().includes('cup') && m.gramWeight > 0);
            if (cupM) cupG = Number(cupM.gramWeight);
          }
          return {
            id: 'usda_' + f.fdcId,
            name: f.description,
            servingG: srvG,
            servingLabel: srvLbl,
            cupG,
            per100g,
            source: 'USDA'
          };
        });
        selectedFoodDef = foodSearchPool[0];
        renderFoodSearchResults(q);
        showSelectedFoodConfig();
      }
    } catch (err) {
      showToast('USDA lookup error: ' + err.message, true);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Search USDA';
    }
  });

  document.getElementById('btnConfirmAddFood').addEventListener('click', async () => {
    if (!selectedFoodDef || !foodModalMealId) return;
    const qty = document.getElementById('inFoodQty').value;
    const unit = document.getElementById('inFoodUnit').value;
    const computed = computeFoodPortion(selectedFoodDef, qty, unit);
    computed.id = 'cf_' + Date.now() + '_' + Math.random().toString(36).slice(2, 5);

    activeCustomMeals[foodModalMealId] = activeCustomMeals[foodModalMealId] || [];
    activeCustomMeals[foodModalMealId].push(computed);
    renderMealCustomList(foodModalMealId);
    onDailyFieldTouched();

    const shouldSavePantry = selectedFoodDef.source === 'USDA' && document.getElementById('cbSaveFoodToPantry').checked;
    document.getElementById('foodModalWrap').classList.add('hidden');
    showToast(`Added ${computed.qtyLabel} ${computed.name} (+${computed.kcal} kcal)`);

    if (shouldSavePantry) {
      const toSave = {
        id: selectedFoodDef.id || ('custom_' + Date.now()),
        name: selectedFoodDef.name,
        servingG: selectedFoodDef.servingG || 100,
        servingLabel: selectedFoodDef.servingLabel || '100g',
        cupG: selectedFoodDef.cupG || 240,
        per100g: selectedFoodDef.per100g
      };
      const ok = await commitConfig((cfg) => {
        cfg.foodDb = cfg.foodDb || [];
        if (!cfg.foodDb.some((x) => x.name.toLowerCase() === toSave.name.toLowerCase())) {
          cfg.foodDb.push(toSave);
        }
      }, `Add ${toSave.name} to Pantry`);
      if (ok) {
        const badge = document.getElementById('pantryCountBadge');
        if (badge) badge.textContent = `${(config.foodDb || []).length} pantry foods`;
      }
    }
  });

  // Pantry & Dish Manager Forms
  document.getElementById('addDishForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const inp = document.getElementById('inNewDish');
    const dish = inp.value.trim();
    if (!dish) return;
    const ok = await commitConfig((cfg) => {
      cfg.dishes = cfg.dishes || [];
      if (!cfg.dishes.includes(dish)) cfg.dishes.unshift(dish);
    }, `Add custom dish: ${dish}`);
    if (ok) {
      inp.value = '';
      buildDailyStaticUI();
      loadDayIntoForm(document.getElementById('dailyDate').value || todayISO());
      showToast(`Added "${dish}" to Lunch & Dinner options!`);
    }
  });

  document.getElementById('usdaKeyForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const inp = document.getElementById('inUsdaKey');
    const val = inp.value.trim();
    const ok = await commitConfig((cfg) => { cfg.usdaApiKey = val; }, 'Update USDA FDC API key setting');
    if (ok) {
      inp.value = '';
      showToast(val ? 'Personal USDA key saved!' : 'Reverted to built-in demo key');
    }
  });

  document.getElementById('labUploadForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fileInput = document.getElementById('inLabFile');
    const file = fileInput.files && fileInput.files[0];
    if (!file) return showToast('Select a lab PDF or image first', true);

    const ext = (file.name.split('.').pop() || '').toLowerCase();
    const allowedExt = ['pdf', 'png', 'jpg', 'jpeg', 'webp', 'heic'];
    if (!file.type.startsWith('image/') && file.type !== 'application/pdf' && !allowedExt.includes(ext)) {
      return showToast('Please select a PDF or image file', true);
    }

    const labCfg = (config && config.labConfig) || {};
    const maxMb = Number(labCfg.maxFileSizeMb) || 8;
    const folder = String(labCfg.folder || 'labs').replace(/^\/+|\/+$/g, '');
    if (file.size > maxMb * 1024 * 1024) {
      return showToast(`File exceeds ${maxMb} MB limit — compress or split the PDF`, true);
    }
    if (!navigator.onLine) {
      return showToast('Connect to the internet to upload lab PDFs', true);
    }

    const date = document.getElementById('inLabDate').value || todayISO();
    const note = document.getElementById('inLabNote').value.trim();
    const btn = document.getElementById('btnUploadLab');
    const statusEl = document.getElementById('labUploadStatus');
    btn.disabled = true;
    btn.textContent = 'Uploading...';
    statusEl.textContent = 'Uploading binary to private repository...';

    try {
      const b64 = await readFileAsBase64(file);
      const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(8, 14);
      const safeName = file.name.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '') || 'lab_report.pdf';
      const path = `${folder}/${date}_${stamp}_${safeName}`;

      await ghWriteBinaryFile(path, b64, `Upload lab report ${safeName} (${date})`);

      const reportMeta = {
        id: 'lab_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
        date,
        filename: file.name,
        path,
        mime: file.type || (ext === 'pdf' ? 'application/pdf' : 'image/png'),
        sizeKB: Math.max(1, Math.round(file.size / 1024)),
        note,
        status: 'pending_analysis',
        summary: '',
        adjustments: '',
        reviewedAt: '',
        uploadedAt: new Date().toISOString()
      };

      const ok = await queueAndSyncOp('addLabReport', reportMeta, `Add lab report ${file.name}`);
      fileInput.value = '';
      document.getElementById('inLabNote').value = '';
      renderLabReports();
      renderClinicAndLogs();
      statusEl.textContent = ok ? 'Uploaded! Ready for AI review.' : 'Binary uploaded; metadata queued.';
      showToast(ok ? 'Lab report uploaded for AI analysis!' : 'PDF stored; metadata sync queued', !ok);
    } catch (err) {
      statusEl.textContent = 'Upload failed.';
      showToast('Lab upload error: ' + err.message, true);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Upload Lab Report';
    }
  });

  document.getElementById('fileImport').addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        const parsed = normalizeState(JSON.parse(reader.result));
        const ok = await queueAndSyncOp('importBackup', parsed, 'Import JSON backup');
        renderAll();
        showToast(ok ? 'Backup imported & synced!' : 'Backup queued locally', !ok);
      } catch (err) {
        showToast('Invalid JSON backup file', true);
      }
    };
    reader.readAsText(file);
  });

  const HELP_TOPICS = {
    hero: {
      title: 'Today At A Glance',
      bullets: [
        '<strong>Outer Fuel Ring:</strong> Compares calories eaten today against your estimated daily calorie burn + lean-gain target.',
        '<strong>Middle Water Ring:</strong> Tracks logged Liters of water toward your daily hydration target.',
        '<strong>Inner Habits Ring:</strong> Percentage of daily non-negotiable activities checked off today.',
        '<strong>Metrics & Chips:</strong> Shows live scale weight + 7-day rolling weekly pace, Intake vs Burned (Net balance), weekly spending, your Coach grade, and live personal insights.'
      ]
    },
    water: {
      title: 'Hydration (Liters)',
      bullets: [
        'Tap <strong>-0.25L, +0.25L, +0.50L, or +1.0L</strong> anytime—your change saves and syncs to your private GitHub file automatically after ~1 second.',
        'The wave bottle turns bright green once you hit <strong>100%</strong> of your daily target.'
      ]
    },
    meals: {
      title: 'Meals, Portions & Auto Food Lookup',
      bullets: [
        '<strong>1-Tap Presets:</strong> Click a preset pill to quickly fill common meal items, or expand the card (tap its header) to check/uncheck individual items.',
        '<strong>Shared Meals:</strong> Choosing a dish name logs what you ate for trigger analysis, while <strong>checking the portion boxes</strong> (or tapping the preset) adds the calories and nutrients. Checking <strong>Skipped pooled pot oil</strong> subtracts extra cooking fat.',
        '<strong>+ Add Extra Food & Quantity:</strong> Search your built-in Pantry or click <strong>Search USDA</strong> for any food, pick quantity/unit, and calories + macros + 12 micronutrients calculate automatically.'
      ]
    },
    biometrics: {
      title: 'Biometrics & Calorie Burn Calculation',
      bullets: [
        '<strong>Automatic Daily Burn:</strong> Computes resting metabolism (BMR from height, age & live weight) &times; desk factor + checked Walk habits + sets &amp; cardio from your saved <strong>Gym</strong> workout.',
        '<strong>Steps (Optional):</strong> If you enter >3,000 steps, it overrides default walk calories without double-counting.',
        '<strong>Watch Active kcal (Optional):</strong> If entered from a wearable, calculates Resting BMR &times; 1.15 + Watch Active calories directly.',
        '<strong>Reflux (1-5) & Energy (1-10):</strong> Feeds charts and automated correlation insights.'
      ]
    },
    markers: {
      title: 'Private Recovery Markers',
      bullets: [
        'Code-worded fields loaded solely from your private config file (never exposed in public code).',
        'Tap a status option and optional time to correlate morning/recovery patterns alongside sleep duration and workout load.'
      ]
    },
    activities: {
      title: 'Activities & Timings',
      bullets: [
        'Check any habit when completed; its time auto-fills with your default target time (tap the clock to adjust exact <strong>HH:MM</strong>).',
        'Checked <strong>Walk</strong> items automatically add walking burn calories unless overridden by Steps or Watch Active kcal.'
      ]
    },
    micros: {
      title: 'Vitamins & Minerals Today',
      bullets: [
        'Automatically sums <strong>12 core vitamins &amp; minerals</strong> across checked meal items, added custom foods, and checked supplements.',
        'Normal nutrients target <strong>&ge;75-100% RDA</strong> (green at high coverage, amber below 60%).',
        '<strong>Sodium</strong> acts as a ceiling guardrail: green &le;1,500 mg, amber safe zone up to 2,300 mg, red above 2,300 mg.'
      ]
    },
    gym: {
      title: 'Gym Logger, PRs & Auto Rest Timer',
      bullets: [
        '<strong>Tap &#10003; on any Set:</strong> Marks it done, adds its volume to today\'s total, and <strong>auto-starts your 60s/90s/2m rest countdown</strong> (with chime + vibration).',
        '<strong>PR! Badge:</strong> Appears automatically whenever your weight or estimated 1RM beats your best previous session for that lift.',
        '<strong>Save &amp; Sync Workout:</strong> Stores sets for Double Progression pre-fill next time AND adds your lifting + Zone 2 cardio calories to Daily Energy Burned.'
      ]
    },
    budget: {
      title: 'Grocery, Bulk Order & Dine-Out Tracker',
      bullets: [
        'Enter <strong>your personal share only</strong> across Weekly Breakfast+Snack, Weekly Lunch+Dinner, Monthly Amazon/Costco, and Dine-Out.',
        '<strong>Weekly cards</strong> cover Mon-Sun of the current week; <strong>Monthly totals &amp; bar chart</strong> reflect the Month selector.',
        '<strong>Dine-Out Reactions:</strong> Logging meal time and post-meal feeling (Great / Mild Bloat / Reflux / Crash) surfaces food triggers automatically.'
      ]
    },
    coach: {
      title: 'Weekly Coach Scorecard',
      bullets: [
        'Grades your rolling 7-day compliance <strong>0-100 (A+ to C)</strong> across Nutrition/Surplus (30), Gym Workouts (25), Hydration &amp; Digestion (20), Sleep (15), and Breakfast Budget (10).',
        'Use <strong>What To Improve Next</strong> for quick weekly course-correction, or copy your Weekly Summary in <strong>Health &amp; Sync</strong> for deeper coaching.'
      ]
    },
    energy: {
      title: 'Daily Calories In vs. Burned & Real Burn',
      bullets: [
        'Compares daily food <strong>Intake</strong> against calculated <strong>Burned</strong> (BMR base + Walks + Gym, or Watch override) to show Net surplus/deficit.',
        '<strong>Empirical 14d Real Burn:</strong> Appears once you have 7+ weighed days, solving your real metabolism from actual intake vs rolling weight change.'
      ]
    },
    heatmap: {
      title: '12-Week Consistency Heatmap',
      bullets: [
        'Columns run week-by-week (Mon top &rarr; Sun bottom) across the last 12 weeks.',
        'Brightest teal = workout + solid meals/hydration; medium = strong nutrition/hydration; light = partial log. Tap any tile to inspect that day.'
      ]
    },
    weightChart: {
      title: 'Weight & 7-Day Rolling Trend',
      bullets: [
        'Dotted line/dots show daily scale readings (which bounce naturally from water, carbs, and sodium).',
        'Thick line shows your <strong>7-day rolling trend</strong> so you can track clean mass progress accurately without overreacting to single weigh-ins.'
      ]
    },
    clinic: {
      title: 'Preventive Health Checklist',
      bullets: [
        'General adult preventive screening milestones loaded from your private configuration.',
        'Checking an item saves completion status directly to your private GitHub repository.'
      ]
    },
    labs: {
      title: 'Lab Reports (PDF / Image) & AI Review',
      bullets: [
        '<strong>Private Upload:</strong> Lab PDFs and photos are stored securely in your private GitHub repository (<code>labs/</code>), never on any public site.',
        '<strong>AI Strategy Adjustment:</strong> Uploaded reports marked <em>Pending AI Review</em> are read by your Sunday AI Coach (or by telling your Antigravity assistant anytime), which summarizes markers and updates nutrition/supplement/training targets.',
        '<strong>Safety Reminder:</strong> AI feedback is educational only; always review abnormal results or new symptoms with a licensed physician.'
      ]
    },
    pantry: {
      title: 'Pantry & Menu Settings',
      bullets: [
        '<strong>Add Dish:</strong> Permanently adds a new dish option to both Lunch and Dinner dropdowns inside your private config repo.',
        '<strong>Optional USDA Key:</strong> Built-in demo key handles ~30 online food lookups/hr for free; optionally save your own free USDA FDC key for 1,000/hr.'
      ]
    }
  };

  function openHelpModal(topicKey) {
    const t = HELP_TOPICS[topicKey] || { title: 'App Guide', bullets: ['Log meals, hydration, workouts, and expenses daily to sync with your private repository.'] };
    document.getElementById('helpModalTitle').textContent = t.title;
    document.getElementById('helpModalBody').innerHTML = t.bullets.map((b) => `<li>${b}</li>`).join('');
    document.getElementById('helpModalWrap').classList.remove('hidden');
  }

  document.querySelectorAll('.help-btn[data-help]').forEach((btn) => {
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      openHelpModal(btn.dataset.help);
    });
  });

  ['btnCloseHelpModal', 'btnOkHelpModal'].forEach((id) => {
    document.getElementById(id).addEventListener('click', () => {
      document.getElementById('helpModalWrap').classList.add('hidden');
    });
  });

  ['helpModalWrap', 'foodModalWrap'].forEach((wrapId) => {
    const wrap = document.getElementById(wrapId);
    wrap.addEventListener('click', (ev) => {
      if (ev.target === wrap) wrap.classList.add('hidden');
    });
  });

  window.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      document.getElementById('helpModalWrap').classList.add('hidden');
      document.getElementById('foodModalWrap').classList.add('hidden');
    }
  });

  initAuth();
})();

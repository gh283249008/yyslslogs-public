const $ = id => document.getElementById(id);
let busy = false, loggedIn = false, uploading = false;

// Per-session fight selection: Map<sessionId, { total: number, selected: Set<string>, battles: Array }>
const sessionFights = new Map();
// Per-package fight selection: Map<filePath, { mode: string, total: number, selected: Set<string>, battles: Array }>
const packageFights = new Map();

function fmtBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n >= 1024 ** 3) return (n / 1024 ** 3).toFixed(2) + ' GiB';
  if (n >= 1024 ** 2) return (n / 1024 ** 2).toFixed(1) + ' MiB';
  return Math.max(1, Math.round(n / 1024)) + ' KiB';
}

function fmtDur(sec) {
  const s = Math.max(0, Math.round(sec || 0));
  const m = Math.floor(s / 60), r = s % 60;
  return `${m}:${String(r).padStart(2, '0')}`;
}

function updateSelection() {
  const checked = [...document.querySelectorAll('[data-id]:checked')];
  if (!checked.length) {
    $('selection-count').textContent = '未选择';
    return;
  }
  let partialCount = 0;
  for (const box of checked) {
    const sf = sessionFights.get(box.dataset.id);
    if (sf && sf.selected.size > 0 && sf.selected.size < sf.total) partialCount++;
  }
  $('selection-count').textContent = `已选 ${checked.length} 个会话` + (partialCount ? `（${partialCount} 个已指定场次）` : '');
}

function applySettingsToUi(s) {
  if (!s) return;
  $('local-preparse').checked = !!s.localPreparse;
  $('upload-preparse').checked = !!s.uploadPreparse;
  $('auto-clean-packages').checked = !!s.autoCleanPackages;
  $('auto-clean-sessions').checked = !!s.autoCleanPackages && !!s.autoCleanSessions;
  $('auto-clean-sessions').disabled = busy || uploading || !$('auto-clean-packages').checked;
  $('auto-clean-sessions-row').classList.toggle('muted-sub', !$('auto-clean-packages').checked);
  const codeEl = document.createElement('code');
  if ($('local-preparse').checked) {
    codeEl.textContent = '.parsed.yylogs';
    $('export-hint').replaceChildren('将生成轻量预解析包 ', codeEl);
  } else {
    codeEl.textContent = '.yylogs';
    $('export-hint').replaceChildren('每个所选会话生成一个 ', codeEl, ' 文件');
  }
}

async function saveSettingsPatch(patch) {
  try {
    const next = await generator.settings(patch);
    applySettingsToUi(next);
  } catch (e) {
    $('upload-status').textContent = friendlyError(e);
  }
}

$('local-preparse').onchange = () => saveSettingsPatch({ localPreparse: $('local-preparse').checked });
$('upload-preparse').onchange = () => saveSettingsPatch({ uploadPreparse: $('upload-preparse').checked });
$('auto-clean-packages').onchange = () => saveSettingsPatch({
  autoCleanPackages: $('auto-clean-packages').checked,
  autoCleanSessions: $('auto-clean-packages').checked ? $('auto-clean-sessions').checked : false,
});
$('auto-clean-sessions').onchange = () => saveSettingsPatch({ autoCleanSessions: $('auto-clean-sessions').checked });

function renderFightListDrawer(drawer, state, onChange) {
  drawer.replaceChildren();
  if (!state.battles.length) {
    const empty = document.createElement('div');
    empty.className = 'fight-empty';
    empty.textContent = '此记录暂无可单独筛选的完整战斗场次。';
    drawer.append(empty);
    return;
  }
  const bar = document.createElement('div');
  bar.className = 'fight-toolbar';
  const summary = document.createElement('span');
  const updateSummary = () => {
    const kills = state.battles.filter(b => b.outcome === 'kill').length;
    summary.textContent = `共 ${state.total} 场（击杀 ${kills} · 团灭 ${state.total - kills}）· 已选 ${state.selected.size} 场`;
  };
  const actions = document.createElement('div');
  actions.className = 'fight-toolbar-actions';
  const mkBtn = (label, fn) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'mini-action';
    b.textContent = label;
    b.onclick = () => { fn(); syncChecks(); updateSummary(); onChange(); };
    return b;
  };
  actions.append(
    mkBtn('全选', () => { state.selected = new Set(state.battles.map(b => b.path)); }),
    mkBtn('仅击杀', () => {
      const ks = state.battles.filter(b => b.outcome === 'kill').map(b => b.path);
      state.selected = new Set(ks.length ? ks : []);
    }),
    mkBtn('清空', () => { state.selected.clear(); })
  );
  bar.append(summary, actions);
  drawer.append(bar);

  const list = document.createElement('div');
  list.className = 'fight-items';
  const checkEls = [];
  for (const b of state.battles) {
    const item = document.createElement('label');
    item.className = 'fight-item';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.dataset.battlePath = b.path;
    cb.checked = state.selected.has(b.path);
    cb.onchange = () => {
      if (cb.checked) state.selected.add(b.path);
      else state.selected.delete(b.path);
      updateSummary();
      onChange();
    };
    checkEls.push([cb, b.path]);
    const idx = document.createElement('span');
    idx.className = 'fight-idx';
    idx.textContent = '#' + b.index;
    const badge = document.createElement('span');
    badge.className = 'fight-outcome ' + (b.outcome === 'kill' ? 'kill' : 'wipe');
    badge.textContent = b.outcome === 'kill' ? '击杀' : '团灭';
    const name = document.createElement('span');
    name.className = 'fight-name';
    name.textContent = b.name;
    name.title = b.name;
    const meta = document.createElement('span');
    meta.className = 'fight-meta';
    meta.textContent = `${fmtDur(b.durationSec)} · ${b.startTimeText}${b.players ? ' · ' + b.players + '人' : ''}`;
    item.append(cb, idx, badge, name, meta);
    list.append(item);
  }
  function syncChecks() {
    for (const [cb, p] of checkEls) cb.checked = state.selected.has(p);
  }
  updateSummary();
  drawer.append(list);
}

async function refresh() {
  const data = await generator.scan();
  $('source-path').textContent = data.root;
  $('source-path').title = data.root;
  $('output-path').textContent = data.output;
  $('output-path').title = data.output;
  applySettingsToUi(data.settings);
  $('list').replaceChildren();
  const validKeys = new Set(data.sessions.map(s => s.id));
  for (const k of sessionFights.keys()) if (!validKeys.has(k)) sessionFights.delete(k);

  const days = [...new Set(data.sessions.map(s => s.date))];
  for (const day of days) {
    const section = document.createElement('section');
    const label = document.createElement('label');
    const all = document.createElement('input');
    all.type = 'checkbox';
    label.append(all, day);
    const count = document.createElement('span');
    count.className = 'day-count';
    count.textContent = data.sessions.filter(s => s.date === day).length + ' 个会话';
    label.append(count);
    section.append(label);

    const syncDayCheckbox = () => {
      const boxes = [...section.querySelectorAll('[data-id]')];
      all.checked = boxes.length > 0 && boxes.every(b => b.checked);
      all.indeterminate = !all.checked && boxes.some(b => b.checked);
      updateSelection();
    };

    for (const s of data.sessions.filter(s => s.date === day)) {
      const row = document.createElement('label');
      row.className = 'row';
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.dataset.id = s.id;
      box.onchange = syncDayCheckbox;

      const info = document.createElement('div');
      info.className = 'session-info';
      const time = document.createElement('div');
      time.className = 'session-time';
      const sizeStr = fmtBytes(s.rawBytes);
      const countStr = s.battleCount ? ` · ${s.battleCount} 场` : '';
      time.textContent = s.time + ' 开始的会话' + countStr + (sizeStr ? ` · ${sizeStr}` : '');
      const id = document.createElement('div');
      id.className = 'session-id';
      id.textContent = s.label + (s.rawBytes >= 300 * 1024 ** 2 ? ' · 大体积记录，推荐勾选本地预解析' : '');
      id.title = s.label;
      info.append(time, id);

      const fightBtn = document.createElement('button');
      fightBtn.type = 'button';
      fightBtn.className = 'fight-toggle';
      const updateFightBtnText = () => {
        const st = sessionFights.get(s.id);
        if (!st) {
          fightBtn.textContent = '选场次 ▾';
          fightBtn.classList.remove('active-filter');
        } else if (st.selected.size < st.total) {
          fightBtn.textContent = `已选 ${st.selected.size}/${st.total} 场`;
          fightBtn.classList.add('active-filter');
        } else {
          fightBtn.textContent = `全部 ${st.total} 场`;
          fightBtn.classList.remove('active-filter');
        }
      };
      updateFightBtnText();

      const tag = document.createElement('span');
      tag.className = 'session-tag' + (s.interrupted ? ' interrupted' : '');
      tag.textContent = s.statisticsOnly ? '仅结算统计' : s.interrupted ? '可恢复打包' : '记录完整';

      const drawer = document.createElement('div');
      drawer.className = 'fight-drawer';
      drawer.hidden = true;

      fightBtn.onclick = async e => {
        e.preventDefault();
        e.stopPropagation();
        if (busy || uploading) return;
        if (!drawer.hidden) {
          drawer.hidden = true;
          return;
        }
        drawer.hidden = false;
        let st = sessionFights.get(s.id);
        if (!st) {
          drawer.textContent = '正在读取会话战斗列表…';
          try {
            const inspected = await generator.inspectSession(s.id);
            st = {
              total: inspected.totalBattles,
              battles: inspected.battles,
              selected: new Set(inspected.battles.map(b => b.path)),
            };
            sessionFights.set(s.id, st);
          } catch (err) {
            drawer.textContent = '读取场次失败：' + friendlyError(err);
            return;
          }
        }
        renderFightListDrawer(drawer, st, () => {
          if (st.selected.size > 0 && !box.checked) {
            box.checked = true;
          } else if (st.selected.size === 0 && box.checked) {
            box.checked = false;
          }
          updateFightBtnText();
          syncDayCheckbox();
        });
        updateFightBtnText();
      };

      row.append(box, info, fightBtn, tag);
      section.append(row, drawer);
    }
    all.onchange = () => {
      all.indeterminate = false;
      section.querySelectorAll('[data-id]').forEach(box => { box.checked = all.checked; });
      updateSelection();
    };
    $('list').append(section);
  }
  if (!days.length) $('list').textContent = '没有找到记录。请选择包含各会话文件夹的 sessions 目录。';
  updateSelection();
}

for (const [id, kind] of [['source', 'source'], ['destination', 'output']]) {
  $(id).onclick = async () => { await generator.choose(kind); await refresh(); };
}
$('refresh').onclick = refresh;
$('open').onclick = () => generator.open();

$('generate').onclick = async () => {
  if (busy) return;
  const checkedBoxes = [...document.querySelectorAll('[data-id]:checked')];
  if (!checkedBoxes.length) {
    $('status').textContent = '请勾选需要生成的日期或会话。';
    return;
  }
  const items = [];
  for (const box of checkedBoxes) {
    const id = box.dataset.id;
    const sf = sessionFights.get(id);
    if (sf && sf.total > 0 && sf.selected.size === 0) {
      $('status').textContent = '存在已展开但清空了全部场次的会话，请至少勾选 1 场战斗或取消勾选该会话。';
      return;
    }
    const selectedPaths = sf && sf.selected.size > 0 && sf.selected.size < sf.total ? [...sf.selected] : null;
    items.push({ id, selectedPaths });
  }
  const localPreparse = $('local-preparse').checked;
  busy = true;
  $('progress').value = 0;
  document.querySelectorAll('button,input,select').forEach(e => { e.disabled = true; });
  try {
    const results = await generator.generate({ items, localPreparse });
    for (const r of results) if (r.ok) addPackage(r.path, r.mode === 'parsed-v1');
    $('status').textContent = results.map(r => {
      if (!r.ok) return '失败：' + r.session + '\n' + r.error;
      const modeLabel = r.mode === 'parsed-v1' ? ' · 本地预解析包' : '';
      const fightLabel = r.selectedFights && r.totalFights && r.selectedFights < r.totalFights
        ? ` · 已选 ${r.selectedFights}/${r.totalFights} 场`
        : r.totalFights ? ` · 共 ${r.totalFights} 场` : '';
      const warnLabel = r.warnings?.length ? '\n已跳过未写完的末尾记录：' + r.warnings.map(w => w.file).join('、') : '';
      return `已生成：${r.path}（${(r.bytes / 1024 ** 2).toFixed(2)} MiB${modeLabel}${fightLabel}）${warnLabel}`;
    }).join('\n\n');
    $('progress').value = 100;
  } catch (e) {
    $('status').textContent = friendlyError(e);
  } finally {
    busy = false;
    document.querySelectorAll('button,input,select').forEach(e => { e.disabled = false; });
    syncUpload();
  }
};

generator.progress(p => {
  $('progress').value = p.total ? (p.done / p.total * 100) : 0;
  $('status').textContent = p.session + '\n' + (p.total === 10 ? p.file : `正在压缩 ${p.done}/${p.total} · ${p.file}`);
});

function formatPackageOptionText(file, suffix = '') {
  const base = file.split(/[\\/]/).pop();
  const pf = packageFights.get(file);
  const filterNote = pf && pf.selected.size < pf.total ? ` [已选 ${pf.selected.size}/${pf.total} 场]` : '';
  return base + filterNote + (suffix ? ' · ' + suffix : '');
}

function addPackage(file, isParsed = false) {
  const placeholder = [...$('packages').options].find(o => !o.value);
  if (placeholder) placeholder.selected = false;
  let option = [...$('packages').options].find(o => o.value === file);
  if (!option) {
    option = document.createElement('option');
    option.value = file;
    option.dataset.parsed = isParsed || /\.parsed(?:-\d+)?\.yylogs$/i.test(file) ? '1' : '';
    option.textContent = formatPackageOptionText(file);
    $('packages').append(option);
  }
  option.selected = true;
  syncUpload();
}

$('packages').onchange = () => {
  $('package-fights-panel').hidden = true;
  syncUpload();
};

function syncUpload() {
  const selectedOpts = [...$('packages').selectedOptions].filter(o => o.value);
  $('upload').disabled = !loggedIn || uploading || !selectedOpts.length;
  $('stop-upload').disabled = !uploading;
  $('logout').disabled = !loggedIn || uploading;
  $('login').disabled = loggedIn || uploading;
  $('login-fields').hidden = loggedIn;
  $('filter-package-fights').disabled = busy || uploading || selectedOpts.length !== 1;
  for (const id of ['generate', 'source', 'destination', 'refresh', 'select-package', 'local-preparse', 'upload-preparse', 'auto-clean-packages']) {
    $(id).disabled = busy || uploading;
  }
  $('auto-clean-sessions').disabled = busy || uploading || !$('auto-clean-packages').checked;
  $('auto-clean-sessions-row').classList.toggle('muted-sub', !$('auto-clean-packages').checked);
}

$('filter-package-fights').onclick = async () => {
  const selectedOpts = [...$('packages').selectedOptions].filter(o => o.value);
  if (selectedOpts.length !== 1) return;
  const opt = selectedOpts[0];
  const file = opt.value;
  const panel = $('package-fights-panel');
  if (!panel.hidden && panel.dataset.file === file) {
    panel.hidden = true;
    return;
  }
  panel.hidden = false;
  panel.dataset.file = file;
  let pf = packageFights.get(file);
  if (!pf) {
    panel.textContent = '正在读取压缩包内战斗场次…';
    try {
      const info = await generator.inspectPackage(file);
      pf = {
        mode: info.mode,
        total: info.totalBattles,
        battles: info.battles,
        selected: new Set(info.battles.map(b => b.path)),
      };
      packageFights.set(file, pf);
    } catch (e) {
      panel.textContent = '读取失败：' + friendlyError(e);
      return;
    }
  }
  if (pf.mode === 'parsed-v1') {
    panel.textContent = `该文件为已封装的预解析报告包（含 ${pf.total} 场战斗），可直接高速上传。`;
    return;
  }
  renderFightListDrawer(panel, pf, () => {
    opt.textContent = formatPackageOptionText(file);
    syncUpload();
  });
};

$('login').onclick = async () => {
  try {
    $('login').disabled = true;
    const u = await generator.login($('username').value, $('password').value);
    loggedIn = true;
    $('account').textContent = '已登录：' + u.username;
    await refreshTasks();
  } catch (e) {
    $('account').textContent = friendlyError(e);
  } finally {
    $('password').value = '';
    syncUpload();
  }
};

$('logout').onclick = async () => {
  try { await generator.logout(); } catch (e) { $('upload-status').textContent = friendlyError(e); }
  loggedIn = false;
  $('account').textContent = '未登录';
  $('task-panel').hidden = true;
  syncUpload();
};

$('select-package').onclick = async () => {
  const files = await generator.selectPackage();
  for (const file of files || []) addPackage(file);
};

generator.batchResult(result => {
  const o = [...$('packages').options].find(opt => opt.value === result.file);
  if (!o) return;
  if (result.status === 'complete' && result.cleanup?.packageDeleted) {
    packageFights.delete(result.file);
    o.remove();
    return;
  }
  o.selected = result.status !== 'complete';
  const statusText = result.status === 'complete'
    ? '报告编号：' + result.id
    : result.status === 'failed' ? result.error : '待上传';
  o.textContent = formatPackageOptionText(result.file, statusText);
});

$('upload').onclick = async () => {
  const selectedOpts = [...$('packages').selectedOptions].filter(o => o.value);
  if (!selectedOpts.length || uploading) return;
  const items = [];
  for (const o of selectedOpts) {
    const file = o.value;
    const pf = packageFights.get(file);
    if (pf && pf.mode !== 'parsed-v1' && pf.total > 0 && pf.selected.size === 0) {
      $('upload-status').textContent = '所选包内战斗场次已全部清空，请至少勾选 1 场战斗。';
      return;
    }
    const selectedPaths = pf && pf.mode !== 'parsed-v1' && pf.selected.size > 0 && pf.selected.size < pf.total
      ? [...pf.selected]
      : null;
    items.push({ file, selectedPaths });
  }
  uploading = true;
  $('packages').disabled = true;
  $('package-fights-panel').hidden = true;
  syncUpload();
  try {
    const results = await generator.batch({
      items,
      uploadPreparse: $('upload-preparse').checked,
      autoCleanPackages: $('auto-clean-packages').checked,
      autoCleanSessions: $('auto-clean-packages').checked && $('auto-clean-sessions').checked,
    });
    $('transfer-label').textContent = '本次上传结束';
    let anySessionDeleted = false;
    $('upload-status').textContent = results.map(r => {
      const name = r.file.split(/[\\/]/).pop();
      if (r.status === 'complete') {
        if (r.cleanup?.sessionDeleted) anySessionDeleted = true;
        const cleanNote = r.cleanup?.note ? `（${r.cleanup.note}）` : '';
        return `${name} · 报告编号：${r.id}${cleanNote}`;
      }
      if (r.status === 'failed') return `${name} · ${r.error}`;
      return `${name} · 待上传`;
    }).join('\n');
    if (anySessionDeleted) await refresh();
  } catch (e) {
    $('upload-status').textContent = friendlyError(e);
  } finally {
    uploading = false;
    $('packages').disabled = false;
    syncUpload();
    await refreshTasks();
  }
};

$('stop-upload').onclick = () => {
  generator.stopUpload();
  $('upload-status').textContent = '正在停止并清理…';
};

generator.uploadProgress(p => {
  if (p.stage === 'preparsing') {
    const pct = p.total ? Math.min(100, Math.round(p.done / p.total * 100)) : 0;
    $('transfer-label').textContent = '正在本地预解析';
    $('transfer-percent').textContent = pct + '%';
    $('transfer-size').textContent = p.detail || '本地解析中…';
    $('transfer-speed').textContent = '本机加速';
    $('upload-progress').value = pct;
    $('upload-status').textContent = (p.detail || '正在本地预解析报告…') + '（完成后自动开始传输）';
    return;
  }
  $('transfer-label').textContent = p.stage === 'committing' ? '服务器校验中' : p.stage === 'complete' ? '上传完成' : '正在上传';
  $('transfer-percent').textContent = (p.done / Math.max(1, p.total) * 100).toFixed(0) + '%';
  $('transfer-size').textContent = (p.done / 1024 ** 2).toFixed(1) + ' / ' + (p.total / 1024 ** 2).toFixed(1) + ' MiB';
  $('transfer-speed').textContent = p.speed ? (p.speed / 1024 ** 2).toFixed(2) + ' MiB/s' : '— MiB/s';
  if (p.stage === 'committing') $('stop-upload').disabled = true;
  $('upload-progress').value = p.done / Math.max(1, p.total) * 100;
  $('upload-status').textContent = p.stage === 'committing'
    ? '上传已收齐，服务器正在校验和入库…'
    : p.stage === 'complete'
      ? '上传完成'
      : '服务器已收到 ' + (p.done / Math.max(1, p.total) * 100).toFixed(0) + '% · ' + (p.speed / 1024 ** 2).toFixed(2) + ' MiB/s';
});

$('password').addEventListener('keydown', e => {
  if (e.key === 'Enter' && !$('login').disabled) $('login').click();
});

function friendlyError(e) {
  return (e?.message || String(e)).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');
}

async function refreshTasks() {
  if (!loggedIn) return;
  $('task-panel').hidden = false;
  try {
    const tasks = await generator.tasks();
    $('task-list').replaceChildren();
    if (!tasks.length) {
      $('task-list').textContent = '暂无未完成的上传任务';
      return;
    }
    for (const t of tasks) {
      const row = document.createElement('div');
      row.className = 'task-row';
      const label = document.createElement('span');
      label.textContent = new Date(t.created).toLocaleString('zh-CN') + ' · ' + (t.bytes / 1024 ** 2).toFixed(1) + ' MiB · ' + (t.status === 'committing' ? '分析中' : '待完成');
      const cancel = document.createElement('button');
      cancel.className = 'text-button';
      cancel.textContent = '取消并清理';
      cancel.disabled = uploading || t.status === 'committing';
      cancel.onclick = async () => {
        cancel.disabled = true;
        try {
          const r = await generator.cancelTask(t.id);
          if (r.cancelled) $('upload-status').textContent = '旧任务已清理，可以重新点击上传。';
        } catch (e) {
          $('upload-status').textContent = friendlyError(e);
        } finally {
          await refreshTasks();
        }
      };
      row.append(label, cancel);
      $('task-list').append(row);
    }
  } catch (e) {
    $('task-list').textContent = friendlyError(e);
  }
}
$('refresh-tasks').onclick = refreshTasks;

function renderUpdateState(st) {
  if (!st) return;
  if (st.appVersion) {
    $('app-version').textContent = `v${st.appVersion} 上传工作台`;
  }
  const checkBtn = $('check-update');
  const banner = $('update-banner');
  if (st.status === 'checking') {
    checkBtn.disabled = true;
    checkBtn.textContent = '检查中…';
    return;
  }
  if (st.status === 'downloading') {
    checkBtn.disabled = true;
    const kb = st.totalBytes ? Math.max(1, Math.round(st.totalBytes / 1024)) + ' KiB' : '';
    checkBtn.textContent = `下载更新中${kb ? ' (' + kb + ')' : ''}…`;
    return;
  }
  checkBtn.disabled = false;
  checkBtn.textContent = '检查更新';

  if (st.status === 'ready') {
    const kb = st.downloadedBytes ? Math.max(1, Math.round(st.downloadedBytes / 1024)) : 0;
    $('update-banner-title').textContent = `发现新版本 v${st.targetVersion}${st.title ? ' · ' + st.title : ''}`;
    $('update-banner-desc').textContent = `增量更新包已下载并完成数字签名校验${kb ? `（共 ${kb} KiB · ${st.changedFiles || 1} 个文件）` : ''}，可立即重启生效或下次启动自动更新。`;
    $('apply-update-btn').textContent = '立即重启更新';
    banner.hidden = false;
  } else if (st.status === 'manual-full-required') {
    $('update-banner-title').textContent = `发现新版本 v${st.targetVersion}（含底层运行库更新）`;
    $('update-banner-desc').textContent = '此版本升级了底层运行环境，请前往官网下载最新完整包。';
    $('apply-update-btn').textContent = '前往官网下载 ↗';
    banner.hidden = false;
  } else {
    banner.hidden = true;
  }
}

$('check-update').onclick = async () => {
  $('check-update').disabled = true;
  $('check-update').textContent = '检查中…';
  const st = await generator.checkUpdate();
  renderUpdateState(st);
  if (st.status === 'up-to-date') {
    $('check-update').textContent = '已是最新版';
    setTimeout(() => {
      if ($('check-update').textContent === '已是最新版') $('check-update').textContent = '检查更新';
    }, 2500);
  } else if (st.status === 'error') {
    $('status').textContent = '检查更新未完成：' + (st.error || '请稍后重试');
  }
};

$('update-notes-btn').onclick = () => generator.showUpdateNotes();
$('apply-update-btn').onclick = async () => {
  $('apply-update-btn').disabled = true;
  try {
    await generator.applyUpdate();
  } catch (e) {
    $('status').textContent = friendlyError(e);
  } finally {
    $('apply-update-btn').disabled = false;
  }
};

generator.onUpdateState(st => renderUpdateState(st));
generator.updateStatus().then(renderUpdateState).catch(() => {});

refresh().catch(e => { $('status').textContent = friendlyError(e); });

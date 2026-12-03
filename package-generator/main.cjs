'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { locations } = require('../modules/storage/capture-location.cjs');
const dataHome = () => process.env.YYSLS_DATA_ROOT || path.join(app.getPath('appData'), 'YyslsLogs');
const { scanSessions } = require('./sessions.cjs');
const { inspectSessionBattles, inspectPackageBattles } = require('../modules/storage/battle-selection.cjs');
const { UploadClient, inspectPackage } = require('./upload-client.cjs');
const {
  readUploaderSettings,
  saveUploaderSettings,
  recordPackageLineage,
  cleanupAfterCompletedUpload,
} = require('./cache-cleanup.cjs');
const {
  AutoUpdateController,
  registerProcessPid,
  unregisterProcessPid,
} = require('../modules/updater/auto-updater.cjs');

let win, busy = false, uploadingBatch = false, batchCancelled = false, activeWorker = null, updater = null;
let root, output, stateDir, sessions = [], client;
const packages = new Set();

function runPreparseWorker(payload, onProgress) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
    delete env.NODE_OPTIONS;
    const child = spawn(process.execPath, [
      '--max-old-space-size=4096',
      '--expose-gc',
      path.join(__dirname, 'preparse-worker.cjs'),
    ], {
      env,
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    activeWorker = child;
    let stderr = '';
    let settled = false;
    child.stderr.on('data', b => { stderr = (stderr + b).slice(-3000); });
    child.on('message', msg => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'progress') onProgress?.(msg);
      else if (msg.type === 'done' && !settled) {
        settled = true;
        activeWorker = null;
        if (msg.ok) resolve(msg.value);
        else reject(Error(msg.error || '处理失败'));
      }
    });
    child.once('error', err => {
      if (settled) return;
      settled = true;
      activeWorker = null;
      reject(err);
    });
    child.once('exit', code => {
      if (settled) return;
      settled = true;
      activeWorker = null;
      reject(Error(stderr.trim() || `处理子进程异常退出 (${code ?? 'signal'})`));
    });
    child.send(payload);
  });
}

app.whenReady().then(() => {
  const verifyGen = process.argv.includes('--verify-generator');
  const verify049 = process.argv.includes('--verify-uploader-049');
  const verifyAutoUpdaterGui = process.argv.includes('--verify-auto-updater-gui');
  const headlessVerify = verifyGen || verify049 || verifyAutoUpdaterGui;

  root = null;
  output = app.isPackaged ? path.dirname(process.execPath) : path.resolve(__dirname, '..');
  if (process.env.YYSLS_UPLOADER_OUTPUT) output = path.resolve(process.env.YYSLS_UPLOADER_OUTPUT);
  if (headlessVerify) {
    root = process.env.YYSLS_GENERATOR_TEST_ROOT || root;
    output = process.env.YYSLS_GENERATOR_TEST_OUTPUT || output;
  }
  stateDir = headlessVerify ? path.join(output, '.uploader-state') : app.getPath('userData');
  fs.mkdirSync(stateDir, { recursive: true });

  client = new UploadClient(path.join(stateDir, 'upload-resume.json'));
  if (headlessVerify && process.env.YYSLS_UPLOAD_TEST_ORIGIN) {
    const origin = process.env.YYSLS_UPLOAD_TEST_ORIGIN;
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw Error('Test origin must be loopback');
    client.stateFile = path.join(stateDir, 'test-resume.json');
    client.request = async (route, method = 'GET', body) => {
      const r = await fetch(origin + route, {
        method,
        headers: {
          origin,
          'content-type': Buffer.isBuffer(body) ? 'application/octet-stream' : 'application/json',
          ...(client.cookie ? { cookie: client.cookie, 'x-csrf-token': client.csrf } : {}),
        },
        body: body === undefined ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body),
      });
      const v = await r.json();
      if (!r.ok) throw Object.assign(Error(v.error), { status: r.status });
      if (r.headers.get('set-cookie')) client.cookie = r.headers.get('set-cookie').split(';')[0];
      return v;
    };
  }

  const currentRoots = () => (root ? [root] : locations(dataHome()));
  updater = new AutoUpdateController({
    role: 'uploader',
    dataRoot: dataHome(),
    customChannelFile: verifyAutoUpdaterGui ? process.env.YYSLS_UPDATE_TEST_CHANNEL : null,
    allowHttpTest: verifyAutoUpdaterGui,
  });
  if (!headlessVerify) registerProcessPid(updater.ctx.updatesRoot, 'uploader');

  win = new BrowserWindow({
    width: 1180,
    height: 920,
    minWidth: 860,
    minHeight: 680,
    autoHideMenuBar: true,
    title: '燕云LOGS',
    icon: path.join(__dirname, 'logo.png'),
    backgroundColor: '#101214',
    show: !headlessVerify,
    webPreferences: {
      backgroundThrottling: false,
      offscreen: headlessVerify,
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  const listen = (name, fn) => ipcMain.handle(name, (event, ...args) => {
    if (event.sender !== win.webContents) throw Error('Invalid sender');
    return fn(...args);
  });

  listen('settings', patch => (patch && typeof patch === 'object' ? saveUploaderSettings(stateDir, patch) : readUploaderSettings(stateDir)));

  listen('scan', () => {
    const roots = currentRoots();
    sessions = roots.flatMap((dir, i) => scanSessions(dir).map(s => ({ ...s, key: i + '|' + s.id })));
    return {
      root: roots.join(' · '),
      output,
      settings: readUploaderSettings(stateDir),
      sessions: sessions.map(s => ({
        id: s.key,
        label: s.id,
        date: s.date,
        time: s.time,
        interrupted: s.interrupted,
        statisticsOnly: s.statisticsOnly,
        rawBytes: s.rawBytes,
        battleCount: s.battleCount,
      })),
    };
  });

  listen('inspect-session', async key => {
    const s = sessions.find(x => x.key === key);
    if (!s) throw Error('会话已变化，请刷新列表。');
    return inspectSessionBattles(s);
  });

  listen('inspect-package', async file => {
    if (!packages.has(file) || !fs.existsSync(file)) throw Error('请先生成或选择压缩包');
    return inspectPackageBattles(file);
  });

  listen('choose', async kind => {
    if (busy || client.active || uploadingBatch) return null;
    const r = await dialog.showOpenDialog(win, {
      title: kind === 'source' ? '选择 sessions 记录目录' : '选择压缩包保存目录',
      properties: ['openDirectory'],
    });
    if (!r.canceled) {
      if (kind === 'source') root = r.filePaths[0];
      else output = r.filePaths[0];
    }
    return true;
  });

  listen('generate', async req => {
    if (busy || client.active || uploadingBatch) throw Error('正在处理任务，请稍候。');
    const items = Array.isArray(req)
      ? req.map(id => ({ id, selectedPaths: null }))
      : Array.isArray(req?.items) ? req.items : [];
    const localPreparse = Boolean(req && !Array.isArray(req) && req.localPreparse);
    if (!items.length) throw Error('请先勾选日期或会话。');
    const ids = items.map(x => x.id);
    const chosen = items.map(x => ({ session: sessions.find(s => s.key === x.id), selectedPaths: Array.isArray(x.selectedPaths) && x.selectedPaths.length ? x.selectedPaths : null }));
    if (chosen.some(x => !x.session) || new Set(ids).size !== ids.length) throw Error('选择无效，请刷新列表。');

    busy = true;
    const results = [];
    try {
      for (const { session: s, selectedPaths } of chosen) {
        try {
          const suffix = (selectedPaths ? `-选${selectedPaths.length}场` : '') + (localPreparse ? '.parsed' : '');
          let destination = path.join(output, `${s.id}${suffix}.yylogs`);
          if (fs.existsSync(destination)) destination = path.join(output, `${s.id}${suffix}-${Date.now()}.yylogs`);
          const res = await runPreparseWorker({
            op: localPreparse ? 'session-parsed' : 'session-raw',
            session: s,
            selectedPaths,
            destination,
          }, p => win.webContents.send('progress', { session: s.id, ...p }));
          packages.add(res.path);
          const fullSession = !selectedPaths || (Number.isSafeInteger(res.totalFights) && selectedPaths.length === res.totalFights);
          recordPackageLineage(stateDir, res.path, {
            sessionId: s.id,
            sessionDir: s.sessionDir,
            originalCapture: s.originalCapture,
            fullSession,
          });
          results.push({ session: s.id, ok: true, ...res });
        } catch (e) {
          results.push({ session: s.id, ok: false, error: e.message });
        }
      }
      return results;
    } finally {
      busy = false;
    }
  });

  listen('login', (username, password) => client.login(String(username), String(password)));
  listen('upload-tasks', () => client.tasks());
  listen('cancel-task', async id => {
    const task = (await client.tasks()).find(t => t.id === id);
    if (!task) throw Error('任务已结束，请刷新');
    if (task.status === 'committing') throw Error('服务器正在分析，请等待完成');
    const answer = await dialog.showMessageBox(win, {
      type: 'question',
      buttons: ['保留任务', '取消并清理'],
      defaultId: 0,
      cancelId: 0,
      message: '取消这项未完成的上传？',
      detail: new Date(task.created).toLocaleString('zh-CN') + ' · ' + (task.bytes / 1024 ** 2).toFixed(1) + ' MiB\n只删除此任务的上传暂存，不删除本地文件或已完成报告。',
    });
    if (answer.response !== 1) return { cancelled: false };
    return client.cancelTask(id);
  });
  listen('logout', () => client.logout());
  listen('select-package', async () => {
    if (busy || client.active || uploadingBatch) return null;
    const r = await dialog.showOpenDialog(win, {
      title: '选择 yylogs 压缩包',
      defaultPath: output,
      filters: [{ name: 'yylogs 压缩包', extensions: ['yylogs'] }],
      properties: ['openFile', 'multiSelections'],
    });
    if (r.canceled) return null;
    for (const file of r.filePaths) packages.add(file);
    return r.filePaths;
  });
  listen('upload', file => {
    if (uploadingBatch || busy || !packages.has(file)) throw Error('请先生成或选择压缩包');
    return client.upload(file, p => win.webContents.send('upload-progress', p));
  });

  listen('batch-upload', async req => {
    if (busy || uploadingBatch || client.active) throw Error('已有任务正在进行，请稍候');
    if (!client.user) throw Error('请先登录');
    const items = Array.isArray(req)
      ? req.map(file => ({ file, selectedPaths: null }))
      : Array.isArray(req?.items) ? req.items : [];
    const currentSettings = readUploaderSettings(stateDir);
    const uploadPreparse = req && !Array.isArray(req) && req.uploadPreparse !== undefined ? Boolean(req.uploadPreparse) : currentSettings.uploadPreparse;
    const effectiveSettings = {
      ...currentSettings,
      ...(req && !Array.isArray(req) && req.autoCleanPackages !== undefined ? { autoCleanPackages: Boolean(req.autoCleanPackages) } : {}),
      ...(req && !Array.isArray(req) && req.autoCleanSessions !== undefined ? { autoCleanSessions: Boolean(req.autoCleanSessions) } : {}),
    };
    if (!effectiveSettings.autoCleanPackages) effectiveSettings.autoCleanSessions = false;

    if (!items.length || !items.every(it => packages.has(it.file))) throw Error('请先生成或选择上传文件');

    uploadingBatch = true;
    batchCancelled = false;
    const results = [];
    const seen = new Set();
    try {
      for (const item of items) {
        const file = item.file;
        if (seen.has(file)) continue;
        seen.add(file);
        const selectedPaths = Array.isArray(item.selectedPaths) && item.selectedPaths.length ? item.selectedPaths : null;
        let result = { file, status: 'waiting' };
        let tempDerived = null;
        if (!batchCancelled) {
          try {
            const packInfo = await inspectPackage(file);
            let uploadTarget = file;
            const needPreparse = uploadPreparse && packInfo.mode !== 'parsed-v1';
            if (selectedPaths || needPreparse) {
              tempDerived = path.join(os.tmpdir(), `yylogs-upload-${crypto.randomUUID()}.yylogs`);
              win.webContents.send('upload-progress', {
                stage: 'preparsing',
                done: 0,
                total: packInfo.bytes || 1,
                speed: 0,
                file,
                detail: needPreparse ? '正在本地预解析报告…' : '正在按所选场次裁剪上传包…',
              });
              await runPreparseWorker({
                op: needPreparse ? 'package-parsed' : 'package-filter',
                sourceFile: file,
                selectedPaths,
                destination: tempDerived,
              }, p => {
                const ratio = p.total ? p.done / p.total : 0;
                win.webContents.send('upload-progress', {
                  stage: 'preparsing',
                  done: Math.round(ratio * (packInfo.bytes || 100)),
                  total: packInfo.bytes || 100,
                  speed: 0,
                  file,
                  detail: p.file || '正在本地处理…',
                });
              });
              if (batchCancelled) throw Error('已停止上传');
              uploadTarget = tempDerived;
            }
            const receipt = await client.upload(uploadTarget, p => win.webContents.send('upload-progress', { ...p, file }));
            const cleanup = cleanupAfterCompletedUpload({
              file,
              partialPackageOverride: Boolean(selectedPaths),
              userDataDir: stateDir,
              dataHome: dataHome(),
              roots: currentRoots(),
              settings: effectiveSettings,
            });
            if (cleanup.packageDeleted) packages.delete(file);
            result = { file, status: 'complete', id: receipt.id, mode: receipt.mode, cleanup };
          } catch (error) {
            result = { file, status: 'failed', error: error.message };
            if (batchCancelled || [401, 403, 429].includes(error.status)) batchCancelled = true;
          } finally {
            if (tempDerived) fs.rmSync(tempDerived, { force: true });
          }
        }
        results.push(result);
        win.webContents.send('batch-result', result);
      }
      return results;
    } finally {
      uploadingBatch = false;
    }
  });

  listen('stop-upload', () => {
    batchCancelled = true;
    if (activeWorker && uploadingBatch) {
      try { activeWorker.kill(); } catch {}
    }
    if (client.active && !client.committing) client.stop();
  });
  listen('open-output', () => shell.openPath(output));
  listen('update-status', () => ({ appVersion: app.getVersion(), ...updater.snapshot() }));
  listen('check-update', async () => {
    try {
      const s = await updater.checkAndStage();
      return { appVersion: app.getVersion(), ...s };
    } catch (e) {
      return { appVersion: app.getVersion(), ...updater.snapshot(), status: 'error', error: e.message };
    }
  });
  listen('show-update-notes', async () => {
    const st = updater.snapshot();
    if (!st.targetVersion) return false;
    await dialog.showMessageBox(win, {
      type: 'info',
      title: `新版本 v${st.targetVersion} 更新内容`,
      message: st.title || `燕云 Logs v${st.targetVersion}`,
      detail: st.notes?.length ? '• ' + st.notes.join('\n• ') : '常规体验优化与稳定性更新。',
    });
    return true;
  });
  listen('apply-update', async () => {
    if (busy || client.active || uploadingBatch) throw Error('当前有打包或上传任务正在进行，请等待完成后再重启更新。');
    const st = updater.snapshot();
    if (st.status === 'manual-full-required') {
      if (st.fullDownloadUrl) await shell.openExternal(st.fullDownloadUrl);
      return { action: 'opened-browser' };
    }
    if (st.status !== 'ready') throw Error('当前没有待安装的增量更新包。');
    const active = updater.getActiveSiblings([process.pid]);
    if (active.captureActive || active.serviceAlive || active.collectorAlive) {
      if (active.captureActive) {
        await dialog.showMessageBox(win, {
          type: 'info',
          title: '正在采集保护',
          message: '检测到「燕云 Logs」正在后台进行实时采集',
          detail: `为避免打断当前战斗记录，v${st.targetVersion} 更新包已保持就绪。当你退出采集器后，下次启动任意程序将自动完成更新。`,
        });
        return { action: 'deferred-active-capture' };
      }
      const choice = await dialog.showMessageBox(win, {
        type: 'question',
        title: '采集器正在后台运行',
        message: `准备安装新版本 v${st.targetVersion}`,
        detail: '检测到「燕云 Logs」悬浮窗在后台运行（当前未处于活跃战斗）。是否一并安全退出采集器并立即完成更新？',
        buttons: ['一并退出并立即更新', '下次启动自动生效'],
        defaultId: 0,
        cancelId: 1,
      });
      if (choice.response !== 0) return { action: 'deferred-by-user' };
      try { fs.writeFileSync(path.join(dataHome(), 'stop'), ''); } catch {}
      if (active.collectorPid) {
        try { process.kill(active.collectorPid); } catch {}
      }
    }
    const waitPids = [process.pid, ...active.pids];
    updater.launchDetachedApplyAndRestart({ waitPids, relaunchExe: process.execPath });
    app.quit();
    return { action: 'restarting' };
  });

  updater.onChange(st => {
    if (win && !win.isDestroyed()) {
      win.webContents.send('app-update-state', { appVersion: app.getVersion(), ...st });
    }
  });
  if (!verifyGen && !verify049 && !verifyAutoUpdaterGui) {
    updater.startBackgroundSchedule(3000);
  }
  app.on('before-quit', () => {
    updater?.stopSchedule();
    if (!headlessVerify && updater) unregisterProcessPid(updater.ctx.updatesRoot, 'uploader');
  });

  win.on('close', event => {
    if (busy || client.active || uploadingBatch) {
      event.preventDefault();
      dialog.showMessageBox(win, { message: '任务正在进行，请等待处理完成，或先点击停止上传。' });
    }
  });
  win.loadFile(path.join(__dirname, 'index.html'));

  if (verifyGen) {
    win.webContents.once('did-finish-load', async () => {
      try {
        for (let n = 0; n < 100 && !(await win.webContents.executeJavaScript("document.querySelector('[data-id]')!==null")); n++) await new Promise(r => setTimeout(r, 50));
        await new Promise(r => setTimeout(r, 200));
        fs.writeFileSync(path.join(output, 'workbench-initial.png'), (await win.webContents.capturePage()).toPNG());
        const selected = await win.webContents.executeJavaScript("(()=>{document.querySelectorAll('section > label:first-child > input').forEach(e=>e.click());const records=document.querySelectorAll('[data-id]');if(records.length>1)records[records.length-1].click();const n=document.querySelectorAll('[data-id]:checked').length;document.querySelector('#generate').click();return n;})()");
        if (selected !== Math.max(1, sessions.length - 1)) throw Error('Date/session selection failed');
        let done = false;
        for (let n = 0; n < 600; n++) {
          done = await win.webContents.executeJavaScript("document.querySelector('#status').textContent.includes('已生成：')");
          if (done) break;
          await new Promise(r => setTimeout(r, 50));
        }
        if (!done) throw Error('Generation failed');
        while (await win.webContents.executeJavaScript("document.querySelector('#generate').disabled")) await new Promise(r => setTimeout(r, 50));
        if (fs.readdirSync(output).filter(f => f.endsWith('.yylogs')).length !== selected) throw Error('Wrong generated count');
        if (process.env.YYSLS_UPLOAD_TEST_ORIGIN) {
          await win.webContents.executeJavaScript("document.querySelector('#username').value='qa_gui';document.querySelector('#password').value='synthetic-gui-password';document.querySelector('#login').click();");
          for (let n = 0; n < 200 && !(await win.webContents.executeJavaScript("document.querySelector('#account').textContent.startsWith('已登录：')")); n++) await new Promise(r => setTimeout(r, 50));
          for (let n = 0; n < 200 && (await win.webContents.executeJavaScript("document.querySelector('#upload').disabled")); n++) await new Promise(r => setTimeout(r, 50));
          if (await win.webContents.executeJavaScript("document.querySelector('#upload').disabled")) throw Error('Login or generated package selection failed');
          await win.webContents.executeJavaScript("document.querySelector('#upload').click();window.scrollTo(0,0);");
          for (let n = 0; n < 600 && !(await win.webContents.executeJavaScript("document.querySelector('#upload-status').textContent.includes('报告编号：') && !document.querySelector('#packages').disabled")); n++) await new Promise(r => setTimeout(r, 50));
          if (!(await win.webContents.executeJavaScript("document.querySelector('#upload-status').textContent.includes('报告编号：') && !document.querySelector('#packages').disabled"))) throw Error('GUI upload failed');
          await win.webContents.executeJavaScript("document.querySelector('#upload-status').scrollIntoView();");
        }
        await win.webContents.executeJavaScript('window.scrollTo(0,0)');
        await new Promise(r => setTimeout(r, 300));
        fs.writeFileSync(path.join(output, 'generator.png'), (await win.webContents.capturePage()).toPNG());
        console.log(JSON.stringify({ passed: true, hidden: !win.isVisible(), selected }));
        app.exit(0);
      } catch (e) {
        console.error(e);
        app.exit(1);
      }
    });
  }

  if (verify049) {
    win.webContents.once('did-finish-load', async () => {
      try {
        for (let n = 0; n < 100 && !(await win.webContents.executeJavaScript("document.querySelector('[data-id]')!==null")); n++) await new Promise(r => setTimeout(r, 50));
        await new Promise(r => setTimeout(r, 200));
        // Expand first session's fight list, select first fight only, enable localPreparse
        await win.webContents.executeJavaScript("document.querySelector('.fight-toggle').click()");
        for (let n = 0; n < 100 && !(await win.webContents.executeJavaScript("document.querySelectorAll('[data-battle-path]').length > 0")); n++) await new Promise(r => setTimeout(r, 50));
        const fightTotal = await win.webContents.executeJavaScript("(()=>{const boxes=[...document.querySelectorAll('[data-battle-path]')];boxes.slice(1).forEach(b=>{if(b.checked)b.click();});const lp=document.querySelector('#local-preparse');if(!lp.checked)lp.click();return boxes.length;})()");
        fs.writeFileSync(path.join(output, 'uploader-049-fights.png'), (await win.webContents.capturePage()).toPNG());
        await win.webContents.executeJavaScript("document.querySelector('#generate').click()");
        for (let n = 0; n < 600 && !(await win.webContents.executeJavaScript("document.querySelector('#status').textContent.includes('已生成：') && !document.querySelector('#generate').disabled")); n++) await new Promise(r => setTimeout(r, 50));
        if (!(await win.webContents.executeJavaScript("document.querySelector('#status').textContent.includes('已生成：')"))) throw Error('0.4.9 pre-parsed generation failed');
        if (process.env.YYSLS_UPLOAD_TEST_ORIGIN) {
          await win.webContents.executeJavaScript("(()=>{const ac=document.querySelector('#auto-clean-packages');if(!ac.checked)ac.click();document.querySelector('#username').value='qa_gui';document.querySelector('#password').value='synthetic-gui-password';document.querySelector('#login').click();})()");
          for (let n = 0; n < 200 && !(await win.webContents.executeJavaScript("document.querySelector('#account').textContent.startsWith('已登录：') && !document.querySelector('#upload').disabled")); n++) await new Promise(r => setTimeout(r, 50));
          await win.webContents.executeJavaScript("document.querySelector('#upload').click()");
          for (let n = 0; n < 600 && !(await win.webContents.executeJavaScript("document.querySelector('#upload-status').textContent.includes('报告编号：') && !document.querySelector('#packages').disabled")); n++) await new Promise(r => setTimeout(r, 50));
          if (!(await win.webContents.executeJavaScript("document.querySelector('#upload-status').textContent.includes('报告编号：')"))) throw Error('0.4.9 GUI upload failed');
        }
        await new Promise(r => setTimeout(r, 250));
        fs.writeFileSync(path.join(output, 'uploader-049-complete.png'), (await win.webContents.capturePage()).toPNG());
        const leftPackages = fs.readdirSync(output).filter(f => f.endsWith('.yylogs'));
        console.log(JSON.stringify({ passed: true, hidden: !win.isVisible(), fightTotal, autoCleanedRemainingPackages: leftPackages.length }));
        app.exit(0);
      } catch (e) {
        console.error(e);
        app.exit(1);
      }
    });
  }

  if (verifyAutoUpdaterGui) {
    win.webContents.once('did-finish-load', async () => {
      try {
        for (let n = 0; n < 100 && !(await win.webContents.executeJavaScript("document.querySelector('#check-update')!==null")); n++) await new Promise(r => setTimeout(r, 50));
        await win.webContents.executeJavaScript("document.querySelector('#check-update').click()");
        for (let n = 0; n < 200 && (await win.webContents.executeJavaScript("document.querySelector('#update-banner').hidden")); n++) await new Promise(r => setTimeout(r, 50));
        const bannerInfo = await win.webContents.executeJavaScript("({bannerHidden:document.querySelector('#update-banner').hidden,title:document.querySelector('#update-banner-title').textContent,desc:document.querySelector('#update-banner-desc').textContent,versionBadge:document.querySelector('#app-version').textContent})");
        if (bannerInfo.bannerHidden || !bannerInfo.title.includes('发现新版本')) throw Error('Auto-updater banner did not appear');
        await new Promise(r => setTimeout(r, 200));
        fs.writeFileSync(path.join(output, 'uploader-050-update-banner.png'), (await win.webContents.capturePage()).toPNG());
        console.log(JSON.stringify({ passed: true, hidden: !win.isVisible(), ...bannerInfo }));
        app.exit(0);
      } catch (e) {
        console.error(e);
        app.exit(1);
      }
    });
  }
});
app.on('window-all-closed', () => app.quit());

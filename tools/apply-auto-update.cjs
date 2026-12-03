'use strict';
// Detached post-exit incremental update applier with UAC fallback and clean relaunch.
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const {
  getActiveProcesses,
  applyVerifiedStageSync,
} = require('./auto-updater.cjs');

const jobFile = path.resolve(process.argv[2]);
const elevatedAttempt = process.argv.includes('--elevated');
const wait = ms => new Promise(r => setTimeout(r, ms));

function isAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

(async () => {
  const job = JSON.parse(fs.readFileSync(jobFile, 'utf8'));
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    const explicitAlive = (job.waitPids || []).some(isAlive);
    const active = getActiveProcesses(job.updatesRoot, job.dataRoot, [process.pid]);
    if (!explicitAlive && active.pids.length === 0) break;
    await wait(150);
  }

  const pendingFile = path.join(job.updatesRoot, 'pending-ready.json');
  if (fs.existsSync(pendingFile)) {
    const pending = JSON.parse(fs.readFileSync(pendingFile, 'utf8'));
    try {
      applyVerifiedStageSync({
        productDir: job.productDir,
        updatesRoot: job.updatesRoot,
        pending,
        customChannelFile: job.customChannelFile || null,
      });
    } catch (err) {
      if (!elevatedAttempt && (err.code === 'EACCES' || err.code === 'EPERM')) {
        const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
        const q = s => "'" + String(s).replace(/'/g, "''") + "'";
        const cmd = `$env:ELECTRON_RUN_AS_NODE='1'; $p=Start-Process -FilePath ${q(process.execPath)} -ArgumentList @(${q(__filename)},${q(jobFile)},'--elevated','--no-relaunch') -Verb RunAs -WindowStyle Hidden -Wait -PassThru; exit $p.ExitCode`;
        spawnSync(ps, ['-NoProfile', '-NonInteractive', '-Command', cmd], { windowsHide: true, timeout: 60000 });
      } else {
        fs.writeFileSync(path.join(job.updatesRoot, 'last-apply-error.json'), JSON.stringify({
          at: new Date().toISOString(),
          error: err.message,
          code: err.code || null,
        }, null, 2));
      }
    }
  }

  if (!process.argv.includes('--no-relaunch') && job.relaunchExe && fs.existsSync(job.relaunchExe)) {
    const env = { ...process.env, YYSLS_BOOT_UPDATED: '1' };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(job.relaunchExe, job.relaunchArgs || [], {
      cwd: path.dirname(job.relaunchExe),
      env,
      detached: true,
      windowsHide: false,
      stdio: 'ignore',
    });
    child.unref();
  }

  // Self-clean runner directory best-effort after short delay
  try {
    fs.rmSync(path.dirname(jobFile), { recursive: true, force: true });
  } catch {}
})().catch(() => {
  process.exitCode = 1;
});

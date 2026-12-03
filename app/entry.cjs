'use strict';
// Select before loading collector lifecycle: packaging never starts capture.
const path = require('node:path');
const exeBase = path.basename(process.execPath);
const isUploader = process.argv.includes('--generate-yylogs') || ['生成 yylogs.exe', 'yylogs上传器.exe'].includes(exeBase);
const isAutomatedVerify = process.argv.some(a => a.startsWith('--verify-') && !a.startsWith('--verify-auto-updater')) ||
  process.argv.includes('--replay') || process.argv.includes('--live-file');

if (!isAutomatedVerify) {
  try {
    const { tryApplyPendingUpdateOnBoot } = require('../modules/updater/auto-updater.cjs');
    const bootRes = tryApplyPendingUpdateOnBoot({
      role: isUploader ? 'uploader' : 'collector',
      customChannelFile: process.env.YYSLS_UPDATE_TEST_CHANNEL || null,
    });
    if (bootRes.applied && bootRes.respawned) {
      require('electron').app.exit(0);
      return;
    }
  } catch {}
}

if (isUploader) require('../package-generator/main.cjs');
else require('./main.cjs');

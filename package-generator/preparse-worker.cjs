'use strict';
const { exportSessionPackage, exportFilteredPackageFile } = require('../modules/storage/battle-selection.cjs');
const { createParsedSessionPackage, createParsedFromPackageFile } = require('../modules/parsing/local-report-preparser.cjs');

process.on('message', async msg => {
  try {
    const onProgress = p => { try { process.send?.({ type: 'progress', ...p }); } catch {} };
    let result;
    if (msg.op === 'session-raw') {
      result = await exportSessionPackage(msg.session, msg.destination, { selectedPaths: msg.selectedPaths || null, recoverTail: true, onProgress });
    } else if (msg.op === 'session-parsed') {
      result = await createParsedSessionPackage(msg.session, msg.destination, { selectedPaths: msg.selectedPaths || null, recoverTail: true, onProgress });
    } else if (msg.op === 'package-filter') {
      result = await exportFilteredPackageFile(msg.sourceFile, msg.destination, { selectedPaths: msg.selectedPaths || null, onProgress });
    } else if (msg.op === 'package-parsed') {
      result = await createParsedFromPackageFile(msg.sourceFile, msg.destination, { selectedPaths: msg.selectedPaths || null, onProgress });
    } else {
      throw Error('Unknown worker operation: ' + msg.op);
    }
    const { manifest, ...summary } = result;
    process.send?.({ type: 'done', ok: true, value: summary });
    process.exit(0);
  } catch (err) {
    process.send?.({ type: 'done', ok: false, error: err?.message || String(err) });
    process.exit(1);
  }
});

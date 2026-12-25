'use strict';
const versions = require('../modules/domain/rdps-versions.cjs');
const legacy = versions.forGameData();
function simpleHitCredit(input) {
  return versions.forGameData(input.gameData).simpleHitCredit(input);
}
class SimpleRdpsStream {
  constructor(source) {
    const { SimpleRdpsStream: Stream } = versions.forGameData(source?.gameData);
    return new Stream(source);
  }
  static [Symbol.hasInstance](obj) {
    return obj instanceof legacy.SimpleRdpsStream || obj instanceof require('../modules/rdps-20261225/combat-attribution.cjs').SimpleRdpsStream;
  }
}
module.exports = {POLICY:legacy.POLICY,policySha256:legacy.policySha256,simpleHitCredit,SimpleRdpsStream,...versions};

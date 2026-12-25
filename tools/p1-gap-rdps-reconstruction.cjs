'use strict';
// Stable compatibility entry; implementation belongs to the domain/module layer.
module.exports=require('../modules/domain/gap-reconstruction.cjs');

const legacy=module.exports,{isCurrent}=require('../modules/domain/rdps-versions.cjs');
const gapFor=data=>isCurrent(data)?require('../modules/rdps-20261225/gap-reconstruction.cjs'):legacy;
module.exports={...legacy,reconstructGapJump:(w,c)=>gapFor(w.jump?.gameData).reconstructGapJump(w,c),
 reconstructGapSecond:(s,intervals,c)=>gapFor(s.gameData??c?.gameData).reconstructGapSecond(s,intervals,c)};

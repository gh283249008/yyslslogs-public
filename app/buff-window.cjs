'use strict';

// Sizes are in screen DIPs. Only an actual drag changes the saved anchor.
// Expanding the editor or adding rows near a screen edge is temporary.
const width = 336, rowHeight = 46, gap = 4, toolbarAndFrame = 40;
function monitorBounds(anchor, area, count = 0, editing = false, locked = false) {
  const chrome = locked ? 0 : toolbarAndFrame;
  const perColumn = Math.max(1, Math.floor((area.height - chrome + gap) / (rowHeight + gap)));
  const items = Math.max(1, count);
  const columns = Math.max(1, Math.min(Math.ceil(items / perColumn),
    Math.floor((area.width + gap) / (width + gap))));
  const rows = Math.ceil(items / columns);
  const editor = editing && !locked;
  const w = Math.min(area.width, editor ? 448 : columns * (width + gap) - gap);
  const h = Math.min(area.height, editor ? 336 : chrome + rows * (rowHeight + gap) - gap);
  return {
    x: Math.max(area.x, Math.min(anchor.x, area.x + area.width - w)),
    y: Math.max(area.y, Math.min(anchor.y, area.y + area.height - h)),
    width: w, height: h
  };
}

module.exports = {monitorBounds};

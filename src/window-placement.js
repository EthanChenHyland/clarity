// The desktop position of the 700px main surface is persisted independently
// of the transparent canvas Electron reserves on either side for history.
const MAIN_WIDTH = 700;
const HISTORY_PADDING = 215;

function fitCoordinate(position, origin, span, size) {
  if (size > span) return Math.round(origin + (span - size) / 2);
  return Math.round(Math.max(origin, Math.min(position, origin + span - size)));
}

function restoreWindowBounds(screen, { windowX, windowY }) {
  const hasPosition = Number.isFinite(windowX) && Number.isFinite(windowY);
  const display = hasPosition
    ? screen.getDisplayNearestPoint({ x: Math.round(windowX + MAIN_WIDTH / 2), y: Math.round(windowY + 20) })
    : screen.getPrimaryDisplay();
  const area = display.workArea;
  const height = Math.min(820, area.height);
  const mainX = hasPosition ? windowX : area.x + (area.width - MAIN_WIDTH) / 2;
  return {
    x: fitCoordinate(mainX, area.x, area.width, MAIN_WIDTH) - HISTORY_PADDING,
    y: fitCoordinate(hasPosition ? windowY : area.y + 6, area.y, area.height, height),
    width: MAIN_WIDTH + HISTORY_PADDING * 2,
    height
  };
}

function positionToSave(bounds) {
  return { windowX: Math.round(bounds.x + (bounds.width - MAIN_WIDTH) / 2), windowY: bounds.y };
}

module.exports = { fitCoordinate, restoreWindowBounds, positionToSave };

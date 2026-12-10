const test = require('node:test');
const assert = require('node:assert/strict');
const { restoreWindowBounds, positionToSave, fitCoordinate } = require('../src/window-placement');

const laptop = { workArea: { x: 0, y: 32, width: 1440, height: 868 } };
const external = { workArea: { x: -1600, y: -100, width: 1600, height: 980 } };
const screen = {
  getPrimaryDisplay: () => laptop,
  getDisplayNearestPoint: point => point.x < 0 ? external : laptop
};

test('restoring from a disconnected monitor brings the main panel and toolbar back on screen', () => {
  const bounds = restoreWindowBounds(screen, { windowX: 2200, windowY: 1100 });
  assert.deepEqual(positionToSave(bounds), { windowX: 740, windowY: 80 });
  assert.equal(bounds.y + bounds.height, 900);
});

test('valid positions on left-hand displays round-trip, including after a resize', () => {
  const saved = positionToSave({ x: -1200, y: -50, width: 1300, height: 600 });
  assert.equal(saved.windowX, -900);
  assert.deepEqual(positionToSave(restoreWindowBounds(screen, saved)), saved);
});

test('missing or invalid saved coordinates use the primary display', () => {
  for (const invalid of [null, undefined, Infinity, '250', NaN]) {
    const bounds = restoreWindowBounds(screen, { windowX: invalid, windowY: 140 });
    assert.deepEqual(positionToSave(bounds), { windowX: 370, windowY: 38 });
  }
});

test('small displays center oversized content and keep permission windows inside both horizontal edges', () => {
  const tiny = { workArea: { x: 100, y: 0, width: 500, height: 600 } };
  const bounds = restoreWindowBounds({ getPrimaryDisplay: () => tiny }, {});
  assert.equal(bounds.x + bounds.width / 2, 350);
  assert.equal(bounds.y, 0);
  assert.equal(bounds.height, 600);
  assert.equal(fitCoordinate(-50, 0, 1440, 520), 0);
  assert.equal(fitCoordinate(1300, 0, 1440, 520), 920);
});

// Full-resolution screenshot via desktopCapturer (main process). The main
// process checks macOS Screen & System Audio Recording permission before this
// function is called, so capture itself never becomes an accidental permission
// prompt path.
const { desktopCapturer, screen } = require('electron');
const { screenshotThumbnailSize, encodeScreenshotDataUrl } = require('./screen-sizing');

async function captureScreenshot(preferredDisplayId = null) {
  const displays = screen.getAllDisplays();
  const preferred = displays.find((display) => String(display.id) === String(preferredDisplayId));
  const target = preferred || screen.getPrimaryDisplay();
  const thumbnailSize = screenshotThumbnailSize(target);
  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize
  });
  if (!sources.length) return null;
  const src = sources.find((s) => String(s.display_id) === String(target.id)) || sources[0];
  const img = src.thumbnail;
  if (!img || img.isEmpty()) return null;
  // JPEG (data:image/jpeg;base64,...) is several times smaller than PNG for
  // real screens, so the upload that gates the first model token is shorter.
  return encodeScreenshotDataUrl(img);
}

module.exports = { captureScreenshot };

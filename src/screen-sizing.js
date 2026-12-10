const DEFAULT_MAX_SCREEN_EDGE = 2048;

// JPEG quality for screenshot uploads. Measured on 2048px Retina-style
// captures: q85 keeps 12px code and UI text legible (also on simulated 1x
// displays) while cutting payloads ~3.4x (text docs) to ~7x (photos/gradients)
// versus PNG, and encodes in ~10ms instead of ~70-340ms for PNG.
const DEFAULT_SCREENSHOT_JPEG_QUALITY = 85;

// Below this JPEG size the upload cost is negligible either way, and flat
// screens (mostly solid UI) can compress smaller as PNG, so it is worth paying
// for a PNG encode to compare. Above it, PNG is effectively never smaller and
// encoding it would only add latency.
const PNG_COMPARE_MAX_JPEG_BYTES = 128 * 1024;

function screenshotThumbnailSize(display, maxEdge = DEFAULT_MAX_SCREEN_EDGE) {
  const width = Math.max(1, Number(display?.size?.width) || 1);
  const height = Math.max(1, Number(display?.size?.height) || 1);
  const scaleFactor = Math.max(1, Number(display?.scaleFactor) || 1);
  const physicalWidth = width * scaleFactor;
  const physicalHeight = height * scaleFactor;
  const longest = Math.max(physicalWidth, physicalHeight);
  const scale = Math.min(1, maxEdge / longest);
  return {
    width: Math.max(1, Math.round(physicalWidth * scale)),
    height: Math.max(1, Math.round(physicalHeight * scale)),
  };
}

function pngDataUrl(img) {
  if (typeof img.toDataURL === 'function') return img.toDataURL();
  return `data:image/png;base64,${img.toPNG().toString('base64')}`;
}

// Encode an Electron NativeImage (or any object with toJPEG/toPNG) as the
// smallest practical data URL for model upload. Prefers JPEG; falls back to
// PNG when JPEG encoding is unavailable/fails, or when the image is small and
// flat enough that PNG is actually smaller.
function encodeScreenshotDataUrl(img, {
  quality = DEFAULT_SCREENSHOT_JPEG_QUALITY,
  pngCompareMaxJpegBytes = PNG_COMPARE_MAX_JPEG_BYTES,
} = {}) {
  let jpeg = null;
  try {
    if (typeof img.toJPEG === 'function') jpeg = img.toJPEG(quality);
  } catch {
    jpeg = null;
  }
  if (!jpeg || !jpeg.length) return pngDataUrl(img);
  if (jpeg.length <= pngCompareMaxJpegBytes && typeof img.toPNG === 'function') {
    const png = img.toPNG();
    if (png && png.length && png.length <= jpeg.length) {
      return `data:image/png;base64,${png.toString('base64')}`;
    }
  }
  return `data:image/jpeg;base64,${jpeg.toString('base64')}`;
}

module.exports = {
  DEFAULT_MAX_SCREEN_EDGE,
  DEFAULT_SCREENSHOT_JPEG_QUALITY,
  PNG_COMPARE_MAX_JPEG_BYTES,
  screenshotThumbnailSize,
  encodeScreenshotDataUrl,
};

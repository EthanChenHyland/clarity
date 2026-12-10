const test = require('node:test');
const assert = require('node:assert/strict');
const { screenshotThumbnailSize } = require('../src/screen-sizing');

test('caps Retina screenshots while preserving aspect ratio', () => {
  const size = screenshotThumbnailSize({
    size: { width: 1512, height: 982 },
    scaleFactor: 2,
  });
  assert.deepEqual(size, { width: 2048, height: 1330 });
});

test('does not upscale displays already below the screenshot cap', () => {
  assert.deepEqual(
    screenshotThumbnailSize({ size: { width: 1920, height: 1080 }, scaleFactor: 1 }),
    { width: 1920, height: 1080 }
  );
});

const { encodeScreenshotDataUrl, DEFAULT_SCREENSHOT_JPEG_QUALITY } = require('../src/screen-sizing');

function stubImage({ jpegBytes, pngBytes, jpegThrows = false, noJpeg = false } = {}) {
  const calls = { jpeg: [], png: 0, dataUrl: 0 };
  const img = {
    toPNG() { calls.png += 1; return Buffer.alloc(pngBytes, 0x50); },
    toDataURL() { calls.dataUrl += 1; return `data:image/png;base64,${Buffer.alloc(pngBytes, 0x50).toString('base64')}`; },
  };
  if (!noJpeg) {
    img.toJPEG = (quality) => {
      calls.jpeg.push(quality);
      if (jpegThrows) throw new Error('encoder failed');
      return Buffer.alloc(jpegBytes, 0x4a);
    };
  }
  return { img, calls };
}

function decode(dataUrl) {
  const m = /^data:(image\/[a-z]+);base64,(.*)$/s.exec(dataUrl);
  assert.ok(m, `not a base64 image data URL: ${dataUrl.slice(0, 40)}`);
  return { mime: m[1], bytes: Buffer.from(m[2], 'base64') };
}

test('encodes large screenshots as JPEG at the default quality without paying for PNG', () => {
  const { img, calls } = stubImage({ jpegBytes: 300 * 1024, pngBytes: 1200 * 1024 });
  const { mime, bytes } = decode(encodeScreenshotDataUrl(img));
  assert.equal(mime, 'image/jpeg');
  assert.equal(bytes.length, 300 * 1024);
  assert.ok(bytes.every((b) => b === 0x4a));
  assert.deepEqual(calls.jpeg, [DEFAULT_SCREENSHOT_JPEG_QUALITY]);
  assert.equal(calls.png + calls.dataUrl, 0);
});

test('honours an explicit JPEG quality', () => {
  const { img, calls } = stubImage({ jpegBytes: 300 * 1024, pngBytes: 1200 * 1024 });
  assert.equal(decode(encodeScreenshotDataUrl(img, { quality: 90 })).mime, 'image/jpeg');
  assert.deepEqual(calls.jpeg, [90]);
});

test('keeps JPEG for small images when it is still smaller than PNG', () => {
  const { img, calls } = stubImage({ jpegBytes: 20 * 1024, pngBytes: 60 * 1024 });
  assert.equal(decode(encodeScreenshotDataUrl(img)).mime, 'image/jpeg');
  assert.equal(calls.png, 1);
});

test('falls back to PNG for small flat screens where PNG is smaller', () => {
  const { img } = stubImage({ jpegBytes: 16 * 1024, pngBytes: 10 * 1024 });
  const { mime, bytes } = decode(encodeScreenshotDataUrl(img));
  assert.equal(mime, 'image/png');
  assert.equal(bytes.length, 10 * 1024);
});

test('falls back to PNG when JPEG encoding throws, is empty, or is unavailable', () => {
  for (const opts of [{ jpegThrows: true }, { jpegBytes: 0 }, { noJpeg: true }]) {
    const { img } = stubImage({ jpegBytes: 1, pngBytes: 4096, ...opts });
    const { mime, bytes } = decode(encodeScreenshotDataUrl(img));
    assert.equal(mime, 'image/png', JSON.stringify(opts));
    assert.equal(bytes.length, 4096);
  }
});

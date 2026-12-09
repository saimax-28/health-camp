import test from 'node:test';
import assert from 'node:assert/strict';
import qrcode from 'qrcode-generator';
import jsQR from 'jsqr';

function renderAndDecodeQr(payload: string): string | null {
  const qr = qrcode(0, 'M');
  qr.addData(payload);
  qr.make();
  const count = qr.getModuleCount();
  const quiet = 4;
  const scale = 4;
  const side = (count + quiet * 2) * scale;
  const data = new Uint8ClampedArray(side * side * 4);

  for (let y = 0; y < side; y++) {
    const modR = Math.floor(y / scale) - quiet;
    for (let x = 0; x < side; x++) {
      const modC = Math.floor(x / scale) - quiet;
      const dark =
        modR >= 0 && modR < count && modC >= 0 && modC < count && qr.isDark(modR, modC);
      const val = dark ? 15 : 255;
      const idx = (y * side + x) * 4;
      data[idx] = val;
      data[idx + 1] = val;
      data[idx + 2] = val;
      data[idx + 3] = 255;
    }
  }

  const decoded = jsQR(data, side, side);
  return decoded ? decoded.data : null;
}

test('offline QR encoder produces standard scannable URLs for Patient Portal & Token links', () => {
  const urls = [
    'http://localhost:3000/patient.html',
    'http://localhost:3000/patient.html?token=C-101',
    'http://localhost:3000/patient.html?cp=cp_north',
  ];

  for (const url of urls) {
    assert.equal(renderAndDecodeQr(url), url);
  }
});

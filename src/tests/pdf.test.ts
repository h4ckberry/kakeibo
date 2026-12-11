import { describe, expect, test } from 'bun:test';
import { PDFDocument } from 'pdf-lib';
import {
  extractPdfPageImages,
  isPdf,
  toReceiptPageImages,
  UnsupportedPdfError,
} from '../services/pdf';

/**
 * Minimal JPEG (SOI + SOF0 + EOI). pdf-lib only reads the header to embed it,
 * and the width byte makes each fixture distinguishable.
 */
function fakeJpeg(width: number): Uint8Array {
  // biome-ignore format: keep the JPEG segments readable
  return new Uint8Array([
    0xff, 0xd8, // SOI
    0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x01, 0x00, width, 0x03, // SOF0 header
    0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, // components
    0xff, 0xd9, // EOI
  ]);
}

async function buildScannedPdf(jpegs: Uint8Array[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  for (const jpeg of jpegs) {
    const image = await doc.embedJpg(jpeg);
    const page = doc.addPage([200, 400]);
    page.drawImage(image, { x: 0, y: 0, width: 200, height: 400 });
  }
  return doc.save();
}

describe('isPdf', () => {
  test('detects the PDF magic header', async () => {
    expect(isPdf(await buildScannedPdf([fakeJpeg(1)]))).toBe(true);
    expect(isPdf(fakeJpeg(1))).toBe(false);
    expect(isPdf(new Uint8Array())).toBe(false);
  });
});

describe('extractPdfPageImages', () => {
  test('returns the embedded JPEG of each page in page order', async () => {
    const jpegs = [fakeJpeg(1), fakeJpeg(2), fakeJpeg(3)];
    const pages = await extractPdfPageImages(await buildScannedPdf(jpegs));

    expect(pages).toHaveLength(3);
    pages.forEach((page, index) => {
      expect(Array.from(page)).toEqual(Array.from(jpegs[index] ?? []));
    });
  });

  test('fails with the page number when a page has no image', async () => {
    const doc = await PDFDocument.load(await buildScannedPdf([fakeJpeg(1)]));
    doc.addPage();
    const pdf = await doc.save();

    expect(extractPdfPageImages(pdf)).rejects.toThrow(
      new UnsupportedPdfError('Page 2 has no embedded JPEG image.'),
    );
  });

  test('rejects data that is not a valid PDF', async () => {
    expect(
      extractPdfPageImages(new TextEncoder().encode('%PDF-broken')),
    ).rejects.toBeInstanceOf(UnsupportedPdfError);
  });
});

describe('toReceiptPageImages', () => {
  test('passes images through unchanged', async () => {
    const jpeg = Buffer.from(fakeJpeg(1));
    expect(await toReceiptPageImages(jpeg)).toEqual([jpeg]);
  });

  test('splits a PDF into page images', async () => {
    const pdf = Buffer.from(await buildScannedPdf([fakeJpeg(1), fakeJpeg(2)]));
    expect(await toReceiptPageImages(pdf)).toHaveLength(2);
  });
});

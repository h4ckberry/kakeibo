import type { PDFObject } from 'pdf-lib';
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFRawStream,
  PDFRef,
} from 'pdf-lib';

const PDF_MAGIC = '%PDF-';
const MAX_XOBJECT_DEPTH = 3;

const XOBJECT = PDFName.of('XObject');
const SUBTYPE = PDFName.of('Subtype');
const IMAGE = PDFName.of('Image');
const FORM = PDFName.of('Form');
const FILTER = PDFName.of('Filter');
const RESOURCES = PDFName.of('Resources');
const DCT_DECODE = PDFName.of('DCTDecode');

export class UnsupportedPdfError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'UnsupportedPdfError';
  }
}

export function isPdf(buffer: Uint8Array): boolean {
  return (
    buffer.length >= PDF_MAGIC.length &&
    Buffer.from(buffer.subarray(0, PDF_MAGIC.length)).toString('latin1') ===
      PDF_MAGIC
  );
}

function isJpegFilter(filter: PDFObject | undefined): boolean {
  if (filter === DCT_DECODE) {
    return true;
  }

  if (filter instanceof PDFArray) {
    const filters = filter.asArray();
    return filters.length === 1 && filters[0] === DCT_DECODE;
  }

  return false;
}

function collectJpegImages(
  doc: PDFDocument,
  resources: PDFDict | undefined,
  depth: number,
): Uint8Array[] {
  const xObjects = resources?.lookupMaybe(XOBJECT, PDFDict);
  if (!xObjects || depth > MAX_XOBJECT_DEPTH) {
    return [];
  }

  return xObjects.entries().flatMap(([, value]) => {
    const stream = value instanceof PDFRef ? doc.context.lookup(value) : value;
    if (!(stream instanceof PDFRawStream)) {
      return [];
    }

    const subtype = stream.dict.get(SUBTYPE);
    if (subtype === IMAGE) {
      return isJpegFilter(stream.dict.get(FILTER)) ? [stream.contents] : [];
    }

    if (subtype === FORM) {
      return collectJpegImages(
        doc,
        stream.dict.lookupMaybe(RESOURCES, PDFDict),
        depth + 1,
      );
    }

    return [];
  });
}

/**
 * Extract one JPEG per page from a scanned PDF (e.g. iPhone "Scan Documents").
 * The embedded JPEG bytes are returned as-is, so no quality is lost.
 * When a page holds several images, the largest one is treated as the receipt.
 */
export async function extractPdfPageImages(
  pdfBuffer: Uint8Array,
): Promise<Buffer[]> {
  let doc: PDFDocument;
  try {
    doc = await PDFDocument.load(pdfBuffer, { updateMetadata: false });
  } catch (error) {
    throw new UnsupportedPdfError('Failed to parse PDF.', { cause: error });
  }

  const pages = doc.getPages();
  if (pages.length === 0) {
    throw new UnsupportedPdfError('PDF has no pages.');
  }

  return pages.map((page, index) => {
    const largest = collectJpegImages(doc, page.node.Resources(), 0).reduce<
      Uint8Array | undefined
    >(
      (current, image) =>
        !current || image.length > current.length ? image : current,
      undefined,
    );

    if (!largest) {
      throw new UnsupportedPdfError(
        `Page ${index + 1} has no embedded JPEG image.`,
      );
    }

    return Buffer.from(largest);
  });
}

/**
 * Normalize a downloaded receipt file into page images.
 * Images pass through unchanged; PDFs are split into one image per page.
 */
export async function toReceiptPageImages(
  fileBuffer: Buffer,
): Promise<Buffer[]> {
  return isPdf(fileBuffer) ? extractPdfPageImages(fileBuffer) : [fileBuffer];
}

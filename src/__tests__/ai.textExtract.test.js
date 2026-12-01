// Parses a REAL PDF end-to-end rather than mocking the parser.
//
// This exists because the first implementation pinned pdf-parse@1.1.1, whose
// bundled 2018-era pdf.js throws "bad XRef entry" on ordinary valid PDFs —
// so every single PDF upload failed in production while every test still
// passed, because nothing here ever actually parsed a PDF. Mocking the
// parser would reproduce exactly that blind spot, so this generates a
// genuine PDF with pdfkit (already a dependency, and the same library the
// app uses for consent/PAR-Q PDFs) and asserts the text comes back out.
//
// Requires NODE_OPTIONS=--experimental-vm-modules (set in package.json's test
// script): PDF.js loads its fallback worker through a dynamic import(), which
// Jest's VM refuses without that flag. Production runs under plain Node and
// is unaffected — this is purely a test-runner constraint.

const PDFDocument = require('pdfkit');
const { extractText, SUPPORTED_MIME_TYPES } = require('../lib/ai/textExtract');

// DOCX and XLSX are binary containers; the adapter's job is to hand the
// buffer to the parser and normalise what comes back. The parsers themselves
// are third-party and not what these tests pin.
jest.mock('mammoth', () => ({ extractRawText: jest.fn() }));
jest.mock('read-excel-file/node', () => jest.fn());

const mammoth = require('mammoth');
const readXlsxFile = require('read-excel-file/node');

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);

const SOP_TITLE = 'Gym Cleaning SOP';
const SOP_BODY =
  'All equipment must be wiped down after every session. ' +
  'Staff perform a full floor clean at close. ' +
  'Sanitiser stations are refilled twice daily.';

/** Builds a real, text-layer PDF in memory and resolves its Buffer. */
function makeTextPdf() {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument();
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    doc.fontSize(14).text(SOP_TITLE);
    doc.moveDown().fontSize(11).text(SOP_BODY);
    doc.end();
  });
}

describe('extractText', () => {
  it('declares the MIME types the upload route accepts', () => {
    expect(SUPPORTED_MIME_TYPES).toEqual(expect.arrayContaining(['application/pdf', 'text/plain', 'text/csv', DOCX, XLSX]));
  });

  it('extracts the text layer from a real PDF', async () => {
    const pdf = await makeTextPdf();
    const text = await extractText(pdf, 'application/pdf');
    expect(text).toContain(SOP_TITLE);
    expect(text).toContain('wiped down after every session');
    // The ingest pipeline rejects anything under 20 chars as "no text layer",
    // so a healthy parse must comfortably clear that bar.
    expect(text.length).toBeGreaterThan(20);
  }, 30000);

  it('reads plain text files as-is', async () => {
    const text = await extractText(Buffer.from('  Front desk opening checklist  ', 'utf8'), 'text/plain');
    expect(text).toBe('Front desk opening checklist');
  });

  it('reads CSV as text and strips a UTF-8 BOM', async () => {
    const text = await extractText(
      Buffer.from('\uFEFFExercise,Sets\nSquat,4\n', 'utf8'),
      'text/csv',
    );
    expect(text).toBe('Exercise,Sets\nSquat,4');
  });

  it('extracts the text layer from a DOCX', async () => {
    mammoth.extractRawText.mockResolvedValue({ value: '  Front desk opening checklist  ' });

    const text = await extractText(ZIP, DOCX);

    expect(text).toBe('Front desk opening checklist');
    expect(mammoth.extractRawText).toHaveBeenCalledWith({ buffer: ZIP });
  });

  it('flattens an XLSX workbook by row and cell', async () => {
    readXlsxFile.mockResolvedValue([
      ['Exercise', 'Sets', null],
      ['Squat', 4, true],
    ]);

    const text = await extractText(ZIP, XLSX);

    expect(text).toBe('Exercise\tSets\nSquat\t4\ttrue');
    expect(readXlsxFile).toHaveBeenCalledWith(ZIP);
  });

  it('throws a readable error when a DOCX or XLSX cannot be parsed', async () => {
    mammoth.extractRawText.mockRejectedValue(new Error('bad zip'));
    readXlsxFile.mockRejectedValue(new Error('bad workbook'));

    await expect(extractText(ZIP, DOCX)).rejects.toThrow(/Could not read this DOCX/);
    await expect(extractText(ZIP, XLSX)).rejects.toThrow(/Could not read this spreadsheet/);
  });

  it('throws a descriptive error for an unsupported type', async () => {
    await expect(extractText(Buffer.from('x'), 'application/msword'))
      .rejects.toThrow(/Unsupported file type/);
  });

  it('throws a readable error on a corrupted PDF rather than returning empty text', async () => {
    const notAPdf = Buffer.from('%PDF-1.4 this is not actually a pdf', 'utf8');
    await expect(extractText(notAPdf, 'application/pdf'))
      .rejects.toThrow(/Could not read this PDF/);
  }, 30000);
});

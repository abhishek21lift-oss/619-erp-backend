// A signature that passes the schema regex but is not a decodable PNG used to
// crash the process during PDF generation: pdfkit's png-js decodes the image
// asynchronously, so the zlib "incorrect data check" threw from a callback
// outside embedSignature's try/catch. It killed the API after the consent row
// was already marked completed, leaving pdf_url NULL forever.
//
// The generator now re-encodes through sharp first, so a corrupt image renders
// as the same visible placeholder as any other unrenderable signature.

let mockBuffer;

jest.mock('../lib/fileStorage', () => ({
  saveFile: jest.fn(async (_category, _filename, buffer) => {
    mockBuffer = buffer;
    return '/uploads/informed-consent/pdf/test.pdf';
  }),
}));

const { generateInformedConsentPdf } = require('../lib/informedConsentPdf');
const { extractText } = require('../lib/ai/textExtract');

// Reproduced the crash standalone before the fix (exit 3, "incorrect data check").
const CORRUPT_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zt9sAAAAASUVORK5CYII=';

const record = (over = {}) => ({
  id: 'ic1',
  version: 1,
  status: 'completed',
  full_name: 'Mina Rao',
  gender: 'female',
  mobile: '0400000000',
  acknowledgements: {},
  client_signature: CORRUPT_PNG,
  trainer_signature: CORRUPT_PNG,
  ...over,
});

describe('informed consent PDF signatures', () => {
  test('an undecodable PNG cannot kill the process and prints the placeholder', async () => {
    await generateInformedConsentPdf(record());
    const text = await extractText(mockBuffer, 'application/pdf');
    expect(text).toContain('signature image could not be rendered');
  }, 30000);
});

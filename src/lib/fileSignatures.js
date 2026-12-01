'use strict';

/**
 * What an uploaded file actually is, according to its bytes.
 *
 * Multer's `fileFilter` reads `file.mimetype`, and that value comes from the
 * `Content-Type` header of the multipart part — i.e. from the client. It is a
 * cheap first rejection and it is not evidence: a request can declare
 * `image/png` over arbitrary content. Every upload route in this codebase
 * already knew that and sniffed the leading bytes afterwards.
 *
 * The problem was that each one sniffed with its own private copy of the table,
 * and five copies of a security check drift. They had:
 *
 *   routes/profile.js                 jpg png gif webp   ← the correct one
 *   routes/upi-payments.js            jpg png pdf
 *   modules/pt-os/parq.routes.js      jpg png pdf
 *   modules/pt-os/informed-consent    jpg png pdf
 *   platform/super-admin/shared.js    jpg png webp       ← and this one was wrong
 *
 * ── The divergence ──────────────────────────────────────────────────────────
 *
 * WebP is a RIFF container, so its first four bytes are `RIFF` — which is also
 * the first four bytes of WAV and AVI. Identifying WebP needs the format word
 * at offset 8 as well. `profile.js` checked it. `super-admin/shared.js` did
 * not, so any RIFF file — a .wav, a .avi — passed as `image/webp` on the studio
 * logo upload and was stored and served under an image content type.
 *
 * That is not code execution: the object is served as `image/webp` from the
 * uploads path, so a browser refuses to render it rather than running it. It is
 * arbitrary binary accepted into storage and served as an image, which is worth
 * closing on its own and is exactly the failure mode that five copies produce.
 *
 * So there is now one table and one detector, and the per-route difference is
 * expressed as which formats that route ALLOWS rather than as a separate
 * implementation of what the formats are.
 */

/**
 * `magic` is matched at offset 0. `formatWord`, when present, is matched at its
 * own offset and must also match — a container's outer magic is not an
 * identification on its own.
 */
const SIGNATURES = Object.freeze({
  jpg: Object.freeze({
    mime: 'image/jpeg',
    ext: 'jpg',
    // Only the SOI marker and the first byte of the next segment are fixed; the
    // fourth byte varies by encoder (JFIF / Exif / raw), so it is not checked.
    magic: Object.freeze([0xff, 0xd8, 0xff]),
  }),
  png: Object.freeze({
    mime: 'image/png',
    ext: 'png',
    magic: Object.freeze([0x89, 0x50, 0x4e, 0x47]),
  }),
  gif: Object.freeze({
    mime: 'image/gif',
    ext: 'gif',
    magic: Object.freeze([0x47, 0x49, 0x46, 0x38]),
  }),
  webp: Object.freeze({
    mime: 'image/webp',
    ext: 'webp',
    magic: Object.freeze([0x52, 0x49, 0x46, 0x46]), // "RIFF"
    // "WEBP" at byte 8. Without this a .wav or .avi is indistinguishable.
    formatWord: Object.freeze({ offset: 8, bytes: Object.freeze([0x57, 0x45, 0x42, 0x50]) }),
  }),
  pdf: Object.freeze({
    mime: 'application/pdf',
    ext: 'pdf',
    magic: Object.freeze([0x25, 0x50, 0x44, 0x46]), // "%PDF"
  }),
  // DOCX and XLSX are both ZIP containers. The magic identifies the
  // container; the entry name identifies which OOXML format it is. Without
  // this, any ZIP — a backup, a photo album — would pass as a document.
  docx: Object.freeze({
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    ext: 'docx',
    magic: Object.freeze([0x50, 0x4b, 0x03, 0x04]), // "PK\x03\x04"
    contains: Object.freeze(['word/document.xml']),
  }),
  xlsx: Object.freeze({
    mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ext: 'xlsx',
    magic: Object.freeze([0x50, 0x4b, 0x03, 0x04]),
    contains: Object.freeze(['xl/workbook.xml']),
  }),
  mp4: Object.freeze({
    mime: 'video/mp4',
    ext: 'mp4',
    // ISO base media files put the box type at byte 4; the size before it
    // varies. The major brand at byte 8 is what separates video from HEIC.
    magicOffset: 4,
    magic: Object.freeze([0x66, 0x74, 0x79, 0x70]), // "ftyp"
    brands: Object.freeze([
      'isom', 'iso2', 'iso4', 'iso5', 'iso6', 'mp41', 'mp42', 'avc1',
      'M4V ', 'M4VH', 'M4VP', 'dash', 'mmp4', 'MSNV', 'NDAS', 'f4v ', 'F4V ',
    ]),
  }),
  mov: Object.freeze({
    mime: 'video/quicktime',
    ext: 'mov',
    magicOffset: 4,
    magic: Object.freeze([0x66, 0x74, 0x79, 0x70]), // "ftyp"
    brands: Object.freeze(['qt  ']),
  }),
});

/** The sets the routes actually use, named so a route declares intent. */
const PROFILE_IMAGES = Object.freeze([
  SIGNATURES.jpg, SIGNATURES.png, SIGNATURES.gif, SIGNATURES.webp,
]);

/** Knowledge-base documents: PDF, Word, Excel. Plain text is checked by decode. */
const KNOWLEDGE_DOCUMENTS = Object.freeze([SIGNATURES.pdf, SIGNATURES.docx, SIGNATURES.xlsx]);

/** Lift videos from a phone: MP4 (Android, most cameras) and MOV (iPhone). */
const FORM_VIDEOS = Object.freeze([SIGNATURES.mp4, SIGNATURES.mov]);

/** Logos: no GIF — an animated logo is not a product feature. */
const LOGO_IMAGES = Object.freeze([SIGNATURES.jpg, SIGNATURES.png, SIGNATURES.webp]);

/** Scans and attachments: a photo of a document, or the document. */
const DOCUMENTS = Object.freeze([SIGNATURES.jpg, SIGNATURES.png, SIGNATURES.pdf]);

function matches(buf, sig) {
  const at = sig.magicOffset || 0;
  if (!buf || buf.length < at + sig.magic.length) return false;
  for (let i = 0; i < sig.magic.length; i += 1) {
    if (buf[at + i] !== sig.magic[i]) return false;
  }
  // The fixed bytes say "a container"; the brand says which container. A
  // HEIC photo shares ftyp with MP4, so a bare ftyp match would accept it.
  if (sig.brands) {
    const brandAt = at + sig.magic.length;
    if (buf.length < brandAt + 4) return false;
    const brand = buf.toString('latin1', brandAt, brandAt + 4);
    if (!sig.brands.includes(brand)) return false;
  }
  if (sig.formatWord) {
    const { offset, bytes } = sig.formatWord;
    if (buf.length < offset + bytes.length) return false;
    for (let i = 0; i < bytes.length; i += 1) {
      if (buf[offset + i] !== bytes[i]) return false;
    }
  }
  // Container formats (OOXML) carry their identity as an entry name. The
  // central directory sits at the end, so the whole buffer is searched rather
  // than a fixed header window.
  if (sig.contains) {
    const hay = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
    for (const needle of sig.contains) {
      if (!hay.includes(needle)) return false;
    }
  }
  return true;
}

/**
 * Identify a buffer, restricted to `allowed`.
 *
 * @param {Buffer|Uint8Array} buf
 * @param {ReadonlyArray<object>} allowed  one of the sets above
 * @returns {{mime: string, ext: string}|null} null when the bytes match nothing
 *   allowed — which covers both "not a file we accept" and "not the file it
 *   claims to be", deliberately: the caller has no reason to tell a client
 *   which of those it was.
 */
function detectFileType(buf, allowed) {
  if (!Array.isArray(allowed) && !Object.isFrozen(allowed)) return null;
  for (const sig of allowed) {
    if (matches(buf, sig)) return { mime: sig.mime, ext: sig.ext };
  }
  return null;
}

module.exports = {
  SIGNATURES,
  PROFILE_IMAGES,
  LOGO_IMAGES,
  DOCUMENTS,
  KNOWLEDGE_DOCUMENTS,
  FORM_VIDEOS,
  detectFileType,
};

const { chunkText } = require('../lib/ai/chunk');

describe('chunkText', () => {
  it('returns no chunks for empty/whitespace-only text', () => {
    expect(chunkText('')).toEqual([]);
    expect(chunkText('   \n\n  ')).toEqual([]);
  });

  it('keeps a short document as a single chunk', () => {
    const chunks = chunkText('One short paragraph about gym safety.', { chunkSize: 500, overlap: 50 });
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toBe('One short paragraph about gym safety.');
  });

  it('never produces a chunk longer than chunkSize, even for an unbroken run of text', () => {
    const unbroken = 'X'.repeat(5000);
    const chunks = chunkText(unbroken, { chunkSize: 200, overlap: 40 });
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(200);
  });

  it('splits multi-sentence prose into multiple chunks once it exceeds chunkSize', () => {
    const sentences = Array.from({ length: 20 }, (_, i) => `This is sentence number ${i + 1} of a long SOP.`);
    const chunks = chunkText(sentences.join(' '), { chunkSize: 300, overlap: 60 });
    expect(chunks.length).toBeGreaterThan(1);
    // No chunk should exceed the requested size.
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(300);
  });

  it('carries an overlapping tail from one chunk into the next', () => {
    const sentences = Array.from({ length: 10 }, (_, i) => `Sentence ${i + 1} of the document is here.`);
    const chunks = chunkText(sentences.join(' '), { chunkSize: 120, overlap: 30 });
    expect(chunks.length).toBeGreaterThan(1);
    // The tail of chunk[0] should reappear at the start of chunk[1].
    const tail = chunks[0].slice(-20);
    expect(chunks[1]).toContain(tail.trim().split(' ').slice(-2).join(' '));
  });

  it('respects paragraph boundaries when paragraphs individually fit', () => {
    const text = 'Paragraph one is short.\n\nParagraph two is also short.';
    const chunks = chunkText(text, { chunkSize: 1000, overlap: 100 });
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toContain('Paragraph one is short.');
    expect(chunks[0]).toContain('Paragraph two is also short.');
  });

  it('starts every overlapped chunk at a word boundary, never mid-word', () => {
    // Twelve long sentences force the normal overlap path. A raw character
    // slice of the tail used to leave chunks starting "0_8 word0_9 …".
    const sentences = Array.from({ length: 12 }, (_, s) => {
      const tokens = Array.from({ length: 8 }, (_, i) => `word${s}_${i}`);
      return `${tokens.join(' ')}.`;
    });
    const chunks = chunkText(sentences.join(' '), { chunkSize: 120, overlap: 30 });

    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks.slice(1)) {
      expect(chunk).toMatch(/^word\d+_\d+/);
    }
  });

  it('keeps a section heading with the text it introduces', () => {
    // Reproduces the production "### 3.4 Super Advanced Template" cut: the
    // six-day split landed in a chunk that began "Advanced Template", so the
    // model read a Super Advanced schedule as the Advanced one.
    const filler = Array.from({ length: 18 }, (_, i) => `fill${i}`).join(' ');
    const heading = '### 3.4 Super Advanced Template **Objective:** Structure training for appropriately experienced clients using the supplied six-day split. **Trainer instructions:**';
    const next = "Verify the client's readiness for very heavy loading.";
    const chunks = chunkText(`${filler}\n\n${heading}\n\n${next}`, {
      chunkSize: 300, overlap: 60,
    });

    const scheduleChunks = chunks.filter((c) => c.includes('six-day split'));
    expect(scheduleChunks.length).toBeGreaterThan(0);
    for (const chunk of scheduleChunks) {
      expect(chunk).toContain('Super Advanced');
    }
    expect(chunks.some((c) => c.startsWith('Advanced Template'))).toBe(false);
  });
});

import { generateSlug } from './slug.util';

describe('generateSlug', () => {
  it('should produce an 11-character URL-safe code', () => {
    for (let i = 0; i < 200; i++) {
      expect(generateSlug()).toMatch(/^[A-Za-z0-9_-]{11}$/);
    }
  });

  it('should produce distinct values across calls', () => {
    const slugs = new Set(Array.from({ length: 1000 }, () => generateSlug()));

    expect(slugs.size).toBe(1000);
  });
});

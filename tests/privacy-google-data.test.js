import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';

const html = readFileSync(new URL('../src/privacy.html', import.meta.url), 'utf8');

describe('privacy policy: Google user data', () => {
  it('has a section with the five disclosures Google looks for', () => {
    expect(html).toContain('<h2>Google user data</h2>');
    for (const label of ['Data accessed', 'How it is used', 'Sharing, transfer and disclosure', 'Data protection', 'Retention and deletion']) {
      expect(html).toContain(`<h3>${label}</h3>`);
    }
    expect(html).toContain('https://www.googleapis.com/auth/youtube.readonly');
  });
});

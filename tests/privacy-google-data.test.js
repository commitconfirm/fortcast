import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';

const html = readFileSync(new URL('../src/privacy.html', import.meta.url), 'utf8');

describe('privacy policy: Google user data', () => {
  it('has a section with the five disclosures Google looks for', () => {
    expect(html).toContain('<h2>Google user data</h2>');
    for (const label of [
      'What Google data we access',
      'How we use Google data',
      'How we share Google data',
      'How we protect Google data',
      'How long we keep Google data, and how to delete it',
    ]) {
      expect(html).toContain(`<h3>${label}</h3>`);
    }
    expect(html).toContain('https://www.googleapis.com/auth/youtube.readonly');
    expect(html).toContain('https://developers.google.com/terms/api-services-user-data-policy');
    expect(html).toContain('Limited Use');
  });
});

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
  it('says that deleting data in Fortcast does not delete data on YouTube', () => {
    expect(html).toContain('does not affect data stored by YouTube');
    expect(html).toContain('use YouTube directly');
    expect(html).toContain('or an authorized client that supports YouTube data deletion');
    expect(html).toContain('href="/terms"');
  });
});

describe('terms of use', () => {
  const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
  const terms = read('../src/terms.html');
  it('links the YouTube Terms of Service and says users agree to be bound by them', () => {
    expect(terms).toContain('<title>Terms of Use — Fortcast</title>');
    expect(terms).toContain('href="https://www.youtube.com/t/terms"');
    expect(terms.replace(/\s+/g, ' ')).toContain("By using Fortcast's YouTube features, you agree to be bound by the");
    expect(terms).toContain('It does not delete or change anything stored by YouTube');
  });
  it('is a build input and every page links to it', () => {
    expect(read('../vite.config.js')).toContain('src/terms.html');
    for (const f of ['index', 'faq', 'setup', 'lineup', 'privacy', 'terms', '404']) {
      expect(read(`../src/${f}.html`)).toContain('href="/terms"');
    }
  });
});

describe('Spotify terms and disconnect instructions', () => {
  const terms = readFileSync(new URL('../src/terms.html', import.meta.url), 'utf8');
  const flat = (t) => t.replace(/\s+/g, ' ');
  const APPS = 'https://www.spotify.com/account/apps/';
  it('/terms has the Spotify section with the required clauses and the Apps page link', () => {
    expect(terms).toContain('id="spotify"');
    expect(flat(terms)).toContain('third-party beneficiary');
    expect(flat(terms)).toContain('makes no warranties or representations on behalf of Spotify');
    expect(terms).toContain(APPS);
  });
  it('/privacy links the Apps page and says Spotify artists are kept for at most 30 days', () => {
    expect(html).toContain(APPS);
    expect(flat(html)).toContain('stored only on your device, for at most 30 days after the import');
  });
});

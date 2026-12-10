// The attribution line is a licence obligation, and its links open third-party pages from a map
// that may be mid-route. Both properties are easy to lose in a later edit, so they are pinned:
// the credit still reads as the provider's name, and the link cannot reach back into this app.
import { describe, it, expect } from 'vitest';
import { SOURCE_CODE_URL, attributionPrefix, sourceCredit } from './attribution';

describe('sourceCredit', () => {
  const credit = sourceCredit('CyclOSM', 'https://www.cyclosm.org/legend.html', 'CyclOSM legend');

  it('renders the provider name as the link text', () => {
    // The credit must keep reading as the provider's name — adding "(key)" or "more info" to six
    // credits is what costs the map another wrapped line on a phone.
    expect(credit).toContain('>CyclOSM</a>');
    expect(credit).toContain('href="https://www.cyclosm.org/legend.html"');
  });

  it('opens in a new tab with the opener severed', () => {
    // Without target=_blank the tap tears down the map and its GPS watch; without noopener the
    // opened page can reach back through window.opener.
    expect(credit).toContain('target="_blank"');
    expect(credit).toContain('rel="noopener noreferrer"');
  });

  it('carries a title saying what is on the other end', () => {
    expect(credit).toContain('title="CyclOSM legend"');
  });
});

describe('attributionPrefix', () => {
  const leaflet = '<a href="https://leafletjs.com">Leaflet</a>';

  it('starts the line with the link to the project source', () => {
    // The prefix is the first thing Leaflet prints, so whatever it starts with starts the line.
    const prefix = attributionPrefix(leaflet);
    expect(prefix.startsWith(`<a href="${SOURCE_CODE_URL}"`)).toBe(true);
    expect(SOURCE_CODE_URL).toBe('https://github.com/jasoneplumb/webmap.dev/');
  });

  it('keeps the Leaflet credit after the source link', () => {
    const prefix = attributionPrefix(leaflet);
    expect(prefix.endsWith(leaflet)).toBe(true);
    expect(prefix.indexOf(SOURCE_CODE_URL)).toBeLessThan(prefix.indexOf('leafletjs.com'));
  });

  it('opens the source link in a new tab with the opener severed', () => {
    const prefix = attributionPrefix(leaflet);
    expect(prefix).toContain('target="_blank"');
    expect(prefix).toContain('rel="noopener noreferrer"');
  });

  it('is the source link alone when Leaflet has no prefix', () => {
    // setPrefix(false) and an empty string both mean "no prefix"; neither may leave a dangling
    // separator, and neither may drop the source link.
    for (const none of [false, '', undefined]) {
      const prefix = attributionPrefix(none);
      expect(prefix.startsWith(`<a href="${SOURCE_CODE_URL}"`)).toBe(true);
      expect(prefix.endsWith('</a>')).toBe(true);
      expect(prefix).not.toContain('aria-hidden');
    }
  });
});

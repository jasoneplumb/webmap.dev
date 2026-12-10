/**
 * Intent: Build the per-provider credits in the map's attribution line, each linking to that
 *   source's own documentation — the style's colour key where one is published — and the
 *   prefix that starts the line with a link to this project's source code
 * Context: Consumed by map.ts, which passes the result as each tile layer's `attribution`;
 *   Leaflet refcounts those strings by exact text, so each credit must be built once
 * Pattern: Pure string builder — no DOM, so the markup is unit-testable
 * Future: Credits are literals in map.ts; nothing user-supplied is interpolated, so this does no
 *   escaping. If a credit ever carries runtime data, escape it here (see html.ts).
 */

/**
 * One provider credit, with the provider's own name as the link.
 *
 * The name carries the link rather than an added "key" or "more info" word: the attribution line
 * is a licence obligation that already wraps to two lines on a phone, and six credits with a
 * second clause each would cost another line of map.
 *
 * `target="_blank"` with `rel="noopener noreferrer"` — a reader may be mid-route when they tap a
 * credit, and navigating the app away to a third-party page would tear down the map and its GPS
 * watch, leaving the back button as the only way home.
 *
 * @param label  The provider name as it should read in the credit.
 * @param href   The page a reader following the credit wants: colour key, dataset, or licence.
 * @param title  Hover/assistive text saying what is on the other end, since "CyclOSM" alone does
 *               not tell anyone that the link explains the colours.
 */
export function sourceCredit(label: string, href: string, title: string): string {
  return `<a href="${href}" target="_blank" rel="noopener noreferrer" title="${title}">${label}</a>`;
}

/** Where this project's own source code lives; the first link in the attribution line. */
export const SOURCE_CODE_URL = 'https://github.com/jasoneplumb/webmap.dev/';

/**
 * The attribution line's prefix: the project's source link, then Leaflet's own credit.
 *
 * Leaflet prints the prefix ahead of every layer credit, and prints it even when no layer
 * contributes one, so the prefix is the only slot that keeps the source link first for every
 * combination of base map and overlays.
 *
 * The separator is the markup Leaflet itself puts between the prefix and the credits, so the two
 * prefix items read as part of the same line.
 *
 * @param leafletPrefix  The control's existing prefix, kept so the Leaflet credit survives.
 *                       Leaflet types it as `string | false`; anything empty is dropped.
 */
export function attributionPrefix(leafletPrefix: string | boolean | undefined): string {
  const sourceLink = sourceCredit('Source', SOURCE_CODE_URL, 'webmap.dev source code on GitHub');
  if (typeof leafletPrefix !== 'string' || leafletPrefix === '') return sourceLink;
  return `${sourceLink} <span aria-hidden="true">|</span> ${leafletPrefix}`;
}

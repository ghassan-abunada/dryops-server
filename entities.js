'use strict';
// JobNimbus escapes characters in note text ("Lead =&gt; In Progress", "R&amp;D").
// Twin of the app's lib/jnText.ts decodeEntities.

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** Decodes entities in ONE pass, so an escaped entity ("&amp;gt;") comes back as "&gt;", never ">". */
function decodeEntities(text) {
  return String(text == null ? '' : text).replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|(amp|lt|gt|quot|apos|nbsp));/gi, (whole, dec, hex, name) => {
    if (name) return NAMED[name.toLowerCase()];
    const code = dec ? parseInt(dec, 10) : parseInt(hex, 16);
    if (code === 160) return ' ';
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

module.exports = { decodeEntities };

import { encodeQR } from 'qr';

/** The address a phone opens to pair. The code is after #, which a browser never sends to the relay when the page loads. */
export function pairingLink(address: string, code: string): string {
  // A link can stay in a chat or a history, so only a code that stops working after one use may be in one.
  if (!code.startsWith('ymdi_')) throw new Error('Only a one-time code can be put in a link.');
  return `${address}/#pair=${code}`;
}

/** Two rows of squares to a line, always dark on light, because some cameras cannot read the reverse. */
export function terminalQr(text: string): string {
  const rows = encodeQR(text, 'raw', { ecc: 'low', border: 2 });
  const lines: string[] = [];
  for (let y = 0; y < rows.length; y += 2) {
    const below = rows[y + 1] ?? [];
    const line = rows[y]!.map((top, x) => top ? (below[x] ? '█' : '▀') : below[x] ? '▄' : ' ').join('');
    lines.push(`\x1b[38;5;16;48;5;231m${line}\x1b[0m`);
  }
  return lines.join('\n') + '\n';
}

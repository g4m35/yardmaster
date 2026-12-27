/** What went over one connection, so that a bad network can be told from a bad message when it breaks. Sizes and times only. */
export class Traffic {
  private readonly openedAt = Date.now();
  private out = { bytes: 0, messages: 0 };
  private in = { bytes: 0, messages: 0 };
  private waiting = 0;
  private error = '';

  sent(bytes: number, waiting = 0): void {
    this.out.bytes += bytes;
    this.out.messages++;
    this.waiting = Math.max(this.waiting, waiting);
  }

  got(data: string | ArrayBuffer): void {
    this.in.bytes += typeof data === 'string' ? data.length : data.byteLength;
    this.in.messages++;
  }

  /** Keeps only a system code such as ECONNRESET: the text of an error can name addresses. */
  failed(event: unknown): void {
    const { error } = event as { error?: { code?: unknown; cause?: { code?: unknown } } };
    const code = error?.cause?.code ?? error?.code;
    if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{2,40}$/.test(code)) this.error = code;
  }

  describe(how: string): string {
    const side = ({ bytes, messages }: { bytes: number; messages: number }) => `${(bytes / 1e6).toFixed(1)} MB in ${messages} messages`;
    return `${how}${this.error ? ` (${this.error})` : ''} after ${((Date.now() - this.openedAt) / 1000).toFixed(0)} s; sent ${side(this.out)}, received ${side(this.in)}, at most ${(this.waiting / 1e6).toFixed(2)} MB waiting`;
  }
}

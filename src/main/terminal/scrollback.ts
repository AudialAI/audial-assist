// The agent's recent terminal output, so a window that attaches late (still loading, or reloaded) shows what was
// already printed. Each chunk is numbered; the window skips live chunks the replay already held.
export class Scrollback {
  private chunks: string[] = [];
  private size = 0;
  private seq = 0;

  constructor(private max = 512 * 1024) {}

  push(d: string): number {
    this.chunks.push(d);
    this.size += d.length;
    while (this.size > this.max && this.chunks.length) {
      const over = this.size - this.max;
      const first = this.chunks[0];
      if (first.length <= over) { this.chunks.shift(); this.size -= first.length; }
      else { this.chunks[0] = first.slice(over); this.size -= over; }
    }
    return ++this.seq;
  }

  snapshot(): { text: string; seq: number } {
    return { text: this.chunks.join(""), seq: this.seq };
  }

  clear(): void {
    this.chunks = [];
    this.size = 0;
  }
}

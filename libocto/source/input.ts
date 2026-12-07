/*
 * An async, infinite, pull-based input stream: producers push freely, and consumers pull
 * everything currently buffered — or await at least one push if nothing is buffered.
 */
export class Input<T> {
  private buffered: T[] = [];
  private waiters: Array<() => void> = [];

  push(t: T): void {
    this.buffered.push(t);
    const waiters = this.waiters;
    this.waiters = [];
    for (const waiter of waiters) waiter();
  }

  take(): T[] {
    return this.buffered.splice(0);
  }

  peek(): readonly T[] {
    return this.buffered;
  }

  async wait(): Promise<void> {
    if (this.buffered.length > 0) return;
    return new Promise(resolve => {
      this.waiters.push(resolve);
    });
  }
}

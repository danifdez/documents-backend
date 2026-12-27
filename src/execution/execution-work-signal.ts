import { Injectable } from '@nestjs/common';
import { EventEmitter } from 'node:events';

@Injectable()
export class ExecutionWorkSignal {
  private readonly events = new EventEmitter();

  private readonly waiters = new Set<() => void>();
  private generation = 0;

  get readyVersion(): number {
    return this.generation;
  }

  notifyReady(): void {
    this.generation++;
    for (const wake of this.waiters) wake();
  }

  waitForReady(version: number, timeoutMs: number): Promise<void> {
    // A commit may have occurred while the database claim was in flight.
    if (version !== this.generation) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        this.waiters.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, timeoutMs);
      this.waiters.add(wake);
    });
  }

  notify(): void {
    this.events.emit('work');
  }

  subscribe(listener: () => void): () => void {
    this.events.on('work', listener);
    return () => this.events.off('work', listener);
  }
}

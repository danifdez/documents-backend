import { Injectable } from '@nestjs/common';
import { EventEmitter } from 'node:events';

@Injectable()
export class ExecutionWorkSignal {
  private readonly events = new EventEmitter();

  notify(): void {
    this.events.emit('work');
  }

  subscribe(listener: () => void): () => void {
    this.events.on('work', listener);
    return () => this.events.off('work', listener);
  }
}

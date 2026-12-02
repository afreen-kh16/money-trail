// In-process event bus feeding the SSE streams (A1.4 live updates).
import { EventEmitter } from "node:events";

export interface AppEvent {
  type: string;            // file_progress | file_stage | run_started | run_stage | run_done | edges | alert | council | audit | system
  case_id?: string | null;
  data?: unknown;
  at?: string;
}

class Bus extends EventEmitter {
  emitEvent(e: AppEvent) {
    this.emit("event", { ...e, at: e.at ?? new Date().toISOString() });
  }
}
export const bus = new Bus();
bus.setMaxListeners(500);

/** Only the session composes and schedules local alighting alerts, never a page. */
export interface ScheduledNotification {
  id: string;
  category: "alight";
  triggerAtMs: number;
  title: string;
  body: string;
}

export interface AlertTrigger {
  alertId: string;
  /** Absent on old requests whose original absolute time cannot be recovered. */
  triggerAtMs?: number;
}

/** Read from the platform for comparison only. Never copy text into SQLite. */
export interface PendingNotification extends AlertTrigger {
  title: string;
  body: string;
}

export interface NotificationScheduler {
  pending(): Promise<PendingNotification[]>;
  /** Scheduling under an existing identifier replaces the pending request. */
  schedule(request: ScheduledNotification): Promise<void>;
  cancel(id: string): Promise<void>;
}

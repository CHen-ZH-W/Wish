export type TaskStatus = "pending" | "running" | "completed" | "failed" | "blocked" | "cancelled";
export interface TaskSpec {
  readonly id: string;
  readonly title: string;
  readonly description?: string;
  readonly dependencies: readonly string[];
  readonly execution: { readonly role: string; readonly readOnly: boolean; readonly timeoutMs?: number };
}
export interface Task extends TaskSpec {
  readonly status: TaskStatus;
  readonly attemptId?: string;
  readonly controlId?: string;
  readonly result?: string;
}
export interface TaskGraphRef { readonly sessionId: string; readonly version: number; readonly digest: string }
export interface TaskGraph extends TaskGraphRef {
  readonly state: "draft" | "frozen";
  readonly tasks: readonly Task[];
  readonly createdAt: string;
  /** Missing on legacy and Plan-bound graphs. Only explicitly independent graphs may run without approval. */
  readonly standalone?: true;
  readonly approvedPlanDigest?: string;
}
export interface TaskCollection {
  readonly schemaVersion: 1;
  readonly sessionId: string;
  readonly revision: number;
  readonly graphs: readonly TaskGraph[];
}
export interface TaskStore {
  get(sessionId: string): Promise<TaskCollection | undefined>;
  delete(sessionId: string): Promise<void>;
  put(state: TaskCollection, expectedRevision: number): Promise<void>;
  close(): Promise<void>;
}
export interface Tasks {
  get(sessionId: string, version?: number): Promise<TaskGraph | undefined>;
  clear(sessionId: string): Promise<void>;
  replace(sessionId: string, tasks: readonly TaskSpec[], expectedVersion: number, standalone?: boolean): Promise<TaskGraph>;
  freeze(ref: TaskGraphRef, approvedPlanDigest?: string): Promise<TaskGraph>;
  transition(ref: TaskGraphRef, taskId: string, status: TaskStatus, attemptId: string, result?: string): Promise<TaskGraph>;
  projectPending(ref: TaskGraphRef, taskId: string, status: "pending" | "blocked" | "cancelled", controlId: string, result?: string): Promise<TaskGraph>;
  close(): Promise<void>;
}

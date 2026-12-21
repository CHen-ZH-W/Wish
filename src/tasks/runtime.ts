import { graphDigest, normalizeTasks } from "./graph.js";
import { transitionTask } from "./transition.js";
import type { TaskGraph, TaskGraphRef, TaskSpec, TaskStatus, TaskStore, Tasks } from "./types.js";

export class TaskRuntime implements Tasks {
  private tail = Promise.resolve();
  private closed = false;
  constructor(private readonly store: TaskStore) {}
  async get(sessionId: string, version?: number): Promise<TaskGraph | undefined> {
    await this.tail;
    const collection = await this.store.get(sessionId);
    return version === undefined ? collection?.graphs.at(-1) : collection?.graphs.find((graph) => graph.version === version);
  }
  clear(sessionId: string): Promise<void> { return this.serial(() => this.store.delete(sessionId)); }
  replace(sessionId: string, input: readonly TaskSpec[], expectedVersion: number, standalone?: boolean): Promise<TaskGraph> {
    const tasks = normalizeTasks(input);
    return this.serial(async () => {
      const current = await this.store.get(sessionId);
      const latest = current?.graphs.at(-1);
      if ((latest?.version ?? 0) !== expectedVersion) throw new Error("Task graph version conflict");
      const graph: TaskGraph = Object.freeze({ sessionId, version: expectedVersion + 1,
        ...(standalone ? { standalone: true as const } : {}),
        state: "draft", digest: graphDigest(tasks), createdAt: new Date().toISOString(),
        tasks: Object.freeze(tasks.map((task) => Object.freeze({ ...task, status: "pending" as const }))),
      });
      await this.store.put({ schemaVersion: 1, sessionId, revision: (current?.revision ?? 0) + 1,
        graphs: [...current?.graphs ?? [], graph] }, current?.revision ?? 0);
      return graph;
    });
  }
  freeze(ref: TaskGraphRef, approvedPlanDigest?: string): Promise<TaskGraph> {
    if (approvedPlanDigest !== undefined && !/^[a-f0-9]{64}$/u.test(approvedPlanDigest)) throw new Error("Invalid approved Plan digest");
    return this.change(ref, (graph) => {
      if ((graph.standalone === true) !== (approvedPlanDigest === undefined)) throw new Error("Task graph approval mode does not match");
      if (graph.state === "frozen") {
        if (graph.approvedPlanDigest !== approvedPlanDigest) throw new Error("Task graph already belongs to another approval");
        return graph;
      }
      return Object.freeze({ ...graph, state: "frozen", ...(approvedPlanDigest && { approvedPlanDigest }) });
    });
  }
  transition(ref: TaskGraphRef, taskId: string, status: TaskStatus, attemptId: string, result?: string): Promise<TaskGraph> {
    return this.change(ref, (graph) => {
      if (graph.state !== "frozen") throw new Error("Only a frozen graph accepts execution transitions");
      const task = graph.tasks.find((item) => item.id === taskId);
      if (!task) throw new Error("Task not found");
      if (status === "running" && !task.dependencies.every((dep) => graph.tasks.some((item) => item.id === dep && item.status === "completed"))) throw new Error("Task dependencies are not complete");
      return Object.freeze({ ...graph, tasks: Object.freeze(graph.tasks.map((item) => item === task ? transitionTask(task, status, attemptId, result) : item)) });
    });
  }
  async close(): Promise<void> { this.closed = true; await this.tail; await this.store.close(); }
  projectPending(ref: TaskGraphRef, taskId: string, status: "pending" | "blocked" | "cancelled", controlId: string, result?: string): Promise<TaskGraph> {
    if (!controlId.trim()) throw new Error("Task projection requires its control identity");
    return this.change(ref, graph => {
      const task = graph.tasks.find(item => item.id === taskId);
      if (graph.state !== "frozen" || !task || task.attemptId || task.status === "completed" || task.status === "running" || task.status === "failed" || task.status === "cancelled" && status !== "cancelled") throw new Error("Task already has execution facts");
      if (task.status === status && task.result === result) return graph;
      const { result: _oldResult, ...rest } = task;
      return Object.freeze({ ...graph, tasks: Object.freeze(graph.tasks.map(item => item === task ? Object.freeze({ ...rest, status, controlId, ...(result === undefined ? {} : { result }) }) : item)) });
    });
  }
  private change(ref: TaskGraphRef, fn: (graph: TaskGraph) => TaskGraph): Promise<TaskGraph> {
    return this.serial(async () => {
      const current = await this.store.get(ref.sessionId);
      const graph = current?.graphs.find((item) => item.version === ref.version);
      if (!current || !graph || graph.digest !== ref.digest) throw new Error("Task graph identity conflict");
      const next = fn(graph);
      if (next !== graph) await this.store.put({ ...current, revision: current.revision + 1,
        graphs: current.graphs.map((item) => item === graph ? next : item) }, current.revision);
      return next;
    });
  }
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new Error("Tasks service closed"));
    const result = this.tail.then(fn); this.tail = result.then(() => {}, () => {}); return result;
  }
}

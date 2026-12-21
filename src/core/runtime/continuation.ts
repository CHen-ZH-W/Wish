import type { ModelRef } from "../model/model.js";

export interface RunCompletionHold {
  readonly reason: string;
  release(): void;
}

export interface RunContinuationReceipt {
  readonly accepted: boolean;
  readonly reason?: string;
}

export interface RunContinuationInput {
  readonly source: string;
  readonly text: string;
  readonly reserveCapacity?: boolean;
  /** Deliver to the active UserTurn's next Step instead of opening another UserTurn. */
  readonly withinUserTurn?: boolean;
}

/** @deprecated Use RunContinuationInput. */
export type RunFollowUp = RunContinuationInput;

/** Run-bound continuation Port; Consumers cannot address another Run through it. */
export interface RunContinuation {
  deferCompletion(reason: string): RunCompletionHold | undefined;
  /** Keep the current UserTurn open until an awaited result is delivered. */
  deferUserTurnCompletion(reason: string, options?: { readonly background?: boolean }): RunCompletionHold | undefined;
  /** Interrupt an explicit dependency wait if a human steers this turn. */
  onSteering?(listener: () => void): () => void;
  /** Resume parent work with Host-authenticated internal data, not human input. */
  resume(input: RunContinuationInput): RunContinuationReceipt;
}

/** Resolve one continuation against immutable facts for the current Runtime Step. */
export interface RunContinuationFactory {
  resolve(input: {
    readonly agentId: string;
    readonly runId: string;
    readonly model: ModelRef;
  }): RunContinuation;
}

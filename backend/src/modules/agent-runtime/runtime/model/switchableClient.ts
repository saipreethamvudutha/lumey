/**
 * One ModelClient whose target can change during a run. Everything a run built around
 * its model (grader, summarizer, handoff, sub-agents) follows when the run moves to a
 * stronger one.
 */
import type { CompletionRequest, ModelClient, ModelLimits, ModelResponse, ModelStreamChunk } from './types';

export class SwitchableModelClient implements ModelClient {
  constructor(private current: ModelClient) {}

  get model(): string {
    return this.current.model;
  }
  get limits(): ModelLimits | undefined {
    return this.current.limits;
  }
  get providerKind(): string | undefined {
    return this.current.providerKind;
  }

  switchTo(next: ModelClient): void {
    this.current = next;
  }

  complete(req: CompletionRequest): Promise<ModelResponse> {
    return this.current.complete(req);
  }
  stream(req: CompletionRequest): AsyncIterable<ModelStreamChunk> {
    return this.current.stream(req);
  }
}

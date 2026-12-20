import { randomUUID } from 'node:crypto';
import { inject, injectable } from 'inversify';
import type { IModelRepository } from './GrokRepository';
import { BRIDGE_TOKENS } from './types';
import type {
  Accounting,
  AgentResult,
  AgentStatus,
  Assignment,
  BridgeConfig,
  Job,
} from './types';
import { executeTool, makeOverlay, patchFor } from './utils/overlay';
import { initialTurns, statusOf, waitAtMost } from './utils/worker';

export interface IAgentService {
  spawn(assignment: Assignment): AgentStatus;
  send(id: string, message: string): AgentStatus;
  status(id: string): AgentStatus;
  wait(id: string, timeoutMs: number): Promise<AgentResult>;
  cancel(id: string): AgentStatus;
  usage(id: string): Accounting;
  shutdown(): void;
}

/**
 * Runs independent, session-local coding jobs. Only tool results from each
 * job's own scratch files enter its context. Follow-ups share the same
 * lifetime request budget; neither failures nor cancellations auto-retry.
 */
@injectable()
export class AgentService implements IAgentService {
  private readonly _jobs = new Map<string, Job>();

  constructor(
    @inject(BRIDGE_TOKENS.Model) private readonly _model: IModelRepository,
    @inject(BRIDGE_TOKENS.Config) private readonly _config: BridgeConfig,
  ) {}

  /** Return a handle immediately; reject overload instead of hiding queued spend. */
  spawn({ task, files }: Assignment): AgentStatus {
    if (this._jobs.size >= 64) {
      throw new Error('Session job limit reached. Start a new Bridge session.');
    }
    this.checkCapacity();
    const overlay = makeOverlay(files);
    const job: Job = {
      id: randomUUID(),
      phase: 'running',
      overlay,
      inbox: [],
      turns: initialTurns(task, overlay),
      usage: {
        model: this._config.model,
        sessionIds: [],
        requests: 0,
        meteredResponses: 0,
        pricedResponses: 0,
        inputTokens: 0,
        cachedTokens: 0,
        outputTokens: 0,
      },
      controller: new AbortController(),
      done: Promise.resolve(),
    };
    this._jobs.set(job.id, job);
    job.done = this.run(job);
    return statusOf(job);
  }

  /** Deliver at the next model boundary, or continue a completed assignment. */
  send(id: string, message: string): AgentStatus {
    const job = this.get(id);
    if (job.phase === 'failed' || job.phase === 'cancelled') {
      throw new Error('Worker stopped. Spawn a new assignment.');
    }
    if (job.usage.requests >= this._config.maxCalls || job.inbox.length >= 8) {
      throw new Error('Worker request or pending message limit reached.');
    }
    if (job.phase === 'completed') {
      this.checkCapacity();
      job.phase = 'running';
      delete job.answer;
      delete job.patch;
      job.inbox.push(message);
      job.done = this.run(job);
    } else {
      job.inbox.push(message);
    }
    return statusOf(job);
  }

  /** Return a small snapshot even while the provider is generating. */
  status(id: string): AgentStatus {
    return statusOf(this.get(id));
  }

  /** Return reviewable output only after a successful turn, never partial edits. */
  async wait(id: string, timeoutMs: number): Promise<AgentResult> {
    const job = this.get(id);
    if (job.phase === 'running') await waitAtMost(job.done, timeoutMs);
    return {
      ...statusOf(job),
      usage: this.usage(id),
      ...(job.phase === 'completed'
        ? { answer: job.answer, patch: job.patch }
        : {}),
    };
  }

  /** Abort in-flight I/O. Already submitted requests may still incur charges. */
  cancel(id: string): AgentStatus {
    const job = this.get(id);
    if (job.phase === 'running') {
      job.phase = 'cancelled';
      job.controller.abort();
    }
    return statusOf(job);
  }

  /** Provider-reported token totals only; requests can exceed metered replies. */
  usage(id: string): Accounting {
    const usage = structuredClone(this.get(id).usage);
    if (usage.costUsdTicks !== undefined) {
      usage.reportedCostUsd = usage.costUsdTicks / 10_000_000_000;
    }
    return usage;
  }

  /** Do not keep billing workers after their MCP client has gone away. */
  shutdown(): void {
    for (const id of this._jobs.keys()) this.cancel(id);
  }

  private get(id: string): Job {
    const job = this._jobs.get(id);
    if (job === undefined) throw new Error('Unknown Bridge worker.');
    return job;
  }

  private checkCapacity(): void {
    const running = [...this._jobs.values()].filter(
      (j) => j.phase === 'running',
    );
    if (running.length >= this._config.parallelism) {
      throw new Error(
        'All worker slots busy. Wait for an agent or cancel one.',
      );
    }
  }

  private async run(job: Job): Promise<void> {
    const { signal } = job.controller;
    const timer = setTimeout(() => {
      if (signal.aborted) return;
      job.phase = 'failed';
      job.error = 'Worker timed out.';
      job.controller.abort();
    }, this._config.timeoutMs);
    try {
      while (job.usage.requests < this._config.maxCalls) {
        for (const text of job.inbox.splice(0)) {
          job.turns.push({ role: 'user', text });
        }
        if (Buffer.byteLength(JSON.stringify(job.turns)) > 192 * 1024) {
          throw new Error('Worker context limit reached.');
        }
        job.usage.requests++;
        const reply = await this._model.complete(
          job.turns,
          signal,
          job.overlay.current,
        );
        if (signal.aborted) return;
        if (reply.sessionId !== undefined)
          job.usage.sessionIds.push(reply.sessionId);
        if (reply.usage !== undefined) {
          job.usage.meteredResponses++;
          job.usage.inputTokens += reply.usage.inputTokens;
          job.usage.cachedTokens += reply.usage.cachedTokens;
          job.usage.outputTokens += reply.usage.outputTokens;
        }
        if (reply.usage?.costUsdTicks !== undefined) {
          job.usage.pricedResponses++;
          job.usage.costUsdTicks =
            (job.usage.costUsdTicks ?? 0) + reply.usage.costUsdTicks;
        }
        if (reply.text.trim() !== '') {
          job.turns.push({ role: 'assistant', text: reply.text });
        }
        for (const edit of reply.edits ?? []) {
          const result = executeTool(job.overlay, edit);
          if (result !== 'ok')
            throw new Error(`Rejected virtual edit: ${result}`);
        }
        for (const call of reply.calls) job.turns.push({ role: 'call', call });
        for (const call of reply.calls) {
          job.turns.push({
            role: 'result',
            id: call.id,
            text: executeTool(job.overlay, call),
          });
        }
        if (reply.calls.length === 0 && job.inbox.length === 0) {
          if (reply.text.trim() === '')
            throw new Error('Empty worker response.');
          job.patch = patchFor(job.overlay);
          job.answer = reply.text;
          job.phase = 'completed';
          return;
        }
      }
      throw new Error('Worker request limit reached.');
    } catch (error) {
      if (!signal.aborted) {
        job.phase = 'failed';
        job.error = error instanceof Error ? error.message : 'Worker failed.';
      }
    } finally {
      clearTimeout(timer);
    }
  }
}

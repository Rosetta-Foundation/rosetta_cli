import type { ChatRequest, Host, Launch } from '../types';

/**
 * Build the host-repository launch DTO from a chat request.
 *
 * Copies host, rolling, resume, and optional model. Session and window
 * budget stay on the chat request; they are not launch flags.
 */
export function toLaunch(host: Host, request: ChatRequest): Launch {
  const launch: Launch = {
    host,
    rolling: request.rolling,
    resume: request.resume,
  };
  if (request.model !== undefined) {
    launch.model = request.model;
  }
  return launch;
}

/**
 * Count later turns advertised by a handoff packet.
 *
 * Unknown source shapes contribute nothing. Source bodies are not
 * copied into the non-JSON display.
 */
export function laterTurnCount(sources: Record<string, unknown>): number {
  let count = 0;
  for (const value of Object.values(sources)) {
    if (value === null || typeof value !== 'object') {
      continue;
    }
    const record = value as Record<string, unknown>;
    if (Array.isArray(record.laterUserTurns) === true) {
      count += record.laterUserTurns.length;
    }
    if (typeof record.olderTurnsOmitted === 'number') {
      count += record.olderTurnsOmitted;
    }
  }
  return count;
}

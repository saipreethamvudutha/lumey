/**
 * `isMalformedToolCallRejection` decides whether the loop hands the model a
 * correction and retries, or fails the run. Both directions of a wrong answer
 * are costly:
 *
 *   - a FALSE NEGATIVE loses a nearly-finished run, which is what happened 22+
 *     times across the eval programme;
 *   - a FALSE POSITIVE retries a request that is genuinely OUR bug, burning the
 *     repair budget on something the model cannot fix.
 *
 * So the predicate is deliberately narrow, and these pin the boundary.
 */
import { describe, it, expect } from 'vitest';
import {
  isMalformedToolCallRejection,
  ModelRequestError,
  ModelRateLimitError,
  ModelAuthError,
  ModelUnavailableError,
  ModelTimeoutError,
  ModelProtocolError,
  ModelTransportError,
} from './errors';

describe('recognises a provider rejecting the MODEL’s tool call', () => {
  // The exact body Groq returned during the Phase 0 run, in all three shapes
  // this codebase has actually observed.
  it('matches an unknown parameter (read_file with line_start)', () => {
    const err = new ModelRequestError(
      400,
      '{"error":{"message":"Tool call validation failed: parameters for tool read_file did not match schema: errors: [additionalProperties \'line_start\' not allowed]"}}',
    );
    expect(isMalformedToolCallRejection(err)).toBe(true);
  });

  it('matches a missing required parameter (bash with no command)', () => {
    const err = new ModelRequestError(
      400,
      '{"error":{"message":"Tool call validation failed: parameters for tool bash did not match schema: errors: [missing properties: \'command\']"}}',
    );
    expect(isMalformedToolCallRejection(err)).toBe(true);
  });

  it('matches an invented tool (repo_browser.search)', () => {
    const err = new ModelRequestError(
      400,
      '{"error":{"message":"Tool call validation failed: attempted to call tool \'repo_browser.search\' which was not in request.tools"}}',
    );
    expect(isMalformedToolCallRejection(err)).toBe(true);
  });

  it('matches the OpenAI-style tool_use_failed code', () => {
    expect(isMalformedToolCallRejection(new ModelRequestError(400, '{"error":{"code":"tool_use_failed"}}'))).toBe(true);
  });
});

describe('does NOT mistake our own bugs for the model’s', () => {
  it('ignores an ordinary 400 that says nothing about tool calls', () => {
    // Retrying this would burn the repair budget on something a corrective
    // message cannot fix — the request is wrong, not the tool call.
    expect(isMalformedToolCallRejection(new ModelRequestError(400, '{"error":{"message":"max_tokens must be a positive integer"}}'))).toBe(false);
  });

  it('ignores an unknown-model 404', () => {
    expect(isMalformedToolCallRejection(new ModelRequestError(404, '{"error":{"message":"model not found"}}'))).toBe(false);
  });

  it('ignores every other typed model failure', () => {
    // These already have correct handling: retried by the client, or fatal.
    // Repairing a tool call would be a nonsensical response to any of them.
    for (const err of [
      new ModelRateLimitError(429),
      new ModelAuthError(401),
      new ModelUnavailableError(503),
      new ModelTimeoutError(30_000),
      new ModelProtocolError('response was not JSON'),
      new ModelTransportError('socket hang up'),
    ]) {
      expect(isMalformedToolCallRejection(err), err.name).toBe(false);
    }
  });

  it('ignores a 5xx even if its body mentions tool calls', () => {
    // A server error is the provider's problem, not a malformed call — and it
    // is already retried by the client's own back-off.
    const err = new ModelUnavailableError(503);
    Object.defineProperty(err, 'message', { value: 'tool call validation failed (upstream)' });
    expect(isMalformedToolCallRejection(err)).toBe(false);
  });

  it('ignores things that are not model errors at all', () => {
    expect(isMalformedToolCallRejection(new Error('tool call validation failed'))).toBe(false);
    expect(isMalformedToolCallRejection('tool call validation failed')).toBe(false);
    expect(isMalformedToolCallRejection(null)).toBe(false);
    expect(isMalformedToolCallRejection(undefined)).toBe(false);
  });
});

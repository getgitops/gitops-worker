import { describe, expect, it } from 'vitest';
import { ApiError, ApiNetworkError, LeaseLostError } from '../src/api.js';
import { JobError, RepoTooLargeError, classifyError, classifyGitFailure } from '../src/errors.js';

describe('classifyError', () => {
  it.each([
    [new JobError('ref_not_found', false), 'ref_not_found', false],
    [new RepoTooLargeError(2, 1), 'repo_too_large', false],
    [new ApiNetworkError(new Error('x')), 'network', true],
    [new ApiError(502, 'provider_unavailable'), 'provider_unavailable', true],
    [new ApiError(503), 'network', true],
    [new ApiError(422, 'provider_refused'), 'provider_refused', false],
    [new ApiError(409, 'repository_unavailable'), 'repository_unavailable', false],
    [new ApiError(400, 'invalid_request'), 'worker_error', true],
    [new Error('boom'), 'worker_error', true],
    ['string', 'worker_error', true],
  ])('%s', (error, code, retryable) => {
    expect(classifyError(error)).toMatchObject({ code, retryable });
  });

  it('lease_lost is flagged so that fail is skipped', () => {
    expect(classifyError(new LeaseLostError())).toMatchObject({ leaseLost: true });
  });
});

describe('classifyGitFailure', () => {
  it.each([
    ['fatal: Remote branch nope not found in upstream origin', 'clone', 'ref_not_found', false],
    ["fatal: couldn't find remote ref abc", 'checkout', 'ref_not_found', false],
    ['fatal: remote error: upload-pack: not our ref abc', 'checkout', 'ref_not_found', false],
    [
      'error: Server does not allow request for unadvertised object abc',
      'checkout',
      'ref_not_found',
      false,
    ],
    ['fatal: unable to access: Could not resolve host: github.com', 'clone', 'clone_failed', true],
    [
      'fatal: the remote end hung up unexpectedly\nerror: RPC failed',
      'clone',
      'clone_failed',
      true,
    ],
    ['remote: Repository not found.\nfatal: repository not found', 'clone', 'clone_failed', false],
    ['fatal: Authentication failed for ...', 'clone', 'clone_failed', false],
    ['fatal: something odd', 'checkout', 'checkout_failed', true],
  ] as const)('%s', (stderr, phase, code, retryable) => {
    const e = classifyGitFailure(stderr, phase);
    expect({ code: e.code, retryable: e.retryable }).toEqual({ code, retryable });
  });
});

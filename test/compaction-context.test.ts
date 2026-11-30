import { describe, expect, test } from "vitest";
import { notebookCompactionContext } from "../src/core/compaction-context.js";
import type { ExecutionRecord } from "../src/core/execution.js";

function record(id: string, state: ExecutionRecord['state']): ExecutionRecord {
  return { version: 1, id, kind: 'execute', owner: { sessionId: 's', anchorId: 'a' }, target: { url: 'http://local', path: '/nb.py', canonicalPath: '/nb.py', sessionId: 'k' }, label: 'fit', state, startedAt: 1, endedAt: 2, notification: 'none', delivery: 'suppressed', detached: true, stdout: '', stderr: '', stdoutOmittedBytes: 0, stderrOmittedBytes: 0, errors: [], blocked: [] };
}

describe('notebook compaction facts', () => {
  test('does not invent facts or launch a summarizer', () => {
    expect(notebookCompactionContext([], [])).toBeUndefined();
    const result = notebookCompactionContext([{ identity: '/nb.py (kernel k)', lines: ['cell a -- ERROR ValueError', 'cell b -- stale'] }], [record('run1', 'running'), record('run2', 'unknown')])!;
    expect(result).toContain('run1: running');
    expect(result).toContain('run2: unknown');
    expect(result).toContain('ERROR ValueError');
    expect(result).toContain('unverified');
  });
  test('prioritizes running and pending-delivery handles over numerous errors', () => {
    const pending = { ...record('pending', 'succeeded'), delivery: 'pending' as const };
    const text = notebookCompactionContext([{ identity: '/nb.py', lines: Array(100).fill('ERROR ' + 'x'.repeat(150)) }], [record('running', 'running'), pending])!;
    expect(text).toContain('running: running');
    expect(text).toContain('pending: succeeded');
    expect(text).toMatch(/\d+ facts omitted/);
    expect(Array.from(text).length).toBeLessThanOrEqual(6000);
  });
  test('bounds long names and reports omitted facts', () => {
    const text = notebookCompactionContext([{ identity: 'x'.repeat(10000), lines: Array(20).fill('ERROR ' + 'x'.repeat(300)) }], [])!;
    expect(Array.from(text).length).toBeLessThanOrEqual(6000);
    expect(text).toMatch(/\d+ facts omitted/);
  });
});

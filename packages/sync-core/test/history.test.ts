import { describe, expect, test } from 'bun:test';
import { LoroDoc } from 'loro-crdt';
import {
  computeLineDiff,
  listTextRevisions,
  MetaCrdtDoc,
  readTextRevision,
  restoreTextRevision,
  TextCrdtDoc,
} from '../src/index.js';

describe('MetaCrdtDoc peer author registry', () => {
  test('records peer authors idempotently and ignores malformed entries', () => {
    const meta = new MetaCrdtDoc();
    const v0 = meta.versionVector();

    expect(
      meta.recordPeerAuthor('1001', { id: 'u-ada', name: 'Ada Lovelace' }),
    ).toBe(true);
    const v1 = meta.versionVector();
    expect(v1.compare(v0)).not.toBe(0);

    // Repeating the same mapping does not mutate the doc.
    expect(
      meta.recordPeerAuthor('1001', { id: 'u-ada', name: 'Ada Lovelace' }),
    ).toBe(false);
    expect(meta.versionVector().compare(v1)).toBe(0);

    // Updating the name mutates and updates the stored entry.
    expect(meta.recordPeerAuthor('1001', { id: 'u-ada', name: 'Ada' })).toBe(
      true,
    );

    // Malformed entries in the map are ignored safely.
    meta.peers.set('bad-1', 'not-an-object');
    meta.peers.set('bad-2', { id: '', name: 'Missing id' });
    meta.peers.set('bad-3', { id: 'u-3' });

    expect(meta.getPeerAuthors()).toEqual({
      '1001': { id: 'u-ada', name: 'Ada' },
    });
  });
});

describe('file edit history & restore', () => {
  test('groups same-author edits within 5 minutes and splits on gap, author change, and restore', () => {
    const docA = new TextCrdtDoc('doc-1');
    docA.loro.setPeerId(101n);
    const docB = new TextCrdtDoc('doc-1');
    docB.loro.setPeerId(202n);

    // Peer 101 (Ada): two edits 90s apart -> merged into 1 revision (outside Loro's 60s merge interval, inside 300s group window)
    docA.text.insert(0, 'Line 1\n');
    docA.loro.commit({ timestamp: 1_700_000_000 });

    docA.text.insert(docA.text.length, 'Line 2\n');
    docA.loro.commit({ timestamp: 1_700_000_090 });

    // Peer 101 (Ada): edit 400s later (> 300s) -> splits into new revision
    docA.text.insert(docA.text.length, 'Line 3\n');
    docA.loro.commit({ timestamp: 1_700_000_490 });

    // Peer 202 (Grace): syncs and edits 30s later -> author change splits
    docB.import(docA.exportSnapshot());
    docB.text.insert(docB.text.length, 'Line 4 by Grace\n');
    docB.loro.commit({ timestamp: 1_700_000_520 });
    docA.import(docB.exportUpdates());

    const authors = {
      '101': { id: 'user-ada', name: 'Ada Lovelace' },
      '202': { id: 'user-grace', name: 'Grace Hopper' },
    };

    const beforeRestore = listTextRevisions(docA, authors);
    expect(beforeRestore).toHaveLength(3);
    // Newest-first
    expect(beforeRestore[0].author).toEqual({
      id: 'user-grace',
      name: 'Grace Hopper',
    });
    expect(beforeRestore[0].timestamp).toBe(1_700_000_520);
    expect(beforeRestore[0].isRestore).toBe(false);
    expect(readTextRevision(docA, beforeRestore[0].frontiers)).toBe(
      'Line 1\nLine 2\nLine 3\nLine 4 by Grace\n',
    );

    expect(beforeRestore[1].author).toEqual({
      id: 'user-ada',
      name: 'Ada Lovelace',
    });
    expect(beforeRestore[1].timestamp).toBe(1_700_000_490);
    expect(readTextRevision(docA, beforeRestore[1].frontiers)).toBe(
      'Line 1\nLine 2\nLine 3\n',
    );

    expect(beforeRestore[2].author).toEqual({
      id: 'user-ada',
      name: 'Ada Lovelace',
    });
    expect(beforeRestore[2].changeCount).toBe(2);
    expect(readTextRevision(docA, beforeRestore[2].frontiers)).toBe(
      'Line 1\nLine 2\n',
    );

    // Restore oldest revision from peer 101 -> ALWAYS splits and marks isRestore = true
    const restored = restoreTextRevision(docA, beforeRestore[2].frontiers);
    expect(restored).toEqual({
      changed: true,
      content: 'Line 1\nLine 2\n',
    });
    expect(docA.text.toString()).toBe('Line 1\nLine 2\n');

    const afterRestore = listTextRevisions(docA, authors);
    expect(afterRestore).toHaveLength(4);
    expect(afterRestore[0].isRestore).toBe(true);
    expect(readTextRevision(docA, afterRestore[0].frontiers)).toBe(
      'Line 1\nLine 2\n',
    );
  });

  test('skips metadata-only commits while keeping single-state initial revision', () => {
    const doc = new TextCrdtDoc('doc-meta');
    doc.loro.setPeerId(303n);
    doc.markInitialized();
    doc.loro.commit({ timestamp: 1_700_000_000 });

    // Single-state empty doc keeps its initial revision.
    const initial = listTextRevisions(doc);
    expect(initial).toHaveLength(1);
    expect(readTextRevision(doc, initial[0].frontiers)).toBe('');

    // Adding a text edit then a metadata-only commit skips the no-op text revision.
    doc.text.insert(0, 'Hello');
    doc.loro.commit({ timestamp: 1_700_001_000 });
    doc.meta.set('touched', true);
    doc.loro.commit({ timestamp: 1_700_002_000 });

    const revs = listTextRevisions(doc);
    expect(revs).toHaveLength(2);
    expect(readTextRevision(doc, revs[0].frontiers)).toBe('Hello');
    expect(readTextRevision(doc, revs[1].frontiers)).toBe('');
  });

  test('readTextRevision is non-destructive and rejects invalid frontiers', () => {
    const doc = new TextCrdtDoc('doc-nondestructive');
    doc.loro.setPeerId(404n);
    doc.text.insert(0, 'First version');
    doc.loro.commit({ timestamp: 1_700_000_000 });
    doc.text.update('Second version');
    doc.loro.commit({ timestamp: 1_700_001_000 });

    const revs = listTextRevisions(doc);
    const beforeVv = doc.versionVector();
    expect(readTextRevision(doc, revs[1].frontiers)).toBe('First version');
    expect(doc.text.toString()).toBe('Second version');
    expect(doc.versionVector().compare(beforeVv)).toBe(0);

    expect(() =>
      readTextRevision(doc, [{ peer: '99999999', counter: 42 }]),
    ).toThrow();
    expect(() =>
      readTextRevision(doc, [{ peer: 'not-a-peer', counter: 0 }]),
    ).toThrow();
  });

  test('multi-replica restore converges cleanly with concurrent edits', () => {
    const replicaA = new TextCrdtDoc('doc-converge');
    replicaA.loro.setPeerId(10n);
    const replicaB = new TextCrdtDoc('doc-converge');
    replicaB.loro.setPeerId(20n);

    replicaA.text.insert(0, 'Alpha\nBeta\nGamma\n');
    replicaA.loro.commit({ timestamp: 1_700_000_000 });
    replicaA.text.update('Alpha\nBeta edited\nGamma\n');
    replicaA.loro.commit({ timestamp: 1_700_000_600 });

    replicaB.import(replicaA.exportSnapshot());

    // Replica A restores the initial revision while Replica B concurrently appends Delta.
    const revsA = listTextRevisions(replicaA);
    const restoreResult = restoreTextRevision(replicaA, revsA[1].frontiers);
    expect(restoreResult.changed).toBe(true);
    expect(replicaA.text.toString()).toBe('Alpha\nBeta\nGamma\n');

    replicaB.text.insert(replicaB.text.length, 'Delta\n');
    replicaB.loro.commit({ timestamp: 1_700_000_700 });

    // Exchange updates in both directions.
    const updateFromA = replicaA.exportUpdates();
    const updateFromB = replicaB.exportUpdates();
    replicaA.import(updateFromB);
    replicaB.import(updateFromA);

    expect(replicaA.text.toString()).toBe(replicaB.text.toString());
    expect(replicaA.text.toString()).toContain('Beta\n');
    expect(replicaA.text.toString()).toContain('Delta\n');
  });

  test('handles legacy documents without timestamps or peerAuthors gracefully', () => {
    const legacy = new LoroDoc();
    legacy.setPeerId(777n);
    legacy.setRecordTimestamp(false);
    legacy.setChangeMergeInterval(0);
    legacy.getText('text').insert(0, 'Legacy v1');
    legacy.commit();
    legacy.getText('text').insert(9, ' + v2');
    legacy.commit();

    const revs = listTextRevisions(legacy);
    expect(revs.length).toBeGreaterThanOrEqual(1);
    for (const rev of revs) {
      expect(rev.timestamp).toBeNull();
      expect(rev.author).toBeUndefined();
    }
    expect(readTextRevision(legacy, revs[0].frontiers)).toBe('Legacy v1 + v2');
  });
});

describe('computeLineDiff', () => {
  test('computes minimal context, removed, and added lines', () => {
    const diff = computeLineDiff(
      'line 1\nline 2\nline 3\nline 4',
      'line 1\nline 2 edited\nline 3\nline 4\nline 5',
    );
    expect(diff).toEqual([
      { kind: 'context', text: 'line 1' },
      { kind: 'removed', text: 'line 2' },
      { kind: 'added', text: 'line 2 edited' },
      { kind: 'context', text: 'line 3' },
      { kind: 'context', text: 'line 4' },
      { kind: 'added', text: 'line 5' },
    ]);
  });

  test('handles empty strings and CRLF line endings', () => {
    expect(computeLineDiff('', 'a\r\nb')).toEqual([
      { kind: 'added', text: 'a' },
      { kind: 'added', text: 'b' },
    ]);
    expect(computeLineDiff('a\nb', '')).toEqual([
      { kind: 'removed', text: 'a' },
      { kind: 'removed', text: 'b' },
    ]);
    expect(computeLineDiff('', '')).toEqual([]);
  });
});

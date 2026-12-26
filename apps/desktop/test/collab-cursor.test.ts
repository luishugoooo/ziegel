import { afterEach, expect, test } from 'bun:test';
import { EditorState, type TransactionSpec } from '@codemirror/state';
import { EditorView, type ViewUpdate } from '@codemirror/view';
import { EphemeralStore, LoroDoc } from 'loro-crdt/base64';
import { createCollabMirror } from '../src/renderer/src/lib/collab-codemirror';

const mirrors: ReturnType<typeof createCollabMirror>[] = [];
afterEach(async () => {
  for (const mirror of mirrors.splice(0)) await mirror.destroy();
});

function pair(content: string) {
  const doc = new LoroDoc();
  const text = doc.getText('text');
  text.insert(0, content);
  const snapshot = doc.export({ mode: 'snapshot' });
  text.free();
  doc.free();
  return [client(snapshot, 'Ada'), client(snapshot, 'Ben')];
}

// Drive the real collaboration extensions without a DOM. Keep presence and text
// in separate queues so either channel can overtake the other.
function client(initialSnapshot: Uint8Array, name: string) {
  const presence: Uint8Array[] = [];
  const deltas: Uint8Array[] = [];
  const mirror = createCollabMirror({
    docId: 'draft',
    initialSnapshot,
    readOnly: false,
    user: { id: name, name },
    debounceMs: 10000,
    onLocalDelta: (delta) => {
      deltas.push(delta);
    },
    onLocalEphemeral: (payload) => {
      presence.push(payload);
    },
  });
  mirrors.push(mirror);
  const view = {
    state: EditorState.create({
      doc: mirror.getText(),
      extensions: mirror.extension,
    }),
    scrollSnapshot: () => [],
    dispatch(spec: TransactionSpec) {
      const tr = view.state.update(spec);
      view.state = tr.state;
      for (const listener of view.state.facet(EditorView.updateListener)) {
        listener({
          view,
          transactions: [tr],
          changes: tr.changes,
          docChanged: tr.docChanged,
          selectionSet: !!tr.selection,
        } as unknown as ViewUpdate);
      }
    },
  };
  mirror.attach(view as unknown as EditorView);
  function caret() {
    for (const set of view.state.facet(EditorView.decorations)) {
      if (typeof set === 'function') continue;
      const iter = set.iter();
      while (iter.value) {
        if (iter.value.spec.widget) return iter.from;
        iter.next();
      }
    }
    return undefined;
  }
  return { mirror, view, presence, deltas, caret };
}

for (const line of [
  '= A heading',
  'Normal prose',
  '# Note heading',
  '- List item',
]) {
  test(`collaborator stays on the edited line when presence leads text in "${line}"`, async () => {
    const [a, b] = pair(`${line}\nNext line`);
    const end = line.length;
    a.view.dispatch({ selection: { anchor: end } });
    b.mirror.applyRemoteEphemeral(a.presence[0]);
    expect(b.caret()).toBe(end);
    // Loro's presence store ignores a second update in the same millisecond.
    await Bun.sleep(2);
    a.view.dispatch({
      changes: { from: end, insert: '!' },
      selection: { anchor: end + 1 },
    });
    b.mirror.applyRemoteEphemeral(a.presence[1]);
    expect(b.caret()).toBe(end);
    await a.mirror.flush();
    b.mirror.applyRemoteDelta(a.deltas[0]);
    expect(b.caret()).toBe(end + 1);

    // Reverse the delivery order for backspace.
    await Bun.sleep(2);
    a.view.dispatch({
      changes: { from: end, to: end + 1 },
      selection: { anchor: end },
    });
    await a.mirror.flush();
    b.mirror.applyRemoteDelta(a.deltas[1]);
    expect(b.caret()).toBe(end);
    b.mirror.applyRemoteEphemeral(a.presence[2]);
    expect(b.caret()).toBe(end);
  });
}

test('a pending multi-line selection follows concurrent edits at both ends', async () => {
  const [a, b] = pair('= Start\nEnd');
  a.view.dispatch({ selection: { anchor: 7 } });
  b.mirror.applyRemoteEphemeral(a.presence[0]);
  await Bun.sleep(2);
  a.view.dispatch({
    changes: { from: 7, insert: '\nNew' },
    selection: { anchor: 11, head: 2 },
  });
  b.mirror.applyRemoteEphemeral(a.presence[1]);
  b.view.dispatch({ changes: { from: 0, insert: '😀\n' } });
  expect(b.caret()).toBe(10);
  await a.mirror.flush();
  b.mirror.applyRemoteDelta(a.deltas[0]);
  expect(b.caret()).toBe(5);
  expect(b.mirror.getRemoteCursors()[0]).toMatchObject({ anchor: 14, head: 5 });
});

test('first cursor waits for a text batch even if its edits cancel out', async () => {
  const [a, b] = pair('= Start\nEnd');
  a.view.dispatch({
    changes: { from: 7, insert: '!' },
    selection: { anchor: 8 },
  });
  a.view.dispatch({ changes: { from: 7, to: 8 }, selection: { anchor: 7 } });
  b.mirror.applyRemoteEphemeral(a.presence[1]);
  expect(b.caret()).toBeUndefined();
  await a.mirror.flush();
  b.mirror.applyRemoteDelta(a.deltas[0]);
  expect(b.caret()).toBe(7);
});

test('older clients can still exchange numeric cursor positions', () => {
  const [a, b] = pair('= Start\nEnd');
  const legacy = new EphemeralStore(30000);
  try {
    a.view.dispatch({ selection: { anchor: 2, head: 7 } });
    legacy.apply(a.presence[0]);
    expect(Object.values(legacy.getAllStates())[0]).toMatchObject({
      anchor: 2,
      head: 7,
    });
    legacy.set('client', { userId: 'old', name: 'Old', anchor: 3, head: 6 });
    b.mirror.applyRemoteEphemeral(legacy.encode('client'));
    expect(b.caret()).toBe(6);
  } finally {
    legacy.destroy();
  }
});

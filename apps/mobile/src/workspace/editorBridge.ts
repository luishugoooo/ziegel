import { ChangeSet } from '@codemirror/state';

// The two ends of the WebView can edit concurrently. Each message acknowledges
// the peer's edits seen so far. Rebase crossings with the host ordered first.
export class EditorBridge {
  private sent = 0;
  private received = 0;
  private pending: ChangeSet[] = [];

  constructor(private readonly host: boolean) {}

  send(changes: ChangeSet) {
    this.pending.push(changes);
    return { seq: ++this.sent, seen: this.received, changes: changes.toJSON() };
  }

  acknowledge(seen: unknown) {
    if (
      typeof seen !== 'number' ||
      !Number.isSafeInteger(seen) ||
      seen < this.sent - this.pending.length ||
      seen > this.sent
    )
      throw new Error('Invalid editor acknowledgement.');
    this.pending.splice(0, this.pending.length - (this.sent - seen));
  }

  receive(message: Record<string, unknown>, length: number) {
    if (message.seq !== this.received + 1)
      throw new Error('Missing editor changes.');
    this.acknowledge(message.seen);
    let incoming = ChangeSet.fromJSON(message.changes);
    this.pending = this.pending.map((local) => {
      const rebased = local.map(incoming, this.host);
      incoming = incoming.map(local, !this.host);
      return rebased;
    });
    if (incoming.length !== length)
      throw new Error('Editor text is out of sync.');
    this.received++;
    return incoming;
  }
}

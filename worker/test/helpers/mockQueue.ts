import type { OutboxMessage } from "../../src/types/outbox";

export function createMockQueue(name: string) {
  const pending: OutboxMessage[] = [];
  let failure = false;
  const queue = {
    async sendBatch(messages: Iterable<MessageSendRequest<OutboxMessage>>) {
      if (failure) throw new Error("queue unavailable");
      for (const message of messages) pending.push(message.body);
    },
  } as unknown as Queue<OutboxMessage>;
  return {
    queue,
    pending,
    fail(value: boolean) { failure = value; },
    batch(bodies = pending.splice(0)) {
      const acknowledged: string[] = [];
      const retried: string[] = [];
      const batch = {
        queue: name,
        messages: bodies.map(body => ({
          body,
          ack() { acknowledged.push(body.jobId); },
          retry() { retried.push(body.jobId); },
        })),
      } as unknown as MessageBatch<OutboxMessage>;
      return { batch, acknowledged, retried };
    },
  };
}

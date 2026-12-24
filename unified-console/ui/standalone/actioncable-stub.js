// Standalone preview has no Rails ActionCable server. The UI only needs a
// consumer that can be subscribed to and disconnected; no events are pushed.
export function createConsumer() {
  return {
    subscriptions: {
      create(_channel, callbacks = {}) {
        return {
          perform() {},
          unsubscribe() {},
          updatePresence() {},
          ...callbacks,
        };
      },
    },
    connection: { isOpen: () => true },
    disconnect() {},
  };
}

export default { createConsumer };

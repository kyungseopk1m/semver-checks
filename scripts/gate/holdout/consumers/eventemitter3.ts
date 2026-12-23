type Emitter = InstanceType<typeof import('eventemitter3').default>;
export function register(bus: Emitter, listener: (value: number) => void) {
  bus.on('count', listener);
  return () => bus.off('count', listener);
}

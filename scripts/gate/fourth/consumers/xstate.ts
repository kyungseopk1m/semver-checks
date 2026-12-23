import { createActor, createMachine } from 'xstate';
createActor(createMachine({ initial: 'ready', states: { ready: {} } })).start();

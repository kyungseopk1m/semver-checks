import { EventEmitter } from 'eventemitter3';
const events = new EventEmitter<{ count: [number] }>();
events.on('count', n => n.toFixed());
export const sent: boolean = events.emit('count', 2);

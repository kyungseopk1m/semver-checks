import WebSocket from 'ws';
export const send = (socket: WebSocket) => socket.send('hello');

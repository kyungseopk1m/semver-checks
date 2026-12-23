import { Server } from 'socket.io';
new Server().on('connection', socket => socket.emit('ready'));

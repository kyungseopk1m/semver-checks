import { createConnection } from 'mysql2';
createConnection({ host: 'localhost' }).query('SELECT 1');

import { createLogger, format, transports, type Logger } from 'winston';
const log: Logger = createLogger({ format: format.combine(format.timestamp(), format.json()),
  transports: [new transports.Console({ level: 'info' })] });
export const child: Logger = log.child({ job: 1 });

import { XMLParser } from 'fast-xml-parser';
new XMLParser({ ignoreAttributes: false }).parse('<a/>');

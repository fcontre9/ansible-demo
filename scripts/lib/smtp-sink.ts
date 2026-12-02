import * as net from 'node:net';
import { pollUntil } from './poll.ts';

/**
 * Minimal in-process SMTP catch-all for test assertions: accepts every
 * message (no TLS, no AUTH) and keeps it in memory. The inttest exposes it to
 * the target through an SSH reverse tunnel, so services on the target deliver
 * to "localhost:1025" exactly as they would to a local relay.
 */
export interface ReceivedMail {
  readonly from: string;
  readonly to: readonly string[];
  /** Header names lower-cased; folded lines unfolded; encoded-words decoded. */
  readonly headers: ReadonlyMap<string, string>;
  readonly subject: string;
  readonly raw: string;
}

export interface SmtpSink {
  readonly port: number;
  readonly messages: readonly ReceivedMail[];
  waitFor(
    predicate: (mail: ReceivedMail) => boolean,
    timeoutMs: number,
  ): Promise<ReceivedMail>;
  close(): Promise<void>;
}

/** RFC 2047 encoded-words (=?charset?B|Q?text?=), UTF-8/ASCII only. */
function decodeEncodedWords(value: string): string {
  return value
    .replace(/\?=\s+=\?/g, '?==?')
    .replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_match, _charset: string, encoding: string, text: string) => {
      if (encoding.toUpperCase() === 'B') {
        return Buffer.from(text, 'base64').toString('utf8');
      }
      const bytes = text
        .replace(/_/g, ' ')
        .replace(/=([0-9A-Fa-f]{2})/g, (_hex, code: string) => String.fromCharCode(parseInt(code, 16)));
      return Buffer.from(bytes, 'latin1').toString('utf8');
    });
}

function parseHeaders(raw: string): Map<string, string> {
  const headers = new Map<string, string>();
  const end = raw.search(/\r?\n\r?\n/);
  const block = end === -1 ? raw : raw.slice(0, end);
  const unfolded = block.replace(/\r?\n[ \t]+/g, ' ');
  for (const line of unfolded.split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon > 0) {
      headers.set(line.slice(0, colon).trim().toLowerCase(), decodeEncodedWords(line.slice(colon + 1).trim()));
    }
  }
  return headers;
}

function addressOf(argument: string): string {
  const match = /<([^>]*)>/.exec(argument);
  return match != null ? match[1] : argument.split(/\s+/)[0] ?? '';
}

export async function startSmtpSink(port = 0, host = '127.0.0.1'): Promise<SmtpSink> {
  const messages: ReceivedMail[] = [];
  const sockets = new Set<net.Socket>();

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    socket.setEncoding('latin1');

    let buffer = '';
    let inData = false;
    let dataLines: string[] = [];
    let from = '';
    let to: string[] = [];
    const reply = (line: string): void => {
      socket.write(`${line}\r\n`);
    };

    reply('220 smtp-sink ESMTP ready');
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      let newline = buffer.indexOf('\n');
      while (newline !== -1) {
        const line = buffer.slice(0, newline).replace(/\r$/, '');
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf('\n');

        if (inData) {
          if (line === '.') {
            const raw = Buffer.from(dataLines.join('\r\n'), 'latin1').toString('utf8');
            const headers = parseHeaders(raw);
            messages.push({ from, to, headers, subject: headers.get('subject') ?? '', raw });
            inData = false;
            dataLines = [];
            from = '';
            to = [];
            reply('250 2.0.0 queued');
          } else {
            dataLines.push(line.startsWith('..') ? line.slice(1) : line);
          }
          continue;
        }

        const verb = line.split(' ', 1)[0].toUpperCase();
        const argument = line.slice(verb.length).trim();
        switch (verb) {
          case 'EHLO':
            socket.write('250-smtp-sink\r\n250 8BITMIME\r\n');
            break;
          case 'HELO':
          case 'NOOP':
            reply('250 OK');
            break;
          case 'MAIL':
            from = addressOf(argument.replace(/^FROM:/i, ''));
            to = [];
            reply('250 2.1.0 OK');
            break;
          case 'RCPT':
            to.push(addressOf(argument.replace(/^TO:/i, '')));
            reply('250 2.1.5 OK');
            break;
          case 'DATA':
            inData = true;
            dataLines = [];
            reply('354 end data with <CR><LF>.<CR><LF>');
            break;
          case 'RSET':
            from = '';
            to = [];
            reply('250 OK');
            break;
          case 'QUIT':
            reply('221 bye');
            socket.end();
            break;
          default:
            reply('502 5.5.2 command not implemented');
        }
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });
  const address = server.address();
  if (address == null || typeof address === 'string') {
    throw new Error('SMTP sink did not bind a TCP port');
  }

  return {
    port: address.port,
    messages,
    waitFor(predicate, timeoutMs) {
      return pollUntil('email received', async () => messages.find(predicate), {
        timeoutMs,
        intervalMs: 250,
      });
    },
    close() {
      for (const socket of sockets) {
        socket.destroy();
      }
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

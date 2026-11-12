/** Shared bits of the command-line tools. */
import { createInterface } from 'readline/promises';
import { stdin, stdout } from 'process';

export async function ask(question: string, def = ''): Promise<string> {
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    const a = (await rl.question(def ? `${question} [${def}]: ` : `${question}: `)).trim();
    return a || def;
  } finally {
    rl.close();
  }
}

/** Ask without echo (passwords). Falls back to a plain prompt when stdin is not a TTY. */
export async function askSecret(question: string): Promise<string> {
  if (!stdin.isTTY) return ask(question);
  stdout.write(`${question}: `);
  return new Promise((resolve) => {
    let value = '';
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    const onData = (ch: string) => {
      if (ch === '\r' || ch === '\n' || ch === '\u0004') {
        stdin.setRawMode(false); stdin.pause(); stdin.off('data', onData); stdout.write('\n'); resolve(value);
      } else if (ch === '\u0003') { process.exit(130); } else if (ch === '\u007f') { value = value.slice(0, -1); } else { value += ch; }
    };
    stdin.on('data', onData);
  });
}

export function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

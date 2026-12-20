import 'reflect-metadata';
import { Container } from 'inversify';
import { PassThrough } from 'node:stream';
import { CLI_TOKENS as T } from '../tokens';
import type { TerminalIO } from '../types';
import {
  TerminalRepository,
  type ITerminalRepository,
} from '../repositories/terminal.repository';

describe('local terminal', () => {
  let input: PassThrough & { isTTY?: boolean };
  let output: PassThrough;
  let terminal: ITerminalRepository;

  beforeEach(() => {
    const container = new Container();
    input = new PassThrough();
    output = new PassThrough();
    container.bind<TerminalIO>(T.TerminalIO).toConstantValue({ input, output });
    container
      .bind<ITerminalRepository>(T.TerminalRepository)
      .to(TerminalRepository);
    terminal = container.get<ITerminalRepository>(T.TerminalRepository);
  });

  test('piped input is not mistaken for a TTY', () => {
    expect(terminal.interactive()).toBe(false);
    input.isTTY = true;
    expect(terminal.interactive()).toBe(true);
  });

  test('releases stdin on menu selection without consuming host input', async () => {
    input.write('2\n');
    for await (const line of terminal.input()) {
      expect(line).toBe('2');
      break;
    }
    expect(input.listenerCount('data')).toBe(0);
    expect(input.destroyed).toBe(false);
    input.end('more\r\nlines\n');
    const lines = [];
    for await (const line of terminal.input()) lines.push(line);
    expect(lines).toEqual(['more', 'lines']);
  });

  test('a failed conversation can cancel an outstanding read without another keypress', async () => {
    const cancel = new AbortController();
    const reader = terminal.input(cancel.signal)[Symbol.asyncIterator]();
    const pending = reader.next();
    cancel.abort();
    await expect(pending).resolves.toMatchObject({ done: true });
    expect(input.listenerCount('data')).toBe(0);
    expect(input.destroyed).toBe(false);
  });

  test('keeps Unicode and line breaks but no terminal escape controls', () => {
    terminal.write('🪨\x1b[2J');
    terminal.write('hello\nworld\n');
    expect(output.read().toString()).toBe('🪨[2J\nhello\nworld\n');
  });
});

import 'reflect-metadata';
import { Container } from 'inversify';
import { CLI_TOKENS } from '../tokens';
import { CliHandler, type ICliHandler } from '../cli.handler';
import type { IDesktopService } from '../services/desktop.service';
import type { IArchiveService } from '../services/archive.service';
import type { ICliService } from '../services/cli.service';
import type { IRollingService } from '../services/rolling.service';
import type { Chat, ChatRequest, Host } from '../types';

const SESSION = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

describe('CliHandler', () => {
  let container: Container;
  let cli: jest.Mocked<ICliService>;
  let rolling: jest.Mocked<IRollingService>;
  let handler: ICliHandler;

  beforeEach(() => {
    container = new Container();
    cli = {
      help: jest.fn(() => 0),
      hosts: jest.fn(() => 0),
      history: jest.fn((_session: string, _turn?: number) => 0),
      resume: jest.fn(async (_asJson: boolean, _before?: string) => 0),
      selectHost: jest.fn(
        async (_resume: boolean): Promise<Host | undefined> => 'codex',
      ),
      chat: jest.fn(async (_request: ChatRequest) => 0),
    };
    rolling = {
      run: jest.fn(async (_chat: Chat) => 0),
    };
    container
      .bind<IArchiveService>(CLI_TOKENS.ArchiveService)
      .toConstantValue({ run: jest.fn(async () => 0) });
    container.bind<ICliService>(CLI_TOKENS.CliService).toConstantValue(cli);
    container
      .bind<IRollingService>(CLI_TOKENS.RollingService)
      .toConstantValue(rolling);
    container
      .bind<IDesktopService>(CLI_TOKENS.DesktopService)
      .toConstantValue({ run: jest.fn(async () => 0) });
    container.bind<ICliHandler>(CLI_TOKENS.CliHandler).to(CliHandler);
    handler = container.get<ICliHandler>(CLI_TOKENS.CliHandler);
  });

  test('desktop actions stay separate from chat', async () => {
    const desktop = container.get<IDesktopService>(CLI_TOKENS.DesktopService);
    for (const name of ['bridge', 'loom']) {
      await handler.run([name, '--private']);
      expect(desktop.run).toHaveBeenCalledWith({ name, action: 'private' });
      await expect(handler.run([name])).rejects.toThrow();
      await expect(handler.run([name, '--help'])).resolves.toBe(0);
    }
    await handler.run(['bridge', '--stop']);
    expect(desktop.run).toHaveBeenCalledWith({
      name: 'bridge',
      action: 'stop',
    });
    await expect(handler.run(['loom', '--stop'])).rejects.toThrow();
    await expect(
      handler.run(['bridge', '--private', 'extra']),
    ).rejects.toThrow();
    expect(cli.chat).not.toHaveBeenCalled();
  });

  test('archive stays local and rejects data on argv', async () => {
    await expect(handler.run(['archive'])).resolves.toBe(0);
    expect(
      container.get<IArchiveService>(CLI_TOKENS.ArchiveService).run,
    ).toHaveBeenCalledTimes(1);
    await expect(handler.run(['archive', 'query'])).rejects.toThrow();
    expect(cli.chat).not.toHaveBeenCalled();
  });

  test('dispatches help, hosts, history, and resume to the CLI service', async () => {
    await expect(handler.run(['help'])).resolves.toBe(0);
    await expect(handler.run(['hosts'])).resolves.toBe(0);
    await expect(handler.run(['history', SESSION])).resolves.toBe(0);
    await expect(
      handler.run(['history', SESSION, '--turn', '3']),
    ).resolves.toBe(0);
    await expect(handler.run(['resume'])).resolves.toBe(0);
    await expect(
      handler.run(['resume', '--json', '--before', 'n']),
    ).resolves.toBe(0);
    expect(cli.help).toHaveBeenCalledTimes(1);
    expect(cli.hosts).toHaveBeenCalledTimes(1);
    expect(cli.history).toHaveBeenCalledWith(SESSION, undefined);
    expect(cli.history).toHaveBeenCalledWith(SESSION, 3);
    expect(cli.resume).toHaveBeenCalledWith(false, undefined);
    expect(cli.resume).toHaveBeenCalledWith(true, 'n');
    expect(rolling.run).not.toHaveBeenCalled();
  });

  test('native chat and rolling dry-run stay on the CLI service', async () => {
    await handler.run(['chat', '--host', 'claude']);
    await handler.run(['chat', '--rolling', '--host', 'codex', '--dry-run']);
    expect(cli.chat).toHaveBeenCalledTimes(2);
    expect(cli.chat).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ host: 'claude', rolling: false }),
    );
    expect(cli.chat).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        host: 'codex',
        rolling: true,
        dryRun: true,
      }),
    );
    expect(rolling.run).not.toHaveBeenCalled();
    expect(cli.selectHost).not.toHaveBeenCalled();
  });

  test('live rolling with --host dispatches RollingService only', async () => {
    rolling.run.mockResolvedValueOnce(7);
    const status = await handler.run([
      'chat',
      '--rolling',
      '--host',
      'cursor',
      '--model',
      'test-model',
      '--session',
      SESSION,
      '--window-bytes',
      '8192',
    ]);
    expect(status).toBe(7);
    expect(cli.chat).not.toHaveBeenCalled();
    expect(cli.selectHost).not.toHaveBeenCalled();
    const chat = rolling.run.mock.calls[0]?.[0] as Chat;
    expect(chat).toEqual({
      host: 'cursor',
      model: 'test-model',
      rolling: true,
      resume: false,
      session: SESSION,
      windowBytes: 8192,
      dryRun: false,
    });
  });

  test('live rolling without --host selects then dispatches', async () => {
    cli.selectHost.mockResolvedValueOnce('claude');
    await handler.run(['chat', '--rolling', '--resume']);
    expect(cli.selectHost).toHaveBeenCalledWith(true);
    expect(rolling.run).toHaveBeenCalledWith({
      host: 'claude',
      rolling: true,
      resume: true,
      windowBytes: 32768,
      dryRun: false,
    });
    expect(cli.chat).not.toHaveBeenCalled();
  });

  test('quitting host selection skips rolling', async () => {
    cli.selectHost.mockResolvedValueOnce(undefined);
    await expect(handler.run(['chat', '--rolling'])).resolves.toBe(0);
    expect(rolling.run).not.toHaveBeenCalled();
  });

  test('validation errors throw before dispatch', async () => {
    await expect(handler.run(['chat', '--host', 'absent'])).rejects.toThrow(
      'Unknown host',
    );
    expect(cli.chat).not.toHaveBeenCalled();
    expect(rolling.run).not.toHaveBeenCalled();
  });
});

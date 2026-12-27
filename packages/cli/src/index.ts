import { extractGlobalOptions } from './args';
import {
  runBibCommand,
  runCiteCommand,
  runCollectionsCommand,
  runCreateCommand,
  runHighlightsCommand,
  runInitCommand,
  runNotesCommand,
  runSearchCommand,
  runSmartCollectionsCommand,
  runSourcesCommand,
  runStatusCommand,
  runTagsCommand,
} from './commands';
import { CLI_VERSION, getHelpText } from './help';
import { runLookupCommand } from './library';
import { CliError, type CliIo } from './types';
import { ProjectWorkspace } from './workspace';

export * from './pdf-anchor';
export * from './project-fs';
export * from './types';
export * from './workspace';

const groups = new Map([
  ['sources', runSourcesCommand],
  ['highlights', runHighlightsCommand],
  ['smart-collections', runSmartCollectionsCommand],
  ['collections', runCollectionsCommand],
  ['notes', runNotesCommand],
  ['tags', runTagsCommand],
]);
const readOnlyActions = new Set([
  'sources show',
  'sources text',
  'sources outline',
  'sources references',
  'highlights show',
  'smart-collections eval',
  'notes read',
]);
const commands = new Map([
  ['status', runStatusCommand],
  ['search', runSearchCommand],
  ['bib', runBibCommand],
  ['cite', runCiteCommand],
]);

export async function runCli(
  argv: readonly string[],
  io: CliIo = {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    cwd: process.cwd(),
    env: process.env,
  },
): Promise<number> {
  let jsonOutput = argv.includes('--json');
  try {
    const { globals, rest } = extractGlobalOptions(argv);
    jsonOutput = globals.json;

    if (globals.version) {
      if (globals.json) {
        io.stdout(
          `${JSON.stringify({ name: 'ziegel', version: CLI_VERSION })}\n`,
        );
      } else {
        io.stdout(`ziegel ${CLI_VERSION}\n`);
      }
      return 0;
    }

    const command = rest[0];
    const maybeSubcommand =
      command && groups.has(command) && rest[1] && !rest[1].startsWith('-')
        ? rest[1]
        : undefined;

    if (globals.help || !command || command === 'help') {
      const helpCmd = command === 'help' ? rest[1] : command;
      const helpSub = command === 'help' ? rest[2] : maybeSubcommand;
      const help = getHelpText(helpCmd, helpSub);
      io.stdout(globals.json ? `${JSON.stringify({ help })}\n` : help);
      return 0;
    }

    if (command === 'init' || command === 'agents-md' || command === 'create') {
      await (command === 'create' ? runCreateCommand : runInitCommand)(
        rest.slice(1),
        globals,
        io,
      );
      return 0;
    }
    if (command === 'sources' && maybeSubcommand === 'lookup') {
      await runLookupCommand(rest.slice(2), globals, io);
      return 0;
    }
    const group = groups.get(command);
    const single = commands.get(command);
    if (!group && !single)
      throw new CliError(
        `Unknown command: ${command}. Run "ziegel --help" for usage.`,
        2,
        'UNKNOWN_COMMAND',
      );
    const action = maybeSubcommand ?? 'list';
    if (group) getHelpText(command, action);
    const args = rest.slice(maybeSubcommand ? 2 : 1);
    const writable = group
      ? action !== 'list' && !readOnlyActions.has(`${command} ${action}`)
      : command === 'bib' &&
        args.some((a) => a === '-w' || a.startsWith('--write'));
    const workspace = await ProjectWorkspace.open(
      globals,
      io.cwd,
      io.env,
      writable,
    );
    try {
      if (group) await group(action, args, globals, io, workspace);
      else if (single) await single(args, globals, io, workspace);
      return 0;
    } finally {
      await workspace.close();
    }
  } catch (error: unknown) {
    const cliError =
      error instanceof CliError
        ? error
        : new CliError(
            error instanceof Error ? error.message : String(error),
            1,
          );
    if (jsonOutput) {
      io.stderr(
        `${JSON.stringify(
          {
            ok: false,
            error: cliError.message,
            code:
              cliError.code ??
              (cliError.exitCode === 2 ? 'USAGE' : 'COMMAND_FAILED'),
          },
          null,
          2,
        )}\n`,
      );
    } else {
      io.stderr(`Error: ${cliError.message}\n`);
    }
    return cliError.exitCode;
  }
}

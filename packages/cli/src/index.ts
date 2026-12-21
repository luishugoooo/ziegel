import { extractGlobalOptions } from './args';
import {
  runBibCommand,
  runCollectionsCommand,
  runHighlightsCommand,
  runInitCommand,
  runNotesCommand,
  runSearchCommand,
  runSmartCollectionsCommand,
  runSourcesCommand,
  runStatusCommand,
} from './commands';
import { CLI_VERSION, getHelpText } from './help';
import { CliError, type CliIo } from './types';

export * from './pdf-anchor';
export * from './project-fs';
export * from './types';
export * from './workspace';

const SUBCOMMAND_GROUPS = new Set([
  'sources',
  'highlights',
  'smart-collections',
  'collections',
  'notes',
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
  let jsonOutput = false;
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
      command &&
      SUBCOMMAND_GROUPS.has(command) &&
      rest[1] &&
      !rest[1].startsWith('-')
        ? rest[1]
        : undefined;

    if (globals.help || !command || command === 'help') {
      const helpCmd = command === 'help' ? rest[1] : command;
      const helpSub = command === 'help' ? rest[2] : maybeSubcommand;
      io.stdout(getHelpText(helpCmd, helpSub));
      return 0;
    }

    switch (command) {
      case 'status':
        await runStatusCommand(rest.slice(1), globals, io);
        return 0;
      case 'init':
      case 'agents-md':
        await runInitCommand(rest.slice(1), globals, io);
        return 0;
      case 'sources':
        await runSourcesCommand(
          maybeSubcommand,
          rest.slice(maybeSubcommand ? 2 : 1),
          globals,
          io,
        );
        return 0;
      case 'highlights':
        await runHighlightsCommand(
          maybeSubcommand,
          rest.slice(maybeSubcommand ? 2 : 1),
          globals,
          io,
        );
        return 0;
      case 'smart-collections':
        await runSmartCollectionsCommand(
          maybeSubcommand,
          rest.slice(maybeSubcommand ? 2 : 1),
          globals,
          io,
        );
        return 0;
      case 'collections':
        await runCollectionsCommand(
          maybeSubcommand,
          rest.slice(maybeSubcommand ? 2 : 1),
          globals,
          io,
        );
        return 0;
      case 'notes':
        await runNotesCommand(
          maybeSubcommand,
          rest.slice(maybeSubcommand ? 2 : 1),
          globals,
          io,
        );
        return 0;
      case 'search':
        await runSearchCommand(rest.slice(1), globals, io);
        return 0;
      case 'bib':
        await runBibCommand(rest.slice(1), globals, io);
        return 0;
      default:
        throw new CliError(
          `Unknown command: ${command}. Run "ziegel --help" for usage.`,
          2,
          'UNKNOWN_COMMAND',
        );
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
            ...(cliError.code ? { code: cliError.code } : {}),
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

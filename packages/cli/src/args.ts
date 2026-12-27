import { CliError, type GlobalOptions } from './types';

export interface FlagSpec {
  type: 'boolean' | 'string';
  short?: string;
  multiple?: boolean;
}

export type FlagSchema = Record<string, FlagSpec>;

export interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string | boolean | string[]>;
}

const GLOBAL_BOOLEAN_FLAGS = new Set([
  'json',
  'standalone',
  'force',
  'help',
  'version',
]);
const GLOBAL_VALUE_FLAGS = new Set(['project', 'bridge-url', 'bridge-token']);

export function extractGlobalOptions(argv: readonly string[]): {
  globals: GlobalOptions;
  rest: string[];
} {
  const globals: GlobalOptions = {
    json: false,
    standalone: false,
    force: false,
    help: false,
    version: false,
  };
  const rest: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      rest.push(...argv.slice(i));
      break;
    }
    if (arg === '-h' || arg === '-V') {
      globals[arg === '-h' ? 'help' : 'version'] = true;
      continue;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const name = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
      if (GLOBAL_VALUE_FLAGS.has(name)) {
        const value = eq >= 0 ? arg.slice(eq + 1) : argv[++i];
        if (!value?.trim() || (eq < 0 && value.startsWith('-'))) {
          throw new CliError(`Option --${name} requires a value.`, 2);
        }
        if (name === 'project') globals.project = value;
        else if (name === 'bridge-url') globals.bridgeUrl = value;
        else if (name === 'bridge-token') globals.bridgeToken = value;
        continue;
      }
      if (GLOBAL_BOOLEAN_FLAGS.has(name)) {
        const value = eq < 0 ? 'true' : arg.slice(eq + 1);
        if (!['true', 'false', '1', '0'].includes(value))
          throw new CliError(`Invalid boolean value for --${name}`, 2);
        globals[name as 'help' | 'json' | 'version' | 'standalone' | 'force'] =
          value === 'true' || value === '1';
        continue;
      }
    }
    rest.push(arg);
  }

  return { globals, rest };
}

export function parseCommandArgs(
  args: readonly string[],
  schema: FlagSchema,
): ParsedArgs {
  const shortToLong = new Map<string, string>();
  for (const [name, spec] of Object.entries(schema)) {
    if (spec.short) shortToLong.set(spec.short, name);
  }

  const positionals: string[] = [];
  const flags: Record<string, string | boolean | string[]> =
    Object.create(null);

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (!arg.startsWith('-') || arg === '-') {
      positionals.push(arg);
      continue;
    }

    let name: string;
    let inlineValue: string | undefined;

    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq >= 0) {
        name = arg.slice(2, eq);
        inlineValue = arg.slice(eq + 1);
      } else {
        name = arg.slice(2);
      }
    } else {
      const short = arg.slice(1);
      if (short.length === 1) {
        const mapped = shortToLong.get(short);
        if (!mapped) {
          throw new CliError(`Unknown option: -${short}`, 2);
        }
        name = mapped;
      } else {
        const mapped = shortToLong.get(short[0]);
        if (!mapped) {
          throw new CliError(`Unknown option: ${arg}`, 2);
        }
        name = mapped;
        inlineValue = short.slice(1);
      }
    }

    const spec = schema[name];
    if (!Object.hasOwn(schema, name)) {
      throw new CliError(`Unknown option: --${name}`, 2);
    }

    if (!spec.multiple && Object.hasOwn(flags, name))
      throw new CliError(`Option --${name} may only be specified once.`, 2);
    if (spec.type === 'boolean') {
      if (inlineValue !== undefined) {
        if (inlineValue === 'true' || inlineValue === '1') flags[name] = true;
        else if (inlineValue === 'false' || inlineValue === '0')
          flags[name] = false;
        else
          throw new CliError(
            `Invalid boolean value for --${name}: ${inlineValue}`,
            2,
          );
      } else {
        flags[name] = true;
      }
      continue;
    }

    const value = inlineValue !== undefined ? inlineValue : args[++i];
    if (
      value === undefined ||
      (inlineValue === undefined && /^-(?:-|[a-zA-Z])/.test(value))
    ) {
      throw new CliError(`Option --${name} requires a value.`, 2);
    }
    if (spec.multiple) {
      const current = flags[name];
      if (Array.isArray(current)) current.push(value);
      else flags[name] = [value];
    } else {
      flags[name] = value;
    }
  }

  return { positionals, flags };
}

export function stringFlag(
  parsed: ParsedArgs,
  name: string,
): string | undefined {
  const value = parsed.flags[name];
  return typeof value === 'string' ? value : undefined;
}

export function stringListFlag(parsed: ParsedArgs, name: string): string[] {
  const value = parsed.flags[name];
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') return [value];
  return [];
}

export function booleanFlag(parsed: ParsedArgs, name: string): boolean {
  return parsed.flags[name] === true;
}

export function intFlag(parsed: ParsedArgs, name: string): number | undefined {
  const raw = stringFlag(parsed, name);
  if (raw === undefined) return undefined;
  const num = Number(raw);
  if (
    !/^[0-9]+$/.test(raw) ||
    !Number.isSafeInteger(num) ||
    (name === 'page' && num < 1)
  ) {
    throw new CliError(
      `Option --${name} must be a ${name === 'page' ? 'positive' : 'non-negative'} integer: ${raw}`,
      2,
    );
  }
  return num;
}

export function noPositionals(parsed: ParsedArgs) {
  if (parsed.positionals.length)
    throw new CliError(`Unexpected argument: ${parsed.positionals[0]}`, 2);
}

export const windowFlags = {
  limit: { type: 'string', short: 'l' },
  offset: { type: 'string' },
} as const;
export function windowResults<T>(
  items: T[],
  parsed: ParsedArgs,
  defaultLimit?: number,
) {
  const offset = intFlag(parsed, 'offset') ?? 0;
  const limit = intFlag(parsed, 'limit') ?? defaultLimit;
  return items.slice(offset, limit === undefined ? undefined : offset + limit);
}

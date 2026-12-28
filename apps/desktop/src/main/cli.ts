import { installCliLockSignalHandlers, runCli } from '@ziegel/cli';

installCliLockSignalHandlers();
void runCli(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Error: ${message}\n`);
    process.exitCode = 1;
  },
);

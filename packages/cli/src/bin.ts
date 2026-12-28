#!/usr/bin/env bun
import { runCli } from './index';
import { installCliLockSignalHandlers } from './workspace-fs';

installCliLockSignalHandlers();
const code = await runCli(process.argv.slice(2));
process.exitCode = code;

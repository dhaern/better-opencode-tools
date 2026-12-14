import { release } from 'node:os';
import { join } from 'node:path';

// PowerShell discovery uses the caller's own sync or supervised probe.
export function defaultZipCommand(): string | undefined {
  if (process.platform !== 'win32') return 'unzip';
  const build = Number.parseInt(release().split('.')[2] ?? '', 10);
  if (build >= 17134 && process.env.SystemRoot)
    return join(process.env.SystemRoot, 'System32', 'tar.exe');
}

export function zipProbe(command: string, unzipFlag: string) {
  switch (command) {
    case 'unzip':
      return {
        args: [unzipFlag],
        error: 'ripgrep auto-install requires unzip to extract zip archives.',
      };
    case 'pwsh':
    case 'powershell':
      return {
        args:
          command === 'pwsh'
            ? ['-v']
            : ['-Command', '$PSVersionTable.PSVersion.ToString()'],
        error: `ripgrep auto-install requires ${command === 'pwsh' ? 'pwsh' : 'PowerShell'} to extract zip archives on this Windows host.`,
      };
    default:
      return {
        args: ['--version'],
        error:
          'ripgrep auto-install requires tar on this Windows host to extract zip archives.',
      };
  }
}

export function zipArgs(
  command: string,
  archive: string,
  dir: string,
): string[] {
  if (command === 'unzip') return [command, '-o', archive, '-d', dir];
  if (command !== 'pwsh' && command !== 'powershell')
    return [command, '-xf', archive, '-C', dir];
  const quote = (file: string) => file.replace(/'/g, "''");
  return [
    command,
    '-Command',
    `Expand-Archive -Path '${quote(archive)}' -DestinationPath '${quote(dir)}' -Force`,
  ];
}

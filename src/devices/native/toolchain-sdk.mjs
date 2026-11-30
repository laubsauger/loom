import { spawnSync } from 'node:child_process';
import process from 'node:process';

/**
 * Compile against the SDK that belongs to the selected toolchain.
 *
 * A bare `clang++` takes the Command Line Tools SDK even when `xcode-select` names Xcode.
 * After an OS update the two can differ: Xcode 26.6's linker cannot read the 27.2 SDK
 * (`tapi error: unknown architecture arm64e.x1-macos`) and every native build fails.
 * `xcrun --sdk macosx` answers from the selected toolchain, so the pair always matches.
 * An SDKROOT the caller already set is kept.
 */
export function useToolchainSdk() {
  if (process.env.SDKROOT) return process.env.SDKROOT;
  const result = spawnSync('xcrun', ['--sdk', 'macosx', '--show-sdk-path'], { encoding: 'utf8', timeout: 60000 });
  if (result.error) throw result.error;
  const path = result.status === 0 ? result.stdout.trim() : '';
  if (!path) throw new Error(`No macOS SDK for the selected toolchain: ${result.stderr.trim() || result.status}`);
  process.env.SDKROOT = path;
  return path;
}

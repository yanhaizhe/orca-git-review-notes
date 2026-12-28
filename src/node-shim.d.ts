declare const process: {
  env: Record<string, string | undefined>
  platform: string
  getuid?: () => number
  pid: number
  kill(pid: number, signal: 0): boolean
}

declare module 'node:crypto' {
  export function randomBytes(size: number): { toString(encoding: 'hex'): string }
  export function createHash(algorithm: string): {
    update(data: string | Uint8Array, encoding?: string): {
      digest(encoding: 'hex'): string
    }
  }
}

declare module 'node:fs' {
  export interface FSWatcher {
    close(): void
    on(event: string, listener: (...args: unknown[]) => void): this
  }
  export function watch(
    filename: string,
    listener?: (eventType: string, filename: string | null) => void
  ): FSWatcher
}

declare module 'node:fs/promises' {
  export interface Dirent {
    readonly name: string
    isDirectory(): boolean
    isFile(): boolean
  }
  export interface Stats {
    readonly size: number
    readonly mtimeMs: number
    readonly uid: number
    readonly mode: number
    isFile(): boolean
    isDirectory(): boolean
    isSocket(): boolean
    isSymbolicLink(): boolean
  }
  export function lstat(path: string): Promise<Stats>
  export function realpath(path: string): Promise<string>
  export function symlink(target: string, path: string): Promise<void>
  export function mkdir(path: string, options?: { recursive?: boolean }): Promise<string | undefined>
  export function mkdtemp(prefix: string): Promise<string>
  export function readdir(path: string): Promise<string[]>
  export function readdir(path: string, options: { withFileTypes: true }): Promise<Dirent[]>
  export function readFile(path: string, encoding: 'utf8'): Promise<string>
  export function writeFile(path: string, data: string, encoding: 'utf8'): Promise<void>
  export function rename(oldPath: string, newPath: string): Promise<void>
  export function rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>
  export function rmdir(path: string): Promise<void>
  export function stat(path: string): Promise<Stats>
}

declare module 'node:path' {
  export const sep: string
  export function basename(path: string): string
  export function dirname(path: string): string
  export function extname(path: string): string
  export function join(...paths: string[]): string
  export function normalize(path: string): string
  export function relative(from: string, to: string): string
  export function resolve(...paths: string[]): string
}

declare module 'node:os' {
  export function tmpdir(): string
  export function homedir(): string
}

declare module 'node:net' {
  export interface Socket {
    setEncoding(encoding: 'utf8'): void
    once(event: 'error' | 'close' | 'connect', handler: () => void): void
    on(event: 'data', handler: (chunk: string) => void): void
    write(message: string): void
    destroy(): void
  }
  export function createConnection(endpoint: string): Socket
}

declare module 'node:child_process' {
  export interface ExecFileOptions {
    cwd?: string
    timeout?: number
    maxBuffer?: number
  }
  export function execFile(
    file: string,
    args: readonly string[],
    options: ExecFileOptions,
    callback: (error: Error | null, stdout: string, stderr: string) => void
  ): void
}

declare module 'node:util' {
  export function promisify(
    fn: typeof import('node:child_process').execFile
  ): (
    file: string,
    args: readonly string[],
    options?: import('node:child_process').ExecFileOptions
  ) => Promise<{ stdout: string; stderr: string }>
}

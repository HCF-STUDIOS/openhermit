import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import {
  lstat,
  mkdir,
  open as fsOpen,
  readlink,
  readdir,
  type FileHandle,
  realpath,
  stat as fsStat,
  unlink,
} from 'node:fs/promises';
import path from 'node:path';

import { NotFoundError, ValidationError } from '@openhermit/shared';

// ── Types ────────────────────────────────────────────────────────────────

export type FileWriteMode = 'create' | 'overwrite' | 'append';

export interface DirEntry {
  name: string;
  type: 'file' | 'directory' | 'other';
  size?: number;
}

export interface FileStat {
  type: 'file' | 'directory' | 'other';
  size: number;
  /** ISO timestamp of last modification. */
  mtime: string;
}

export interface FileReadResult {
  /** Raw bytes. Encode for transport at the tool layer. */
  data: Buffer;
}

export interface FileBackend {
  /**
   * Read a file. Paths are interpreted as the agent sees them inside the
   * sandbox (container-side). Throws if the path doesn't exist.
   */
  read(filePath: string): Promise<FileReadResult>;
  write(filePath: string, data: Buffer, mode: FileWriteMode): Promise<void>;
  list(dirPath: string): Promise<DirEntry[]>;
  /** Returns null if the path does not exist. */
  stat(filePath: string): Promise<FileStat | null>;
  delete(filePath: string): Promise<void>;
}

// ── Shared helpers ───────────────────────────────────────────────────────

/** Map a fs.stat to our DirEntry/FileStat type tag. */
const fileTypeOf = (s: { isFile(): boolean; isDirectory(): boolean }): 'file' | 'directory' | 'other' =>
  s.isFile() ? 'file' : s.isDirectory() ? 'directory' : 'other';

/** Reject empty / relative / traversal-y paths. We require absolute, normalised. */
export const requireAbsolutePath = (p: string): string => {
  if (!p || typeof p !== 'string') {
    throw new ValidationError('path must be a non-empty string.');
  }
  if (!path.posix.isAbsolute(p)) {
    throw new ValidationError(`path must be absolute (got "${p}").`);
  }
  const normalised = path.posix.normalize(p);
  if (normalised.includes('/../')) {
    throw new ValidationError(`path must not contain ".." segments (got "${p}").`);
  }
  return normalised;
};

// ── HostFileBackend ──────────────────────────────────────────────────────

/**
 * Operates directly on a local filesystem rooted at `root`.
 * Used by:
 *   - the `host` exec backend (root = agentHome)
 *   - the `docker` exec backend with bind-mount (root = workspaceDir on host,
 *     mapped to agentHome inside the container)
 *
 * The agent always speaks in container-side paths (e.g. `/root/foo`); this
 * class translates them to host paths via `containerRoot` → `hostRoot`.
 */
export class HostFileBackend implements FileBackend {
  private realHostRoot: string | null = null;

  constructor(
    private readonly hostRoot: string,
    private readonly containerRoot: string,
  ) {}

  private async getRealHostRoot(): Promise<string> {
    if (this.realHostRoot === null) {
      this.realHostRoot = await realpath(this.hostRoot);
    }
    return this.realHostRoot;
  }

  /** Translate a container-side path to a host-side absolute path. */
  private translate(containerPath: string): string {
    const abs = requireAbsolutePath(containerPath);
    if (abs !== this.containerRoot && !abs.startsWith(`${this.containerRoot}/`)) {
      throw new ValidationError(
        `path "${abs}" is outside the sandbox root "${this.containerRoot}". File tools only see paths under the agent's home; for system files use exec.`,
      );
    }
    if (this.hostRoot === this.containerRoot) {
      return abs;
    }
    const rel = abs === this.containerRoot ? '' : abs.slice(this.containerRoot.length + 1);
    return rel ? path.join(this.hostRoot, rel) : this.hostRoot;
  }

  /**
   * Translate + realpath boundary check. Resolves symlinks and verifies
   * the real path still falls within hostRoot, preventing symlink escape.
   * For write operations on new files, checks the parent directory instead.
   */
  private async resolve(containerPath: string, mustExist = true): Promise<string> {
    const hostPath = this.translate(containerPath);
    const root = await this.getRealHostRoot();
    let real: string;
    try {
      real = await realpath(hostPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT' || mustExist) throw err;
      // Target doesn't exist yet. A dangling symlink lands here too (realpath
      // fails on its missing target) but a write would follow it out of the
      // root, so refuse any symlink at the final component.
      const own = await lstat(hostPath).catch(() => undefined);
      if (own?.isSymbolicLink()) {
        throw new ValidationError('path is a symlink to a missing target; refusing to write through it.');
      }
      // Check the nearest EXISTING ancestor, not just the immediate parent:
      // with `a/link/new/file` where `link` points outside the root, the
      // parent `a/link/new` doesn't exist and mkdir -p would create it on
      // the far side of the link.
      await this.assertNearestAncestorInside(path.dirname(hostPath), root);
      return hostPath;
    }
    this.assertInsideRoot(real, root, 'path resolves outside the sandbox root (symlink escape detected).');
    return real;
  }

  private assertInsideRoot(real: string, root: string, message: string): void {
    if (real !== root && !real.startsWith(`${root}/`)) {
      throw new ValidationError(message);
    }
  }

  private async assertNearestAncestorInside(dir: string, root: string): Promise<void> {
    let current = dir;
    for (;;) {
      try {
        const realDir = await realpath(current);
        this.assertInsideRoot(
          realDir,
          root,
          'path resolves outside the sandbox root (symlink escape in parent directory).',
        );
        return;
      } catch (err) {
        if (err instanceof ValidationError) throw err;
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        const up = path.dirname(current);
        if (up === current) return;
        current = up;
      }
    }
  }

  async read(filePath: string): Promise<FileReadResult> {
    const resolved = await this.resolve(filePath);
    try {
      const handle = await this.openVerified(resolved, fsConstants.O_RDONLY);
      try {
        return { data: await handle.readFile() };
      } finally {
        await handle.close();
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new NotFoundError(`File not found: ${filePath}`);
      }
      throw err;
    }
  }

  async write(filePath: string, data: Buffer, mode: FileWriteMode): Promise<void> {
    const resolved = await this.resolve(filePath, false);
    await mkdir(path.dirname(resolved), { recursive: true });
    // Re-check after mkdir: a dangling-symlink path component (or a swap
    // since resolve) could have redirected the created directories.
    this.assertInsideRoot(
      await realpath(path.dirname(resolved)),
      await this.getRealHostRoot(),
      'path resolves outside the sandbox root (symlink escape in parent directory).',
    );
    // Open WITHOUT truncating, verify where the descriptor really landed,
    // and only then modify the file. O_NOFOLLOW guards the final component;
    // openVerified() catches a parent directory swapped for a symlink
    // between the checks above and the open (Node has no openat()).
    const { O_WRONLY, O_CREAT, O_APPEND, O_EXCL } = fsConstants;
    let handle: FileHandle;
    if (mode === 'create') {
      try {
        handle = await this.openVerified(resolved, O_WRONLY | O_CREAT | O_EXCL);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
          throw new ValidationError(`File already exists (mode=create): ${filePath}`);
        }
        throw err;
      }
    } else if (mode === 'append') {
      handle = await this.openVerified(resolved, O_WRONLY | O_CREAT | O_APPEND);
    } else {
      handle = await this.openVerified(resolved, O_WRONLY | O_CREAT);
    }
    try {
      if (mode === 'overwrite') await handle.truncate(0);
      await handle.writeFile(data);
    } finally {
      await handle.close();
    }
  }

  /**
   * Open `resolved` with O_NOFOLLOW, then confirm the opened descriptor is
   * inside the sandbox root. On Linux the kernel's /proc/self/fd link gives
   * the descriptor's true path; elsewhere the re-resolved path must be inside
   * the root AND be the very inode we opened (a swap-and-swap-back race
   * yields a different inode). On failure the handle is closed and nothing
   * is read or written through it.
   */
  private async openVerified(resolved: string, flags: number): Promise<FileHandle> {
    const handle = await fsOpen(resolved, flags | (fsConstants.O_NOFOLLOW ?? 0), 0o644);
    try {
      const root = await this.getRealHostRoot();
      const escape = 'path resolves outside the sandbox root (symlink escape in parent directory).';
      let fdPath: string | undefined;
      if (process.platform === 'linux') {
        fdPath = await readlink(`/proc/self/fd/${handle.fd}`).catch(() => undefined);
      }
      if (fdPath !== undefined) {
        this.assertInsideRoot(fdPath, root, escape);
      } else {
        const real = await realpath(resolved);
        this.assertInsideRoot(real, root, escape);
        const [opened, current] = await Promise.all([handle.stat(), fsStat(real)]);
        if (opened.dev !== current.dev || opened.ino !== current.ino) {
          throw new ValidationError(`Access denied: ${escape}`);
        }
      }
      return handle;
    } catch (err) {
      await handle.close().catch(() => {});
      throw err;
    }
  }

  async list(dirPath: string): Promise<DirEntry[]> {
    const resolved = await this.resolve(dirPath);
    let entries;
    try {
      entries = await readdir(resolved, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new NotFoundError(`Directory not found: ${dirPath}`);
      }
      if ((err as NodeJS.ErrnoException).code === 'ENOTDIR') {
        throw new ValidationError(`Not a directory: ${dirPath}`);
      }
      throw err;
    }
    const result: DirEntry[] = [];
    for (const e of entries) {
      const entryPath = path.join(resolved, e.name);
      let size: number | undefined;
      if (e.isFile()) {
        try {
          size = (await fsStat(entryPath)).size;
        } catch {
          // skip — entry may have been removed between readdir and stat
        }
      }
      result.push({
        name: e.name,
        type: fileTypeOf(e),
        ...(size !== undefined ? { size } : {}),
      });
    }
    return result;
  }

  async stat(filePath: string): Promise<FileStat | null> {
    let resolved: string;
    try {
      resolved = await this.resolve(filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
    try {
      const s = await fsStat(resolved);
      return {
        type: fileTypeOf(s),
        size: s.size,
        mtime: s.mtime.toISOString(),
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }

  async delete(filePath: string): Promise<void> {
    const resolved = await this.resolve(filePath);
    try {
      await unlink(resolved);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new NotFoundError(`File not found: ${filePath}`);
      }
      if ((err as NodeJS.ErrnoException).code === 'EISDIR') {
        throw new ValidationError(`Refusing to delete a directory (file_delete is single-file only): ${filePath}`);
      }
      throw err;
    }
  }
}

// ── E2BFileBackend ───────────────────────────────────────────────────────

/**
 * Delegates to the e2b SDK's `sandbox.files.*` methods.
 * The sandbox handle is lazily provided after `ensure()`.
 */
export class E2BFileBackend implements FileBackend {
  /** Single source of truth for the live sandbox handle lives on the
   * E2BExecBackend; we read it through this getter so invalidation in
   * either place is visible to both without a sync step. */
  getSandbox: (() => import('e2b').Sandbox | null) | null = null;
  ensureSandbox: (() => Promise<void>) | null = null;
  /** Called when an operation surfaces a `SandboxNotFoundError`, so the
   * exec backend can drop its cached handle and let the next call
   * re-`ensure()` (which triggers connect → auto-resume, or create). */
  invalidate: (() => void) | null = null;

  private get sb(): import('e2b').Sandbox {
    const sb = this.getSandbox?.() ?? null;
    if (!sb) throw new ValidationError('E2B sandbox is not connected. Call ensure() first.');
    return sb;
  }

  private async ready(): Promise<void> {
    if (!this.getSandbox?.() && this.ensureSandbox) await this.ensureSandbox();
  }

  private async withInvalidate<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      const { SandboxNotFoundError } = await import('e2b');
      if (err instanceof SandboxNotFoundError) this.invalidate?.();
      throw err;
    }
  }

  async read(filePath: string): Promise<FileReadResult> {
    requireAbsolutePath(filePath);
    await this.ready();
    return this.withInvalidate(async () => {
      const bytes = await this.sb.files.read(filePath, { format: 'bytes' });
      return { data: Buffer.from(bytes) };
    });
  }

  async write(filePath: string, data: Buffer, mode: FileWriteMode): Promise<void> {
    requireAbsolutePath(filePath);
    await this.ready();
    return this.withInvalidate(async () => {
      if (mode === 'create') {
        const exists = await this.sb.files.exists(filePath);
        if (exists) throw new ValidationError(`File already exists (mode=create): ${filePath}`);
      }
      if (mode === 'append') {
        let existing = Buffer.alloc(0);
        try {
          const bytes = await this.sb.files.read(filePath, { format: 'bytes' });
          existing = Buffer.from(bytes);
        } catch {
          // File doesn't exist — append acts like create.
        }
        const buf = Buffer.concat([existing, data]);
        const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
        await this.sb.files.write(filePath, ab);
      } else {
        const ab = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
        await this.sb.files.write(filePath, ab);
      }
    });
  }

  async list(dirPath: string): Promise<DirEntry[]> {
    requireAbsolutePath(dirPath);
    await this.ready();
    return this.withInvalidate(async () => {
      const entries = await this.sb.files.list(dirPath);
      return entries.map((e) => ({
        name: e.name,
        type: e.type === 'dir' ? 'directory' as const : e.type === 'file' ? 'file' as const : 'other' as const,
        ...(e.type === 'file' ? { size: e.size } : {}),
      }));
    });
  }

  async stat(filePath: string): Promise<FileStat | null> {
    requireAbsolutePath(filePath);
    await this.ready();
    try {
      return await this.withInvalidate(async () => {
        const info = await this.sb.files.getInfo(filePath);
        return {
          type: info.type === 'dir' ? 'directory' : info.type === 'file' ? 'file' : 'other',
          size: info.size,
          mtime: info.modifiedTime ? info.modifiedTime.toISOString() : new Date().toISOString(),
        };
      });
    } catch (err) {
      const { SandboxNotFoundError } = await import('e2b');
      if (err instanceof SandboxNotFoundError) throw err;
      return null;
    }
  }

  async delete(filePath: string): Promise<void> {
    requireAbsolutePath(filePath);
    await this.ready();
    return this.withInvalidate(async () => {
      await this.sb.files.remove(filePath);
    });
  }
}

// ── DaytonaFileBackend ───────────────────────────────────────────────────

/**
 * Delegates to `sandbox.fs.*` methods.
 * The sandbox handle is lazily provided after `ensure()`.
 */
export class DaytonaFileBackend implements FileBackend {
  sandbox: import('@daytonaio/sdk').Sandbox | null = null;
  ensureSandbox: (() => Promise<void>) | null = null;

  private get sb(): import('@daytonaio/sdk').Sandbox {
    if (!this.sandbox) throw new ValidationError('Daytona sandbox is not connected. Call ensure() first.');
    return this.sandbox;
  }

  private async ready(): Promise<void> {
    if (!this.sandbox && this.ensureSandbox) await this.ensureSandbox();
  }

  async read(filePath: string): Promise<FileReadResult> {
    requireAbsolutePath(filePath);
    await this.ready();
    const raw = await this.sb.fs.downloadFile(filePath);
    return { data: Buffer.from(raw) };
  }

  async write(filePath: string, data: Buffer, mode: FileWriteMode): Promise<void> {
    requireAbsolutePath(filePath);
    await this.ready();
    const dir = path.posix.dirname(filePath);
    if (dir !== '/') {
      try { await this.sb.fs.createFolder(dir, '755'); } catch { /* may exist */ }
    }
    if (mode === 'create') {
      try {
        await this.sb.fs.getFileDetails(filePath);
        throw new ValidationError(`File already exists (mode=create): ${filePath}`);
      } catch (err) {
        if (err instanceof ValidationError) throw err;
      }
    }
    if (mode === 'append') {
      let existing = Buffer.alloc(0);
      try {
        const raw = await this.sb.fs.downloadFile(filePath);
        existing = Buffer.from(raw);
      } catch {
        // File doesn't exist — append acts like create.
      }
      await this.sb.fs.uploadFile(Buffer.concat([existing, data]), filePath);
    } else {
      await this.sb.fs.uploadFile(data, filePath);
    }
  }

  async list(dirPath: string): Promise<DirEntry[]> {
    requireAbsolutePath(dirPath);
    await this.ready();
    const entries = await this.sb.fs.listFiles(dirPath);
    return entries.map((e) => ({
      name: e.name,
      type: e.isDir ? 'directory' as const : 'file' as const,
      ...(!e.isDir ? { size: e.size } : {}),
    }));
  }

  async stat(filePath: string): Promise<FileStat | null> {
    requireAbsolutePath(filePath);
    await this.ready();
    try {
      const info = await this.sb.fs.getFileDetails(filePath);
      return {
        type: info.isDir ? 'directory' : 'file',
        size: info.size,
        mtime: info.modTime,
      };
    } catch {
      return null;
    }
  }

  async delete(filePath: string): Promise<void> {
    requireAbsolutePath(filePath);
    await this.ready();
    await this.sb.fs.deleteFile(filePath);
  }
}

// ── TenkiFileBackend ─────────────────────────────────────────────────────

export const toTenkiFsPath = (agentHome: string, filePath: string): string => {
  const absolute = requireAbsolutePath(filePath);
  const root = path.posix.normalize(agentHome);
  if (absolute === root) return '.';
  if (!absolute.startsWith(`${root}/`)) {
    throw new ValidationError(`path "${absolute}" is outside the Tenki workdir "${root}".`);
  }
  return absolute.slice(root.length + 1);
};

export const ensureTenkiDirectories = async (
  session: import('@tenkicloud/sandbox').Session,
  directories: string[],
): Promise<void> => {
  let stderr = '';
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const result = await session.run(['mkdir', '-p', '--', ...directories]);
    if (result.exitCode === 0) return;
    stderr = new TextDecoder().decode(result.stderr);
    if (attempt < 4) {
      await new Promise<void>((resolve) => setTimeout(resolve, 200 * 2 ** attempt));
    }
  }
  throw new Error(`Tenki mkdir failed after readiness retries: ${stderr}`);
};

const isTenkiFileNotFound = async (error: unknown): Promise<boolean> => {
  const { FileNotFoundError } = await import('@tenkicloud/sandbox');
  return error instanceof FileNotFoundError ||
    (error instanceof Error && error.name === 'FileNotFoundError');
};

/**
 * Delegates to the Tenki sandbox SDK: `session.readFile`/`writeFile` for byte
 * IO and the `list`/`stat`/`remove` helpers for directory ops. The session
 * handle is lazily provided after `ensure()`.
 */
export class TenkiFileBackend implements FileBackend {
  getSession: (() => import('@tenkicloud/sandbox').Session | null) | null = null;
  ensureSession: (() => Promise<void>) | null = null;
  invalidate: (() => void) | null = null;

  constructor(private readonly agentHome = '/home/tenki') {}

  private get session(): import('@tenkicloud/sandbox').Session {
    const s = this.getSession?.() ?? null;
    if (!s) throw new ValidationError('Tenki session is not connected. Call ensure() first.');
    return s;
  }

  private async ready(): Promise<void> {
    if (!this.getSession?.() && this.ensureSession) await this.ensureSession();
  }

  private async withInvalidate<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (!(await isTenkiFileNotFound(error)) && !(error instanceof ValidationError)) {
        this.invalidate?.();
      }
      throw error;
    }
  }

  private static input(data: Buffer): ReadableStream<Uint8Array> {
    return new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(data);
        controller.close();
      },
    });
  }

  async read(filePath: string): Promise<FileReadResult> {
    const sdkPath = toTenkiFsPath(this.agentHome, filePath);
    await this.ready();
    return this.withInvalidate(async () => ({ data: Buffer.from(await this.session.readFile(sdkPath)) }));
  }

  async write(filePath: string, data: Buffer, mode: FileWriteMode): Promise<void> {
    const sdkPath = toTenkiFsPath(this.agentHome, filePath);
    await this.ready();
    await this.withInvalidate(async () => {
      await ensureTenkiDirectories(this.session, [path.posix.dirname(filePath)]);
      if (mode === 'append') {
        const result = await this.session.run(
          ['sh', '-c', 'cat >> "$1"', '--', filePath],
          { stdin: TenkiFileBackend.input(data) },
        );
        if (result.exitCode !== 0) throw new Error(`Tenki append failed: ${new TextDecoder().decode(result.stderr)}`);
        return;
      }
      if (mode === 'create') {
        const tempSdkPath = `${path.posix.dirname(sdkPath)}/.openhermit-create-${randomUUID()}`;
        const tempGuestPath = `${this.agentHome}/${tempSdkPath}`;
        try {
          await this.session.writeFile(tempSdkPath, data);
          const result = await this.session.run([
            'sh', '-c',
            'if ln "$1" "$2" 2>/dev/null; then exit 0; fi; [ -e "$2" ] && exit 73; exit 74',
            '--', tempGuestPath, filePath,
          ]);
          if (result.exitCode === 73) throw new ValidationError(`File already exists (mode=create): ${filePath}`);
          if (result.exitCode !== 0) throw new Error(`Tenki create failed for ${filePath}`);
        } finally {
          await this.session.run(['rm', '-f', '--', tempGuestPath]).then(() => undefined, () => undefined);
        }
        return;
      }
      await this.session.writeFile(sdkPath, data);
    });
  }

  async list(dirPath: string): Promise<DirEntry[]> {
    const sdkPath = toTenkiFsPath(this.agentHome, dirPath);
    await this.ready();
    const entries = await this.withInvalidate(() => this.session.list(sdkPath, { includeHidden: true }));
    return entries.map((e) => ({
      name: path.posix.basename(e.path),
      type: e.isDir ? ('directory' as const) : ('file' as const),
      ...(e.isDir ? {} : { size: Number(e.size) }),
    }));
  }

  async stat(filePath: string): Promise<FileStat | null> {
    const sdkPath = toTenkiFsPath(this.agentHome, filePath);
    await this.ready();
    return this.statOrNull(sdkPath);
  }

  private async statOrNull(filePath: string): Promise<FileStat | null> {
    try {
      const info = await this.session.stat(filePath);
      return {
        type: info.isDir ? 'directory' : 'file',
        size: Number(info.size),
        mtime: new Date(Number(info.modifiedUnixNs / 1_000_000n)).toISOString(),
      };
    } catch (error) {
      if (await isTenkiFileNotFound(error)) return null;
      this.invalidate?.();
      throw error;
    }
  }

  async delete(filePath: string): Promise<void> {
    const sdkPath = toTenkiFsPath(this.agentHome, filePath);
    await this.ready();
    await this.withInvalidate(async () => {
      const info = await this.session.stat(sdkPath);
      if (info.isDir) {
        throw new ValidationError(`Refusing to delete a directory (file_delete is single-file only): ${filePath}`);
      }
      const result = await this.session.run(['rm', '--', filePath]);
      if (result.exitCode !== 0) {
        throw new Error(`Tenki delete failed: ${new TextDecoder().decode(result.stderr)}`);
      }
    });
  }
}

// ── KookaboxFileBackend ──────────────────────────────────────────────────

type KookaboxBox = import('kookabox').Box;

export const isKookaboxNotFound = (error: unknown): boolean =>
  error instanceof Error && error.name === 'KookaBoxError' &&
  (error as Error & { code?: string }).code === 'not_found';

const kookaboxQuote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

/**
 * Bytes go through the KookaBox files API, everything else through short
 * commands. `box.get()` connects first when needed.
 */
export class KookaboxFileBackend implements FileBackend {
  constructor(
    private readonly box: { get: () => Promise<KookaboxBox>; invalidate: () => void },
  ) {}

  /** Runs `operation`; when the call itself fails, the next one reconnects. */
  private async withBox<T>(operation: (box: KookaboxBox) => Promise<T>): Promise<T> {
    const box = await this.box.get();
    try {
      return await operation(box);
    } catch (error) {
      if (!(error instanceof ValidationError) && !(error instanceof NotFoundError)) {
        this.box.invalidate();
      }
      throw error;
    }
  }

  /** `$1` in the script is the path. Exit code 3 means that it does not exist. */
  private async script(box: KookaboxBox, filePath: string, body: string): Promise<string> {
    const result = await box.run(
      `set -- ${kookaboxQuote(filePath)}\n[ -e "$1" ] || [ -L "$1" ] || exit 3\n${body}`,
      { cwd: '/' },
    );
    if (result.exitCode === 3) throw new NotFoundError(`No such file or directory: ${filePath}`);
    if (result.exitCode === 4) throw new ValidationError(`${result.stderr.trim()}: ${filePath}`);
    if (result.exitCode !== 0) {
      throw new ValidationError(result.stderr.trim() || `File command failed: ${filePath}`);
    }
    return result.stdout;
  }

  async read(filePath: string): Promise<FileReadResult> {
    const target = requireAbsolutePath(filePath);
    return this.withBox(async (box) => {
      try {
        return { data: Buffer.from(await box.files.readBytes(target)) };
      } catch (error) {
        if (!isKookaboxNotFound(error)) throw error;
        // The API says not_found for a missing box too; refresh() then throws.
        await box.refresh();
        throw new NotFoundError(`No such file or directory: ${target}`);
      }
    });
  }

  async write(filePath: string, data: Buffer, mode: FileWriteMode): Promise<void> {
    const target = requireAbsolutePath(filePath);
    await this.withBox(async (box) => {
      if (mode === 'overwrite') {
        await box.files.write(target, data);
        return;
      }
      // Upload next to the target, then append or link it in one step.
      const staged = `${path.posix.dirname(target)}/.openhermit-${randomUUID()}`;
      await box.files.write(staged, data);
      const [from, to] = [kookaboxQuote(staged), kookaboxQuote(target)];
      const action = mode === 'append'
        ? `cat ${from} >> ${to}`
        : `ln ${from} ${to} 2>/dev/null || { [ -e ${to} ] && exit 73; exit 74; }`;
      const result = await box.run(`trap 'rm -f '${kookaboxQuote(from)} EXIT\n${action}`, { cwd: '/' });
      if (result.exitCode === 73) {
        throw new ValidationError(`File already exists (mode=create): ${target}`);
      }
      if (result.exitCode !== 0) {
        throw new ValidationError(`KookaBox ${mode} failed for ${target}: ${result.stderr.trim()}`);
      }
    });
  }

  async list(dirPath: string): Promise<DirEntry[]> {
    const target = requireAbsolutePath(dirPath);
    const out = await this.withBox((box) => this.script(
      box, target,
      `[ -d "$1" ] || { echo 'Not a directory' >&2; exit 4; }\n` +
      `find "$1/." -mindepth 1 -maxdepth 1 -printf '%Y\\0%s\\0%f\\0'`,
    ));
    const fields = out.split('\0');
    const entries: DirEntry[] = [];
    for (let i = 0; i + 3 <= fields.length; i += 3) {
      const type = kookaboxType(fields[i]!);
      entries.push({ name: fields[i + 2]!, type, ...(type === 'file' ? { size: Number(fields[i + 1]) } : {}) });
    }
    return entries;
  }

  async stat(filePath: string): Promise<FileStat | null> {
    const target = requireAbsolutePath(filePath);
    try {
      const out = await this.withBox((box) => this.script(
        box, target, `find -L "$1" -maxdepth 0 -printf '%y\\0%s\\0%T@'`,
      ));
      const [type, size, modified] = out.split('\0') as [string, string, string];
      return {
        type: kookaboxType(type),
        size: Number(size),
        mtime: new Date(Number(modified) * 1000).toISOString(),
      };
    } catch (error) {
      if (error instanceof NotFoundError) return null;
      throw error;
    }
  }

  async delete(filePath: string): Promise<void> {
    const target = requireAbsolutePath(filePath);
    await this.withBox((box) => this.script(
      box, target,
      `if [ -d "$1" ] && [ ! -L "$1" ]; then ` +
      `echo 'Refusing to delete a directory (file_delete is single-file only)' >&2; exit 4; fi\n` +
      `rm -- "$1"`,
    ));
  }
}

const kookaboxType = (letter: string): FileStat['type'] =>
  letter === 'f' ? 'file' : letter === 'd' ? 'directory' : 'other';

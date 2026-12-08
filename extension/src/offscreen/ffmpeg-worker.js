/**
 * Thin wrapper around the ffmpeg.wasm core, running in a dedicated worker.
 *
 * A worker is created per job and terminated afterwards. That is deliberate: wasm linear memory is
 * never handed back to the OS, so tearing the whole worker down is the only reliable way to
 * reclaim a few hundred megabytes between downloads.
 *
 * Input files are written in chunks as they arrive, so a track is never resident twice — once as
 * a JS array and once inside MEMFS.
 */

/* eslint-env worker */

let core = null;
const openFiles = new Map();
const logLines = [];

async function init(coreUrl, wasmUrl) {
  importScripts(coreUrl);
  // @ffmpeg/core is a MODULARIZE build: the global is a factory returning the ready module.
  core = await self.createFFmpegCore({
    locateFile: (path) => (path.endsWith('.wasm') ? wasmUrl : new URL(path, coreUrl).toString())
  });

  core.setProgress(({ progress }) => {
    if (Number.isFinite(progress)) self.postMessage({ type: 'progress', ratio: Math.max(0, Math.min(1, progress)) });
  });

  // ffmpeg's diagnostics are the only clue when a copy fails, so keep the tail for error reports.
  core.setLogger(({ message }) => {
    if (typeof message !== 'string' || !message) return;
    logLines.push(message);
    if (logLines.length > 40) logLines.shift();
  });
}

function openFile(name) {
  let handle = openFiles.get(name);
  if (!handle) {
    handle = { stream: core.FS.open(name, 'w+'), offset: 0 };
    openFiles.set(name, handle);
  }
  return handle;
}

function writeChunk(name, buffer, byteOffset, byteLength) {
  const handle = openFile(name);
  const view = new Uint8Array(buffer, byteOffset, byteLength);
  core.FS.write(handle.stream, view, 0, view.byteLength, handle.offset);
  handle.offset += view.byteLength;
}

function closeFiles() {
  for (const handle of openFiles.values()) {
    try {
      core.FS.close(handle.stream);
    } catch {
      // already closed
    }
  }
  openFiles.clear();
}

function run(args) {
  closeFiles();
  logLines.length = 0;
  core.reset();

  const code = core.exec(...args);
  if (code !== 0) {
    const tail = logLines.filter((line) => /error|invalid|could not|unable|no such/i.test(line)).slice(-3);
    throw new Error(`ffmpeg exited with ${code}${tail.length ? `: ${tail.join(' | ')}` : ''}`);
  }
}

self.onmessage = async (event) => {
  const message = event.data;
  try {
    switch (message.type) {
      case 'init':
        await init(message.coreUrl, message.wasmUrl);
        self.postMessage({ type: 'ready', id: message.id });
        return;

      case 'write':
        writeChunk(message.name, message.chunk, message.byteOffset, message.byteLength);
        self.postMessage({ type: 'written', id: message.id });
        return;

      case 'run':
        run(message.args);
        self.postMessage({ type: 'ran', id: message.id });
        return;

      case 'read': {
        const data = core.FS.readFile(message.name);
        for (const name of message.cleanup ?? []) {
          try {
            core.FS.unlink(name);
          } catch {
            // already gone
          }
        }
        self.postMessage({ type: 'file', id: message.id, data }, [data.buffer]);
        return;
      }

      default:
        self.postMessage({ type: 'error', id: message.id, error: `unknown command ${message.type}` });
    }
  } catch (error) {
    self.postMessage({ type: 'error', id: message.id, error: String(error?.message ?? error) });
  }
};

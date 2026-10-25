// Incrementally reads newline-delimited logs. Huge files (hundreds of MB) are
// only read from their last INITIAL_TAIL bytes, then followed as they grow.

const fs = require('fs');
const zlib = require('zlib');
const { StringDecoder } = require('string_decoder');

const INITIAL_TAIL = 6 * 1024 * 1024;
const MAX_CHUNK = 16 * 1024 * 1024;

class LineTail {
  constructor(file) {
    this.file = file;
    this.offset = -1;
    this.partial = '';
    this.decoder = new StringDecoder('utf8');
    this.mtime = 0;
    this.truncatedStart = false;
  }

  // Returns new complete lines since the last call (may be empty).
  read() {
    let st;
    try {
      st = fs.statSync(this.file);
    } catch {
      return [];
    }
    if (this.file.endsWith('.zst')) return this.readCompressed(st);

    if (this.offset < 0) {
      this.offset = Math.max(0, st.size - INITIAL_TAIL);
      this.truncatedStart = this.offset > 0;
    }
    if (st.size < this.offset) {
      // File was rewritten; start over.
      this.offset = 0;
      this.partial = '';
      this.decoder = new StringDecoder('utf8');
    }
    if (st.size === this.offset) return [];

    const len = Math.min(st.size - this.offset, MAX_CHUNK);
    const buf = Buffer.alloc(len);
    const fd = fs.openSync(this.file, 'r');
    try {
      fs.readSync(fd, buf, 0, len, this.offset);
    } finally {
      fs.closeSync(fd);
    }
    this.offset += len;

    let text = this.partial + this.decoder.write(buf);
    if (this.truncatedStart) {
      // Drop the first (cut-off) line.
      const nl = text.indexOf('\n');
      text = nl >= 0 ? text.slice(nl + 1) : '';
      this.truncatedStart = false;
    }
    const lines = text.split('\n');
    this.partial = lines.pop();
    return lines.filter(Boolean);
  }

  // Codex compresses finished sessions; re-read them whole if they change.
  readCompressed(st) {
    if (st.mtimeMs === this.mtime) return [];
    this.mtime = st.mtimeMs;
    try {
      const text = zlib.zstdDecompressSync(fs.readFileSync(this.file)).toString('utf8');
      return text.split('\n').filter(Boolean);
    } catch {
      return [];
    }
  }
}

function parseLines(lines, fn) {
  for (const line of lines) {
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    try {
      fn(obj);
    } catch (err) {
      // A malformed record should never take the whole monitor down.
      if (process.env.AGENT_WATCH_DEBUG) console.error(err);
    }
  }
}

module.exports = { LineTail, parseLines };

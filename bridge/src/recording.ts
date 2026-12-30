import fs from 'node:fs';
import path from 'node:path';
import { rms } from './audio.ts';
import { config } from './config.ts';

// Snapshot an operator-installed raw 8 kHz PCMU clip before dialling.
// Never accept a filename, expose filesystem errors or follow links.
export function loadRecording(id: string): Buffer {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new Error('Invalid recording ID.');
  const directory = path.join(config.dataDir, 'recordings');
  const file = path.join(directory, `${id}.ulaw`);
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  try {
    if (!fs.lstatSync(directory).isDirectory() || !fs.lstatSync(file).isFile()) throw new Error();
    const fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size < 800 || stat.size > 8000 * 120) throw new Error();
      // Bound the read even if the file grows after the size check.
      const audio = Buffer.alloc(stat.size);
      if (fs.readSync(fd, audio) !== audio.length || rms(audio) < 40) throw new Error();
      return audio;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    throw new Error('Recording unavailable. Choose a non-silent 8 kHz PCMU recording of 100 ms to 120 seconds.');
  }
}

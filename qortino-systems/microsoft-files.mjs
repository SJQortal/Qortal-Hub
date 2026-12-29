/**
 * Which files of Microsoft's lie in an unpacked Hub for Windows, also inside
 * the programs that PyInstaller made, and which parts need its C++ runtime.
 *   node microsoft-files.mjs <hub>
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { inflateSync } from 'node:zlib';

const require = createRequire(import.meta.url);
const {
  neededLibraries,
} = require('../electron/scripts/verify-qortino-windows.cjs');

const tell = (text) => {
  console.log(text.replace(/^/gm, '>>> '));
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (file) fs.appendFileSync(file, `${text}\n`);
};

/** A text of the version details that Windows shows for a file. */
function detail(bytes, name) {
  const key = Buffer.from(`${name}\0`, 'utf16le');
  let at = bytes.indexOf(key);
  if (at < 0) return '';
  at += key.length;
  while (bytes.readUInt16LE(at) === 0) at += 2;
  let end = at;
  while (end + 1 < bytes.length && bytes.readUInt16LE(end) !== 0) end += 2;
  return bytes.toString('utf16le', at, end);
}

/** The files inside a program made by PyInstaller. */
function* packed(bytes) {
  const cookie = bytes.lastIndexOf(
    Buffer.from([0x4d, 0x45, 0x49, 0o14, 0o13, 0o12, 0o13, 0o16])
  );
  if (cookie < 0) return;
  const start = cookie + 88 - bytes.readUInt32BE(cookie + 8);
  let at = start + bytes.readUInt32BE(cookie + 12);
  const end = at + bytes.readUInt32BE(cookie + 16);
  while (at < end) {
    const length = bytes.readUInt32BE(at);
    const from = start + bytes.readUInt32BE(at + 4);
    const body = bytes.subarray(from, from + bytes.readUInt32BE(at + 8));
    const name = bytes.toString('utf8', at + 18, at + length).split('\0')[0];
    yield { name, bytes: bytes[at + 16] ? inflateSync(body) : body };
    at += length;
  }
}

const [hub] = process.argv.slice(2);
const isProgram = (name) => /\.(?:dll|exe|node|pyd)$/i.test(name);
const RUNTIME = /^(?:concrt|mfc|msvcp|msvcr|vccorlib|vcomp|vcruntime)\d/i;
const files = [];
for (const entry of fs.readdirSync(hub, {
  recursive: true,
  withFileTypes: true,
})) {
  if (!entry.isFile() || !isProgram(entry.name)) continue;
  const file = path.join(entry.parentPath, entry.name);
  const bytes = fs.readFileSync(file);
  const name = path.relative(hub, file).replaceAll('\\', '/');
  files.push({ name, bytes });
  for (const inside of packed(bytes)) {
    if (!isProgram(inside.name)) continue;
    files.push({ name: `${name} > ${inside.name}`, bytes: inside.bytes });
  }
}

const own = files.filter(({ bytes }) =>
  detail(bytes, 'CompanyName').startsWith('Microsoft')
);
tell(
  `\n### Files of Microsoft's in ${hub}: ${own.length} of ${files.length}\n`
);
tell('| file | what it is | version | MB |\n| --- | --- | --- | --- |');
for (const { name, bytes } of own) {
  tell(
    `| ${name} | ${detail(bytes, 'FileDescription')} | ` +
      `${detail(bytes, 'FileVersion')} | ${(bytes.length / 1e6).toFixed(2)} |`
  );
}

tell("\n### What needs Microsoft's C++ runtime\n");
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'parts-'));
const needing = new Map();
for (const { name, bytes } of files) {
  const file = path.join(work, 'part');
  fs.writeFileSync(file, bytes);
  let needed = [];
  try {
    needed = neededLibraries(file).filter((library) => RUNTIME.test(library));
  } catch (error) {
    tell(`- ${name}: can't be read (${error.message})`);
  }
  if (!needed.length) continue;
  // Qortino's engine has twenty parts that all need the same.
  const group = name.includes('@node-llama-cpp') ? path.dirname(name) : name;
  const each = needing.get(group) ?? new Set();
  for (const library of needed) each.add(library);
  needing.set(group, each);
}
for (const [name, needed] of needing)
  tell(`- ${name}: ${[...needed].join(' ')}`);
fs.rmSync(work, { recursive: true });

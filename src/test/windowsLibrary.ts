/** Where a Windows library lists what it needs: at once, and once called. */
export const AT_ONCE = { at: 120, entrySize: 20, nameAt: 12 };
export const ONCE_CALLED = { at: 216, entrySize: 32, nameAt: 4 };

const X64 = 0x8664;

/** A library for Windows with nothing in it but the names of what it needs. */
export function windowsLibrary(
  needs: string[],
  { machine = X64, when = AT_ONCE } = {}
): Buffer {
  const file = Buffer.alloc(0x1000);
  const pe = 0x80;
  const optional = pe + 24;
  const section = optional + 240;
  file.write('MZ', 'latin1');
  file.writeUInt32LE(pe, 60);
  file.write('PE\0\0', pe, 'latin1');
  file.writeUInt16LE(machine, pe + 4);
  file.writeUInt16LE(1, pe + 6);
  file.writeUInt16LE(240, pe + 20);
  // One section: at 0x5000 once loaded, at 0x400 in the file.
  file.writeUInt32LE(0xc00, section + 8);
  file.writeUInt32LE(0x5000, section + 12);
  file.writeUInt32LE(0xc00, section + 16);
  file.writeUInt32LE(0x400, section + 20);
  if (needs.length > 0) file.writeUInt32LE(0x5000, optional + when.at);
  let name = 0x400 + when.entrySize * (needs.length + 1);
  needs.forEach((library, index) => {
    file.writeUInt32LE(
      name - 0x400 + 0x5000,
      0x400 + index * when.entrySize + when.nameAt
    );
    file.write(`${library}\0`, name, 'latin1');
    name += library.length + 1;
  });
  return file;
}

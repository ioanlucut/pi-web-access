import { stripVTControlCharacters } from 'node:util';

// OSC, DCS, SOS, PM and APC strings (7-bit and C1 forms) run until BEL or ST; Node stops at the first space and leaves the payload.
// A 7-bit string also ends at the next ESC, as in terminals; this keeps the scan linear on unterminated input.
// A lone C1 start byte is often mojibake (UTF-8 read as Latin-1), so a C1 string needs its terminator;
// its body stops at any C1 byte, which mojibake always has, and this keeps failed matches linear.
const STRING_SEQUENCE = /\u001b[\]PX^_][^\u0007\u001b\u009c]*(?:\u0007|\u001b\\|\u009c)?|[\u0090\u0098\u009d\u009e\u009f][^\u0007\u001b\u0080-\u009f]*(?:\u0007|\u001b\\|\u009c)/g;

export function terminalText(text: string): string {
  return stripVTControlCharacters(text.replaceAll('\r\n', '\n').replace(STRING_SEQUENCE, ''))
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '')
    // Direction overrides, isolates, marks and zero-width spaces can reorder or hide untrusted text; joiners stay for emoji and scripts.
    .replace(/[\u061c\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '');
}

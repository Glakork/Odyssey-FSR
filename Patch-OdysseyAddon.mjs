import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const referenceHash = 'b87f5b23f8b9886adba3bccbb5a4ac01dd4e09fd3003e88cc86b3e0b01533703';

function patchAddon(original) {
    const hash = createHash('sha256').update(original).digest('hex');
    if (hash !== referenceHash) {
        throw new Error('Expected the original Odyssey DLSS 1.0.1.1 add-on (ODY-006).');
    }

    const image = Buffer.from(original);
    const pe = image.readUInt32LE(0x3c);
    const optional = pe + 24;
    const table = optional + image.readUInt16LE(pe + 20);
    const sections = new Map();
    for (let index = 0; index < image.readUInt16LE(pe + 6); index++) {
        const header = table + index * 40;
        const name = image.toString('ascii', header, header + 8).replace(/\0+$/, '');
        const virtualSize = image.readUInt32LE(header + 8);
        const address = image.readUInt32LE(header + 12);
        const rawSize = image.readUInt32LE(header + 16);
        const rawOffset = image.readUInt32LE(header + 20);
        sections.set(name, { header, virtualSize, address, rawSize, rawOffset });
    }

    const text = sections.get('.text');
    const pdata = sections.get('.pdata');
    const raw = (section, address) => section.rawOffset + address - section.address;
    const align = (value, multiple) => Math.ceil(value / multiple) * multiple;

    // These addresses refer to the exact add-on identified by the SHA-256 above.
    const captureGuard = 0x8e25;
    const captureNewFrame = 0x8e2f;
    const captureAlreadyDone = 0x900d;
    const presentCounter = 0x66854;
    const upscaleGate = 0x3d83;
    const caller = { start: 0x8d20, end: 0x921b, unwind: 0x4f500 };

    const stubAddress = align(text.address + text.virtualSize, 16);
    const stub = Buffer.from([
        0x80, 0x7e, 0x08, 0x00,             // cmp byte [rsi+8], 0  ; deferred context
        0x75, 0x15,                         // jne checkCaptured
        0x0f, 0xb7, 0x05, 0, 0, 0, 0,      // movzx eax, word [rip+presentCounter]
        0x66, 0x39, 0x46, 0x0e,             // cmp word [rsi+14], ax
        0x74, 0x08,                         // je checkCaptured
        0x66, 0x89, 0x46, 0x0e,             // mov word [rsi+14], ax
        0xc6, 0x46, 0x0c, 0x00,             // mov byte [rsi+12], 0
        // checkCaptured:
        0x80, 0x7e, 0x0c, 0x00,             // cmp byte [rsi+12], 0
        0x0f, 0x85, 0, 0, 0, 0,             // jne captureAlreadyDone
        0xe9, 0, 0, 0, 0                    // jmp captureNewFrame
    ]);
    const relative = (offset, target) => stub.writeInt32LE(target - (stubAddress + offset + 4), offset);
    relative(9, presentCounter);
    relative(33, captureAlreadyDone);
    relative(38, captureNewFrame);

    // The stub runs after the caller's prologue and leaves its stack frame intact.
    const unwindAddress = align(stubAddress + stub.length, 4);
    const unwind = Buffer.alloc(16);
    unwind[0] = 0x21; // version 1, UNW_FLAG_CHAININFO
    unwind.writeUInt32LE(caller.start, 4);
    unwind.writeUInt32LE(caller.end, 8);
    unwind.writeUInt32LE(caller.unwind, 12);

    const newTextSize = unwindAddress + unwind.length - text.address;
    const newPdataSize = pdata.virtualSize + 12;
    const rawRuntimeFunction = pdata.rawOffset + pdata.virtualSize;
    const exceptions = optional + 112 + 3 * 8;
    const isZero = (offset, size) => image.subarray(offset, offset + size).every(byte => byte === 0);
    if (newTextSize > text.rawSize || newPdataSize > pdata.rawSize ||
        image.readUInt32LE(exceptions) !== pdata.address ||
        image.readUInt32LE(exceptions + 4) !== pdata.virtualSize ||
        !isZero(raw(text, stubAddress), unwindAddress + unwind.length - stubAddress) ||
        !isZero(rawRuntimeFunction, 12) ||
        image.readUInt32LE(rawRuntimeFunction - 8) > stubAddress) {
        throw new Error('The reference image lacks the expected section padding.');
    }

    const guard = raw(text, captureGuard);
    const gate = raw(text, upscaleGate);
    if (image.subarray(guard, guard + 10).toString('hex') !== '807e0c000f85de010000' ||
        image.subarray(gate, gate + 7).toString('hex') !== '0fb6052f2b0600') {
        throw new Error('The reference capture instructions did not match.');
    }

    // Reuse the composite callback's validated flag that a larger output is available.
    image.writeInt32LE(0x668b8 - (upscaleGate + 7), gate + 3);
    image.fill(0x90, guard, guard + 10);
    image[guard] = 0xe9;
    image.writeInt32LE(stubAddress - (captureGuard + 5), guard + 1);

    stub.copy(image, raw(text, stubAddress));
    unwind.copy(image, raw(text, unwindAddress));
    image.writeUInt32LE(newTextSize, text.header + 8);
    image.writeUInt32LE(stubAddress, rawRuntimeFunction);
    image.writeUInt32LE(stubAddress + stub.length, rawRuntimeFunction + 4);
    image.writeUInt32LE(unwindAddress, rawRuntimeFunction + 8);
    image.writeUInt32LE(newPdataSize, pdata.header + 8);
    image.writeUInt32LE(newPdataSize, exceptions + 4);
    return image;
}

const [input, output] = process.argv.slice(2);
if (!input || !output) throw new Error('Usage: node Patch-OdysseyAddon.mjs <original addon> <new addon>');
writeFileSync(output, patchAddon(readFileSync(input)), { flag: 'wx' });
console.log('Wrote the frame-capture compatibility build to ' + output);

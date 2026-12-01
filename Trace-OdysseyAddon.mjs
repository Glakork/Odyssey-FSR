import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const originalHash = 'b87f5b23f8b9886adba3bccbb5a4ac01dd4e09fd3003e88cc86b3e0b01533703';
const reasons = [
    { name: 'mode', edges: [0x3531, 0x353e, 0x354b] },
    { name: 'context', edges: [0x3554, 0x355d, 0x8fc2, 0x8fd9] },
    { name: 'bindings', edges: [0x35f2, 0x35fb, 0x3604] },
    { name: 'resourceType', edges: [0x375b, 0x3764, 0x376d] },
    { name: 'dimensions', edges: [0x37f9, 0x3807, 0x3810, 0x3819] },
    { name: 'device', edges: [0x385e] },
    { name: 'snapshot', edges: [0x387b, 0x38ac] },
    { name: 'duplicate', edges: [0x8e29] }
];
const draw = { start: 0x8d20, end: 0x921b, unwind: 0x4f500 };
const statsCall = 0xa0e7;
const dimensionStatsCalls = [0xa0b5, statsCall, 0xa20f];
const dimensionBranches = reasons.find(reason => reason.name === 'dimensions').edges;
const presentCounter = 0x66854;
const logger = 0xb1f0;
const align = (number, multiple) => Math.ceil(number / multiple) * multiple;

function instrument(original, dimensionTrace) {
    const hash = createHash('sha256').update(original).digest('hex');
    if (hash !== originalHash) throw new Error('Expected the original Odyssey DLSS 1.0.1.1 add-on (ODY-006).');
    const pe = original.readUInt32LE(0x3c);
    const opt = pe + 24;
    const sectionCount = original.readUInt16LE(pe + 6);
    const table = opt + original.readUInt16LE(pe + 20);
    const virtualAlignment = original.readUInt32LE(opt + 32);
    const fileAlignment = original.readUInt32LE(opt + 36);
    const section = name => {
        for (let index = 0; index < sectionCount; index++) {
            const header = table + index * 40;
            if (original.toString('ascii', header, header + 8).replace(/\0+$/, '') === name) {
                return {
                    header, size: original.readUInt32LE(header + 8), address: original.readUInt32LE(header + 12),
                    rawSize: original.readUInt32LE(header + 16), raw: original.readUInt32LE(header + 20)
                };
            }
        }
        throw new Error('Missing section ' + name);
    };

    const text = section('.text');
    const pdata = section('.pdata');
    const captureUnwind = [];
    for (let i = pdata.raw; i + 12 <= pdata.raw + pdata.size; i += 12) {
        if (original.readUInt32LE(i) === 0x34d0) {
            captureUnwind.push(original.readUInt32LE(i), original.readUInt32LE(i + 4), original.readUInt32LE(i + 8));
        }
    }
    if (captureUnwind.length !== 3) throw new Error('Could not identify the capture function unwind entry.');
    const capture = { start: captureUnwind[0], end: captureUnwind[1], unwind: captureUnwind[2] };
    const codeRva = original.readUInt32LE(opt + 56);
    const dataRva = codeRva + virtualAlignment;
    const codeRaw = align(original.length, fileAlignment);
    const codeCapacity = fileAlignment * 2;
    const dataRaw = codeRaw + codeCapacity;
    const image = Buffer.alloc(dataRaw + fileAlignment);
    original.copy(image);
    const out = [];
    const emit = (...bytes) => out.push(...bytes);
    const rel32 = (target, trailing = 0) => {
        const bytes = Buffer.alloc(4);
        bytes.writeInt32LE(target - (codeRva + out.length + 4 + trailing));
        emit(...bytes);
    };
    const fillRelative = (offset, target) => {
        const displacement = Buffer.alloc(4);
        displacement.writeInt32LE(target - (codeRva + offset + 4));
        for (const [index, byte] of displacement.entries()) out[offset + index] = byte;
    };
    const pad = () => { while (out.length % 4) emit(0); };
    const textOffset = address => text.raw + address - text.address;
    const targetAt = address => {
        const at = textOffset(address);
        if (original[at] !== 0x0f || (original[at + 1] & 0xf0) !== 0x80) {
            throw new Error('Unexpected conditional branch at ' + address.toString(16));
        }
        return address + 6 + original.readInt32LE(at + 2);
    };

    // All original jump targets overwrite arithmetic flags before testing them.
    const expectedTargets = new Set([0x42e9, 0x4311, 0x91f5, 0x42a0, 0x4216, 0x4205, 0x900d]);
    const edgeSets = [capture, draw].map(owner => ({
        owner,
        edges: reasons.flatMap(({ edges }, reason) => edges
            .filter(edge => edge >= owner.start && edge < owner.end)
            .map(edge => ({ edge, reason })))
    }));
    const runtimeEntries = [];
    const sampleEpoch = dataRva + reasons.length * 4;
    const sampleCursor = sampleEpoch + 4;
    const samples = sampleCursor + 4;
    const sampleSize = 32;
    const sampleFields = [0x98, 0x9c, 0xf8, 0xfc, 0x68, 0x6c];
    for (const { owner, edges } of edgeSets) {
        const start = codeRva + out.length;
        const dimensionJumps = [];
        for (const { edge, reason } of edges) {
            const target = targetAt(edge);
            if (!expectedTargets.has(target)) throw new Error('Unexpected capture branch target.');
            image.writeInt32LE(codeRva + out.length - (edge + 6), textOffset(edge) + 2);
            if (dimensionTrace && dimensionBranches.includes(edge)) {
                emit(0x41, 0xbb, dimensionBranches.indexOf(edge) + 1, 0, 0, 0); // mov r11d, check number
                emit(0xe9);
                dimensionJumps.push(out.length);
                emit(0, 0, 0, 0);
                continue;
            }
            emit(0xf0, 0xff, 0x05); // lock inc dword [rip + counter]
            rel32(dataRva + reason * 4);
            emit(0xe9); // jump to the original rejection handler
            rel32(target);
        }
        if (dimensionJumps.length) {
            // Retain the first three rejected draws from the most recent presentation frame.
            const recorder = codeRva + out.length;
            for (const offset of dimensionJumps) fillRelative(offset, recorder);
            emit(0x8b, 0x15); // mov edx, [rip + presentCounter]
            rel32(presentCounter);
            emit(0x39, 0x15); // cmp [rip + sampleEpoch], edx
            rel32(sampleEpoch);
            emit(0x74, 0x10); // je readCursor
            emit(0x89, 0x15); // mov [rip + sampleEpoch], edx
            rel32(sampleEpoch);
            emit(0xc7, 0x05); // mov dword [rip + sampleCursor], 0
            rel32(sampleCursor, 4);
            emit(0, 0, 0, 0);
            // readCursor:
            emit(0x8b, 0x05); // mov eax, [rip + sampleCursor]
            rel32(sampleCursor);
            emit(0x83, 0xf8, 0x03); // cmp eax, 3
            emit(0x0f, 0x83); // jae done
            const doneJump = out.length;
            emit(0, 0, 0, 0);
            emit(0xff, 0x05); // inc dword [rip + sampleCursor]
            rel32(sampleCursor);
            emit(0x6b, 0xc8, sampleSize); // imul ecx, eax, sampleSize
            emit(0x4c, 0x8d, 0x15); // lea r10, [rip + samples]
            rel32(samples);
            emit(0x49, 0x01, 0xca); // add r10, rcx
            emit(0x41, 0x89, 0x12); // mov [r10], edx
            emit(0x45, 0x89, 0x5a, 0x04); // mov [r10+4], r11d
            for (const [index, field] of sampleFields.entries()) {
                emit(0x8b, 0x85, field, 0, 0, 0); // mov eax, [rbp + descriptor field]
                emit(0x41, 0x89, 0x42, (index + 2) * 4); // mov [r10 + sample field], eax
            }
            // done:
            fillRelative(doneJump, codeRva + out.length);
            emit(0xe9);
            const targets = new Set(dimensionBranches.map(targetAt));
            if (targets.size !== 1) throw new Error('Dimension checks no longer share an exit.');
            rel32(targets.values().next().value);
        }
        runtimeEntries.push({ start, end: codeRva + out.length, owner });
    }

    function emitStats(call, data, argCount) {
        const statsRva = codeRva + out.length;
        const statsAt = textOffset(call);
        if (image[statsAt] !== 0xe8 || call + 5 + image.readInt32LE(statsAt + 1) !== logger) {
            throw new Error('Unexpected statistics call.');
        }
        image.writeInt32LE(statsRva - (call + 5), statsAt + 1);
        emit(0x48, 0x8d, 0x0d); // lea rcx,[rip + log format]
        const formatDisp = out.length;
        emit(0, 0, 0, 0);
        for (let index = 0; index < argCount; index++) {
            emit(...([[0x8b, 0x15], [0x44, 0x8b, 0x05], [0x44, 0x8b, 0x0d]][index] ?? [0x8b, 0x05]));
            rel32(data + 4 * index);
            if (index >= 3) emit(0x89, 0x44, 0x24, 0x28 + 8 * (index - 3));
        }
        emit(0xe9);
        rel32(logger);
        return formatDisp;
    }
    const displacements = dimensionTrace
        ? dimensionStatsCalls.map((call, index) => emitStats(call, samples + sampleSize * index, 8))
        : [emitStats(statsCall, dataRva, reasons.length)];
    const formatAddress = codeRva + out.length;
    for (const disp of displacements) fillRelative(disp, formatAddress);
    const format = dimensionTrace
        ? '  capture size sample: frame=%u check=%u color=%ux%u depth=%ux%u target=%ux%u\0'
        : '  capture probe (cumulative): ' + reasons.map(({ name }) => name + '=%u').join(' ') + '\0';
    emit(...Buffer.from(format, 'ascii'));

    for (const entry of runtimeEntries) {
        pad();
        entry.unwind = codeRva + out.length;
        const chain = Buffer.alloc(16);
        chain[0] = 0x21; // version 1, UNW_FLAG_CHAININFO
        chain.writeUInt32LE(entry.owner.start, 4);
        chain.writeUInt32LE(entry.owner.end, 8);
        chain.writeUInt32LE(entry.owner.unwind, 12);
        emit(...chain);
    }
    const code = Buffer.from(out);
    if (code.length > codeCapacity || codeCapacity > virtualAlignment || original.readUInt32LE(opt + 60) < table + (sectionCount + 2) * 40) {
        throw new Error('Insufficient section header or code space.');
    }
    code.copy(image, codeRaw);

    const exceptionSize = opt + 112 + 3 * 8 + 4;
    const pdataSize = pdata.size + 12 * runtimeEntries.length;
    if (pdata.rawSize < pdataSize || original.readUInt32LE(exceptionSize) !== pdata.size) {
        throw new Error('Insufficient room for trace unwind records.');
    }
    for (const [index, entry] of runtimeEntries.entries()) {
        const at = pdata.raw + pdata.size + 12 * index;
        image.writeUInt32LE(entry.start, at);
        image.writeUInt32LE(entry.end, at + 4);
        image.writeUInt32LE(entry.unwind, at + 8);
    }
    image.writeUInt32LE(pdataSize, pdata.header + 8);
    image.writeUInt32LE(pdataSize, exceptionSize);

    function addSection(index, name, size, address, rawSize, rawOffset, flags) {
        const at = table + index * 40;
        image.write(name, at, 'ascii');
        image.writeUInt32LE(size, at + 8);
        image.writeUInt32LE(address, at + 12);
        image.writeUInt32LE(rawSize, at + 16);
        image.writeUInt32LE(rawOffset, at + 20);
        image.writeUInt32LE(flags, at + 36);
    }
    const dataSize = dimensionTrace ? samples - dataRva + sampleSize * 3 : reasons.length * 4;
    addSection(sectionCount, '.odtrace', code.length, codeRva, codeCapacity, codeRaw, 0x60000020);
    addSection(sectionCount + 1, '.odcount', dataSize, dataRva, fileAlignment, dataRaw, 0xc0000040);
    image.writeUInt16LE(sectionCount + 2, pe + 6);
    image.writeUInt32LE(original.readUInt32LE(opt + 4) + codeCapacity, opt + 4);
    image.writeUInt32LE(original.readUInt32LE(opt + 8) + fileAlignment, opt + 8);
    image.writeUInt32LE(dataRva + virtualAlignment, opt + 56);
    image.writeUInt32LE(0, opt + 64);
    return image;
}

const [input, output, mode] = process.argv.slice(2);
if (!input || !output || (mode && mode !== '--dimensions')) {
    throw new Error('Usage: node Trace-OdysseyAddon.mjs <original addon> <new addon> [--dimensions]');
}
writeFileSync(output, instrument(readFileSync(input), mode === '--dimensions'), { flag: 'wx' });
console.log('Wrote the capture diagnostic add-on to ' + output);

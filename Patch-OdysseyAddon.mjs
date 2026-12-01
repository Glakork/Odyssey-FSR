import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const referenceHash = 'b87f5b23f8b9886adba3bccbb5a4ac01dd4e09fd3003e88cc86b3e0b01533703';
const align = (number, multiple) => Math.ceil(number / multiple) * multiple;

function patchAddon(original) {
    if (createHash('sha256').update(original).digest('hex') !== referenceHash) {
        throw new Error('Expected the original Odyssey DLSS 1.0.1.1 add-on (ODY-006).');
    }

    const pe = original.readUInt32LE(0x3c);
    const optional = pe + 24;
    const sectionCount = original.readUInt16LE(pe + 6);
    const table = optional + original.readUInt16LE(pe + 20);
    const fileAlignment = original.readUInt32LE(optional + 36);
    const sectionAlignment = original.readUInt32LE(optional + 32);
    const sections = new Map();
    for (let index = 0; index < sectionCount; index++) {
        const header = table + index * 40;
        const name = original.toString('ascii', header, header + 8).replace(/\0+$/, '');
        sections.set(name, {
            header,
            virtualSize: original.readUInt32LE(header + 8),
            address: original.readUInt32LE(header + 12),
            rawSize: original.readUInt32LE(header + 16),
            rawOffset: original.readUInt32LE(header + 20)
        });
    }

    const text = sections.get('.text');
    const pdata = sections.get('.pdata');
    const textOffset = address => text.rawOffset + address - text.address;
    const stubAddress = original.readUInt32LE(optional + 56);
    const stubOffset = align(original.length, fileAlignment);
    const image = Buffer.alloc(stubOffset + fileAlignment);
    original.copy(image);

    function checkedEdit(address, expected, replacement) {
        const offset = textOffset(address);
        const before = Buffer.from(expected, 'hex');
        if (before.length !== replacement.length || !image.subarray(offset, offset + before.length).equals(before)) {
            throw new Error('The reference instructions did not match at ' + address.toString(16) + '.');
        }
        replacement.copy(image, offset);
    }

    // Descriptors in capture_taa_draw: color at rbp+0x98, depth at rbp+0xf8,
    // and the game's TAA render target at rbp+0x68. Width and height are adjacent.
    const capture = { start: 0x34d0, end: 0x4367, unwind: 0x4eb6c };
    const widthCheck = 0x3810;
    const heightCheck = 0x3819;
    const acceptCapture = 0x381f;
    const rejectCapture = 0x4216;
    const chooseDelivery = 0x3d83;
    const resumeDelivery = 0x3d8d;
    const swapchainWidth = 0x66858;
    const swapchainHeight = 0x66860;
    const compositeReadyWrite = 0x44fd;
    const compositeReadyOffset = textOffset(compositeReadyWrite);
    const deliveryOffset = textOffset(chooseDelivery);
    // The RIP-relative write includes a trailing immediate byte. Resolve its
    // destination and check it against the add-on's existing delivery load.
    if (image.readUInt16LE(compositeReadyOffset) !== 0x05c6 ||
        image[compositeReadyOffset + 6] !== 1 ||
        image.subarray(deliveryOffset, deliveryOffset + 10).toString('hex') !== '0fb6052f2b06008b4d68') {
        throw new Error('The reference composite flag instructions did not match.');
    }
    const knownCompositeTarget = compositeReadyWrite + 7 + image.readInt32LE(compositeReadyOffset + 2);
    if (knownCompositeTarget !== chooseDelivery + 7 + image.readInt32LE(deliveryOffset + 3)) {
        throw new Error('The composite flag writer and the delivery reader disagree.');
    }

    const instructions = [];
    const emit = (...bytes) => instructions.push(...bytes);
    const current = () => stubAddress + instructions.length;
    const relative = target => {
        const bytes = Buffer.alloc(4);
        bytes.writeInt32LE(target - (current() + 4));
        emit(...bytes);
    };
    const jump = target => {
        emit(0xe9);
        relative(target);
    };
    const shortBranch = opcode => {
        emit(opcode, 0);
        return instructions.length - 1;
    };
    const bind = (branches, target) => {
        for (const branch of branches) {
            const displacement = target - (stubAddress + branch + 1);
            if (Math.abs(displacement) > 127) throw new Error('Capture stub branch is out of range.');
            instructions[branch] = displacement & 255;
        }
    };
    const loadEax = address => {
        emit(0x0f, 0xb6, 0x05); // movzx eax, byte [rip+address]
        relative(address);
    };
    const loadR10d = address => {
        emit(0x44, 0x8b, 0x15); // mov r10d, [rip+address]
        relative(address);
    };

    // The stock equal-size case stays on its original branch. A smaller source
    // can use the separate swapchain-sized output once the composite pass has
    // identified the game's TAA texture. This avoids using the same-size copy.
    const rejected = [];
    emit(0x39, 0x8d, 0xf8, 0, 0, 0); // cmp [rbp+depth width], ecx (color width)
    rejected.push(shortBranch(0x75)); // jne reject
    emit(0x39, 0x85, 0xfc, 0, 0, 0); // cmp [rbp+depth height], eax (color height)
    rejected.push(shortBranch(0x75));
    emit(0x39, 0x4d, 0x68); // cmp [rbp+target width], ecx
    rejected.push(shortBranch(0x72)); // jb reject
    emit(0x39, 0x45, 0x6c); // cmp [rbp+target height], eax
    rejected.push(shortBranch(0x72));
    loadR10d(swapchainWidth);
    emit(0x44, 0x39, 0x55, 0x68); // cmp [rbp+target width], r10d
    rejected.push(shortBranch(0x73)); // jae reject
    loadR10d(swapchainHeight);
    emit(0x44, 0x39, 0x55, 0x6c); // cmp [rbp+target height], r10d
    rejected.push(shortBranch(0x73));
    emit(0x44, 0x0f, 0xb6, 0x15); // movzx r10d, byte [rip+knownCompositeTarget]
    relative(knownCompositeTarget);
    emit(0x45, 0x84, 0xd2); // test r10b, r10b
    rejected.push(shortBranch(0x74)); // je reject
    jump(acceptCapture);
    bind(rejected, current());
    jump(rejectCapture);

    // Preserve the existing delivery flag and use the sampled width to
    // calculate mip bias. For equal-size captures both widths are identical.
    const deliveryStub = current();
    emit(0x8b, 0x8d, 0x98, 0, 0, 0); // mov ecx, [rbp+color width]
    loadEax(knownCompositeTarget);
    jump(resumeDelivery);

    // The stubs do not change the stack. Their unwind metadata chains to
    // capture_taa_draw so a Windows stack walk sees its existing stack frame.
    const stubEnd = current();
    while (current() % 4) emit(0);
    const unwindAddress = current();
    const unwind = Buffer.alloc(16);
    unwind[0] = 0x21;
    unwind.writeUInt32LE(capture.start, 4);
    unwind.writeUInt32LE(capture.end, 8);
    unwind.writeUInt32LE(capture.unwind, 12);
    emit(...unwind);

    const exceptionSize = optional + 112 + 3 * 8 + 4;
    const newPdataSize = pdata.virtualSize + 12;
    const runtimeEntry = pdata.rawOffset + pdata.virtualSize;
    const sectionHeader = table + sectionCount * 40;
    let captureEntryMatches = false;
    for (let offset = pdata.rawOffset; offset < runtimeEntry; offset += 12) {
        if (image.readUInt32LE(offset) === capture.start) {
            captureEntryMatches = image.readUInt32LE(offset + 4) === capture.end &&
                image.readUInt32LE(offset + 8) === capture.unwind;
            break;
        }
    }
    if (!captureEntryMatches || instructions.length > fileAlignment ||
        newPdataSize > pdata.rawSize || image.readUInt32LE(exceptionSize) !== pdata.virtualSize ||
        image.readUInt32LE(runtimeEntry - 8) > stubAddress ||
        sectionHeader + 40 > image.readUInt32LE(optional + 60)) {
        throw new Error('The reference image lacks the expected capture metadata or section space.');
    }

    for (const branch of [widthCheck, heightCheck]) {
        const offset = textOffset(branch);
        if (image.readUInt16LE(offset) !== 0x850f || branch + 6 + image.readInt32LE(offset + 2) !== rejectCapture) {
            throw new Error('A capture-dimension branch did not match the reference.');
        }
        image.writeInt32LE(stubAddress - (branch + 6), offset + 2);
    }

    // CopyResource requires identical dimensions. Always copy color to its
    // input-sized snapshot. The game's TAA target remains the composite key.
    checkedEdit(0x398d, '7503', Buffer.from('9090', 'hex'));
    // Attach that snapshot to the queued frame in both delivery modes.
    checkedEdit(0x3f9b, '7525', Buffer.from('9090', 'hex'));
    // Use the queued color snapshot directly instead of re-reading the
    // game's TAA target, whose original draw was skipped by the add-on.
    const snapshotRoute = Buffer.from('e900000000909090', 'hex');
    snapshotRoute.writeInt32LE(0x4970 - (0x4775 + 5), 1);
    checkedEdit(0x4775, '84db0f84f3010000', snapshotRoute);

    image.fill(0x90, deliveryOffset, deliveryOffset + 10);
    image[deliveryOffset] = 0xe9;
    image.writeInt32LE(deliveryStub - (chooseDelivery + 5), deliveryOffset + 1);

    Buffer.from(instructions).copy(image, stubOffset);
    image.write('.odfix', sectionHeader, 'ascii');
    image.writeUInt32LE(instructions.length, sectionHeader + 8);
    image.writeUInt32LE(stubAddress, sectionHeader + 12);
    image.writeUInt32LE(fileAlignment, sectionHeader + 16);
    image.writeUInt32LE(stubOffset, sectionHeader + 20);
    image.writeUInt32LE(0x60000020, sectionHeader + 36);
    image.writeUInt16LE(sectionCount + 1, pe + 6);
    image.writeUInt32LE(original.readUInt32LE(optional + 4) + fileAlignment, optional + 4);
    image.writeUInt32LE(stubAddress + sectionAlignment, optional + 56);
    image.writeUInt32LE(0, optional + 64);
    image.writeUInt32LE(stubAddress, runtimeEntry);
    image.writeUInt32LE(stubEnd, runtimeEntry + 4);
    image.writeUInt32LE(unwindAddress, runtimeEntry + 8);
    image.writeUInt32LE(newPdataSize, pdata.header + 8);
    image.writeUInt32LE(newPdataSize, exceptionSize);
    return image;
}

const [input, output] = process.argv.slice(2);
if (!input || !output) throw new Error('Usage: node Patch-OdysseyAddon.mjs <original addon> <new addon>');
writeFileSync(output, patchAddon(readFileSync(input)), { flag: 'wx' });
console.log('Wrote the Odyssey capture dimensions patch to ' + output);

import { createHash } from "node:crypto";
import { DWD } from "@sie-js/serial";
import { sprintf } from "sprintf-js";
import patcherElf from "#src/data/patcher.elf.js";
import { Ptr89 } from "@sie-js/ptr89";
import { resignSecureBootImage, verifySecureBootImage } from "./secureBoot.js";
import { number } from "@inquirer/prompts";

const TCM_START = 0xFFFF0000;
const PRAM_IRQ_HANDLER = TCM_START + 0x38;
const BOOT_MODE = 0xA000000C;

const EBU_ADDRSEL1 = 0xF0000088;

const APP_ARG_COUNT = 16;
const APP_WORD_SIZE = 4;
const APP_OUTPUT_OFFSET = 0x40;
const APP_LOG_LENGTH_OFFSET = 0x80;
const APP_LOG_TRUNCATED_OFFSET = 0x84;
const APP_OLD_HANDLER_OFFSET = 0x88;
const APP_LOG_OFFSET = 0x8C;
const APP_LOG_CAPACITY = 1024;
const APP_IO_SIZE = APP_LOG_OFFSET + APP_LOG_CAPACITY;

interface DebugInterfaceOptions {
	debug(log: string): void;
}

export interface UnlockBootloaderOptions extends DebugInterfaceOptions {

}

export interface PatchFlashOptions extends DebugInterfaceOptions {
	addr: number;
	data: Buffer;
}

export interface ApoxiRunAppOptions extends DebugInterfaceOptions {
	input: number[];
	memoryAddr: number;
	memorySize: number;
	timeout: number;
}

export interface ApoxiRunAppResult {
	output: number[];
	log: string;
	logTruncated: boolean;
}

enum ApoxiBootcoreType {
	UNKNOWN,
	SECURE_SIGNED,
	SECURE_UNSIGNED,
}

interface ApoxiBootcoreInfo {
	type: ApoxiBootcoreType;
	data: Buffer;
	locked: boolean;
}

export async function patchDataInFlashUsingDWD(dwd: DWD, options: PatchFlashOptions) {
	const alignedDataSize = Math.ceil(options.data.length / 4) * 4;
	const metadataSize = alignedDataSize + 16;

	const emptyRamBlockSize = 0x50000 + metadataSize;
	const emptyRamBlock = await findApoxyFreeMem(dwd, emptyRamBlockSize, { debug: options.debug });

	const newDataAddr = emptyRamBlock - alignedDataSize;
	const md5SumAddr = newDataAddr - 16;

	if (!emptyRamBlock)
		throw new Error("Empty RAM block not found!");

	await dwd.writeMemory(newDataAddr, options.data);
	await dwd.writeMemory(md5SumAddr, Buffer.from(createHash("md5").update(options.data).digest("hex"), "hex"));

	const response = await runApoxiApp(dwd, patcherElf, {
		input: [
			options.addr,
			options.data.length,
			md5SumAddr,
			newDataAddr,
		],
		memoryAddr: emptyRamBlock,
		memorySize: emptyRamBlockSize - metadataSize,
		debug: options.debug,
		timeout: 15000
	});
	options.debug(response.log);

	return response.output[0] == 0;
}

export async function getApoxiBootcoreType(dwd: DWD, options: DebugInterfaceOptions): Promise<ApoxiBootcoreInfo | undefined> {
	let bcoreType = ApoxiBootcoreType.UNKNOWN;
	const bootMagic0 = await dwd.readMemory(0xA0000004, 4);
	const bootMagic1 = await dwd.readMemory(0xA0004208, 4);

	if (bootMagic0.buffer.toString() == "liHU" && ["USBL", "SECL"].includes(bootMagic1.buffer.toString())) {
		bcoreType = ApoxiBootcoreType.SECURE_SIGNED;
		const SCU_UID1 = (await dwd.readMemory(0xF4400070, 4)).buffer.readInt32LE(0);
		const SCU_CHIPID = (await dwd.readMemory(0xF4400060, 4)).buffer.readInt32LE(0);

		if (SCU_CHIPID != 0x1B11) {
			options.debug(sprintf("Unknown CPU chip ID: %08X", SCU_CHIPID));
			return undefined;
		}

		const bootAddr = (await dwd.readMemory(0xA0004210, 4)).buffer.readUint32LE(0);
		if (bootAddr != 0xA0020000 && bootAddr != 0xA0040000) {
			options.debug(sprintf("Invalid bootcore boot addr: %08X", bootAddr));
			return undefined;
		}

		const bcoreSize = (bootAddr - 0xA0000000) >>> 0;
		const data = (await dwd.readMemory(0xA0000000, bcoreSize)).buffer;

		options.debug(sprintf("Found secure bootcore (%s)", bootMagic0.buffer.toString()));
		options.debug(sprintf("Bootcore size: %d KiB", Math.round(bcoreSize / 1024)));

		const isPatched = data.indexOf(Buffer.from("########alula")) > 0;
		if (isPatched) {
			options.debug("Bootcore already patched!");
			return { type: bcoreType, data, locked: false };
		}

		if ((SCU_UID1 & (1 << 24)) == 0) {
			options.debug(sprintf("Secure boot (SCU_UID1, bit 24) is not enabled, boot is already open!"));
			return { type: bcoreType, data, locked: false };
		}

		return { type: bcoreType, data, locked: true };
	} else if (bootMagic0.buffer.toString() == "SECL") {
		bcoreType = ApoxiBootcoreType.SECURE_UNSIGNED;

		const bootAddr = (await dwd.readMemory(0xA0004210, 4)).buffer.readUint32LE(0);
		if (bootAddr != 0xA0020000 && bootAddr != 0xA0040000) {
			options.debug(sprintf("Invalid bootcore boot addr: %08X", bootAddr));
			return undefined;
		}

		const bcoreSize = (bootAddr - 0xA0000000) >>> 0;
		const data = (await dwd.readMemory(0xA0000000, bcoreSize)).buffer;

		options.debug(sprintf("Found secure bootcore (%s)", bootMagic0.buffer.toString()));
		options.debug(sprintf("Bootcore size: %d KiB", Math.round(bcoreSize / 1024)));

		const bootMode = (await dwd.readMemory(0xA000000C, 4)).buffer.readUInt32LE(0);
		if (bootMode == 0xFFFFFFFF) {
			options.debug("Boot is already open. Unlock is not needed.");
			return { type: bcoreType, data, locked: false };
		}

		if (bootMode == 0xFFFF0002) {
			options.debug(sprintf("Invalid boot mode: %08X", bootMode));
			return undefined;
		}

		return { type: bcoreType, data, locked: true };
	} else {
		options.debug("Bootcore has unknown layout!");
		return undefined;
	}
}

export async function patchApoxiSecureBootcore(bootcore: Buffer, options: DebugInterfaceOptions) {
	verifySecureBootImage(bootcore);

	const ptr89 = new Ptr89();
	await ptr89.open(bootcore, { arch: "arm", base: 0xA0000000 });

	const searchTHUMB = ptr89.find("[........] 48 00 6b c0 01 c0 0f 01 28", 100, 2);
	const searchARM = ptr89.find("[........] [0000....] 9f e5 70 00 90 e5 01 [....0000] a0 e3 20 0c [0000....] e0 01 00 50 e3", 100, 4);

	options.debug(sprintf("Found ARM SCU_UID1 checks: %d", searchARM.results.length));
	options.debug(sprintf("Found THUMB SCU_UID1 checks: %d", searchTHUMB.results.length));

	if ((searchARM.results.length + searchTHUMB.results.length) != 5)
		throw new Error("Unknown bootcore code layout!!!");

	const armPatch = Buffer.from("0000A0E30000A0E3", "hex");
	const thumbPatch = Buffer.from("00200020", "hex");

	for (const result of searchARM.results)
		armPatch.copy(bootcore, result.offset);
	for (const result of searchTHUMB.results)
		thumbPatch.copy(bootcore, result.offset);

	const newSignedBootcore = resignSecureBootImage(bootcore);
	verifySecureBootImage(newSignedBootcore, { weak: true });

	return newSignedBootcore;
}

export async function unlockApoxiSimLock(dwd: DWD, options: UnlockBootloaderOptions) {
	const bcoreInfo = await getApoxiBootcoreType(dwd, { debug: options.debug });
	if (!bcoreInfo) {
		options.debug("Can't unlock sim-lock with unknown bootcore!");
		return false;
	}

	if (bcoreInfo.locked) {
		options.debug("Bootcore locked! Please, first unlock bootloader!");
		return false;
	}

	options.debug("Reading memory block....");
	const firmwareBlock = (await dwd.readMemory(0xA0000000, 1024 * 1024)).buffer;
	const ptr89 = new Ptr89();
	await ptr89.open(firmwareBlock, { arch: "arm", base: 0xA0000000 });

	// SimLock_MatchOperatorFromImsi (original)
	const searchSimLockCheck = ptr89.find(`
		?? 1? 1F E5 0C 40 2D E9 2C 10 91 E5 ?? 0? 1F
		E5 00 20 D1 E5 06 00 D0 E5 00 00 52 E3 00 00
		52 11 ?? ?? ?? 9A 00 00 81 E0 01 00 D0 E5 01
		00 80 E0 19 10 D0 E5
	`, 100, 2);

	// SimLock_MatchOperatorFromImsi (patched)
	const searchSimLockPatchedCheck = ptr89.find(`
		01 00 A0 E3 1E FF 2F E1 E9 2C 10 91 E5 ?? 0? 1F
		E5 00 20 D1 E5 06 00 D0 E5 00 00 52 E3 00 00
		52 11 ?? ?? ?? 9A 00 00 81 E0 01 00 D0 E5 01
		00 80 E0 19 10 D0 E5
	`, 100, 2);

	if (searchSimLockPatchedCheck.results.length) {
		options.debug("SimLock_MatchOperatorFromImsi already patched!");
		return true;
	}

	if (!searchSimLockCheck.results.length) {
		options.debug("SimLock_MatchOperatorFromImsi not found in flash!");
		return false;
	}

	if (searchSimLockCheck.results.length != 1) {
		options.debug("SimLock_MatchOperatorFromImsi found more than one! Unknown state!");
		return false;
	}

	const isPatched = await patchDataInFlashUsingDWD(dwd, {
		addr: searchSimLockCheck.results[0].address,
		data: Buffer.from("0100A0E31EFF2FE1", "hex"),
		debug: options.debug,
	});

	if (isPatched) {
		options.debug("Success! Sim-lock check patched! Please reboot the phone. (^_^)");
		return true;
	} else {
		options.debug("Unlocking sim-lock failed! :(");
		options.debug("An error occurred while waiting for a response from the unlocker. Please remove and reinstall the battery, then try again.");
		return false;
	}
}

export async function unlockApoxiBootloader(dwd: DWD, options: UnlockBootloaderOptions) {
	const bcoreInfo = await getApoxiBootcoreType(dwd, { debug: options.debug });
	if (!bcoreInfo) {
		options.debug("Can't unlock unknown bootcore!");
		return false;
	}

	if (!bcoreInfo.locked) {
		options.debug("Boot is already open. Unlock is not needed.");
		return true;
	}

	if (bcoreInfo.type == ApoxiBootcoreType.SECURE_SIGNED) {
		const bootcore = bcoreInfo.data
		let newSignedBootcore: Buffer;
		try {
			newSignedBootcore = await patchApoxiSecureBootcore(bootcore, { debug: options.debug });
		} catch (e) {
			options.debug(sprintf("Can't patch bootcore: %s", String(e)));
			return false;
		}

		const isPatched = await patchDataInFlashUsingDWD(dwd, {
			addr: 0xA0000000,
			data: newSignedBootcore,
			debug: options.debug,
		});
		if (isPatched) {
			options.debug("Success! Boot mode patched! Please reboot the phone. (^_^)");
			return true;
		} else {
			options.debug("Unlocking failed! :(");
			options.debug("An error occurred while waiting for a response from the unlocker. Please remove and reinstall the battery, then try again.");
			return false;
		}
	} else if (bcoreInfo.type == ApoxiBootcoreType.SECURE_UNSIGNED) {
		const isPatched = await patchDataInFlashUsingDWD(dwd, {
			addr: BOOT_MODE,
			data: uint32(0xFFFFFFFF),
			debug: options.debug,
		});

		if (isPatched) {
			options.debug("Success! Boot mode patched! Please reboot the phone. (^_^)");
			return true;
		} else {
			options.debug("Unlocking failed! :(");
			options.debug("An error occurred while waiting for a response from the unlocker. Please remove and reinstall the battery, then try again.");
			return false;
		}
	} else {
		options.debug(sprintf("Bootcore type %s is not supported %s", ApoxiBootcoreType[bcoreInfo.type]));
		return false;
	}
}

export async function findApoxyFreeMem(dwd: DWD, blockSize: number, options: DebugInterfaceOptions) {
	const addrsel = (await dwd.readMemory(EBU_ADDRSEL1, 4)).buffer.readUInt32LE(0);
	const ramSize = (1 << (27 - ((addrsel & 0xF0) >> 4)));
	const ramAddr = Number((BigInt(addrsel) & 0xFFFF0000n));
	options.debug(sprintf("RAM: %08X, %d MB", ramAddr, ramSize / 1024 / 1024));
	options.debug(sprintf("Searching for an empty RAM %dK block... (this may take a while)", blockSize / 1024));

	let emptyRamBlock = 0;
	for (let i = ramAddr; i < ramAddr + ramSize; i += blockSize) {
		if ((i % (1024 * 1024)) == 0)
			options.debug(sprintf("RAM scan progress: %d MB / %d MB", (i - ramAddr) / 1024 / 1024, ramSize / 1024 / 1024));

		const blockStart = await dwd.readMemory(i, 230);
		if (blockStart.buffer.every((v) => v == 0)) {
			const fullBlock = await dwd.readMemory(i, blockSize);
			if (fullBlock.buffer.every((v) => v == 0)) {
				emptyRamBlock = i;
				options.debug(sprintf("Found empty RAM block: %08X", emptyRamBlock));
				break;
			}
		}
	}

	if (!emptyRamBlock)
		options.debug("No empty ram blocks in RAM!!!");

	return emptyRamBlock >>> 0;
}

export async function runApoxiApp(dwd: DWD, app: Buffer, options: ApoxiRunAppOptions): Promise<ApoxiRunAppResult> {
	const { loadELF } = await import("@sie-js/creampie");

	const oldIrqHandler = (await dwd.readMemory(PRAM_IRQ_HANDLER, 4)).buffer.readUInt32LE(0);
	options.debug(sprintf("Old SWI handler: %08X", oldIrqHandler))

	const elf = loadELF(options.memoryAddr, app);
	const payload = Buffer.alloc(elf.ramSize);
	elf.image.copy(payload);
	for (const [index, value] of options.input.entries())
		payload.writeUInt32LE(value, elf.image.length + index * APP_WORD_SIZE);
	payload.writeUInt32LE(0xFFFFFFFF, elf.image.length + APP_LOG_LENGTH_OFFSET);
	payload.writeUInt32LE(oldIrqHandler, elf.image.length + APP_OLD_HANDLER_OFFSET);

	if (elf.ramSize > options.memorySize)
		throw new Error(sprintf("App ramSize %d less than ram block %d", elf.ramSize, options.memorySize));

	await dwd.writeMemory(options.memoryAddr, payload);
	const check = await dwd.readMemory(options.memoryAddr, payload.length);
	if (check.buffer.toString("hex") != payload.toString("hex")) {
		options.debug(check.buffer.toString("hex"));
		options.debug(payload.toString("hex"));
		throw new Error("Payload is corrupted.");
	}

	options.debug(sprintf("Payload entry: %08X", elf.entry));

	options.debug("Running app...");
	try {
		await dwd.writeMemory(PRAM_IRQ_HANDLER, uint32(elf.entry));
	} catch (e) {
		// fail is ok
	}

	options.debug(`Waiting ${Math.floor(options.timeout / 1000)} s to complete...`);
	await new Promise((resolve) => setTimeout(resolve, options.timeout));

	// Flush
	await dwd.getSerialPort()?.read(1024, 100);

	const imageEnd = elf.base + elf.image.length;
	const { buffer: result } = await dwd.readMemory(imageEnd, APP_IO_SIZE);
	const logLength = result.readUInt32LE(APP_LOG_LENGTH_OFFSET);
	const logTruncated = result.readUInt32LE(APP_LOG_TRUNCATED_OFFSET);

	const output = Array.from({ length: APP_ARG_COUNT }, (_, index) => result.readUInt32LE(APP_OUTPUT_OFFSET + index * APP_WORD_SIZE));

	try {
		payload.fill(0x00);
		await dwd.writeMemory(options.memoryAddr, payload);
	} catch (e) {
		// fail is ok
	}

	return {
		output,
		log: result.toString("utf8", APP_LOG_OFFSET, APP_LOG_OFFSET + logLength),
		logTruncated: logTruncated === 1,
	};
}

function uint32(value: number) {
	const buffer = Buffer.alloc(4);
	buffer.writeUInt32LE(value);
	return buffer;
}

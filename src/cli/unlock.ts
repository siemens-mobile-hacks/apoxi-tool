import { AppCommand, onCleanup } from "#src/utils/command.js";
import { CLIBaseOptions } from "#src/cli.js";
import { connectDWD, disconnectDWD } from "#src/utils/serial.js";
import { unlockApoxiBootloader, unlockApoxiSimLock } from "#src/lib/dwd.js";
import { confirm } from "@inquirer/prompts";
import chalk from "chalk";

export const cliUnlockBoot: AppCommand<CLIBaseOptions> = async (options) => {
	const dwd = await connectDWD(options.port, +options.baudrate, options.key);
	onCleanup(() => disconnectDWD(dwd));

	const confirmed = await confirm({
		message: chalk.red([
			`WARNING: Unlocking the APOXI bootloader MAY BREAK THE DEVICE and it may never work again.`,
			'MAKE A FULL BACKUP BEFORE THE OPERATION.',
			'Continue?'
		].join('\n')),
		default: false
	});

	if (confirmed) {
		await unlockApoxiBootloader(dwd, {
			debug: (log) => console.log(log),
		});
	}
};

export const cliUnlockSimLock: AppCommand<CLIBaseOptions> = async (options) => {
	const dwd = await connectDWD(options.port, +options.baudrate, options.key);
	onCleanup(() => disconnectDWD(dwd));

	const confirmed = await confirm({
		message: chalk.red([
			`WARNING: Unlocking the APOXI sim lock MAY BREAK THE DEVICE and it may never work again.`,
			'MAKE A FULL BACKUP BEFORE THE OPERATION.',
			'Continue?'
		].join('\n')),
		default: false
	});

	if (confirmed) {
		await unlockApoxiSimLock(dwd, {
			debug: (log) => console.log(log),
		});
	}
};

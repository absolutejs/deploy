import type * as Api from '../../src/index';
import type { Change } from '@absolutejs/changelog';

export const change: Change<typeof Api> = {
	kind: "added",
	summary: "Pin SSH host keys and support verified prebuilt deployments with checked recovery.",
	symbols: ["Target","sshTarget","SshTargetOptions","inspectDeploymentReadiness"]
};

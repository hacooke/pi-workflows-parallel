export type CoAgentLiveE2eOptions = {
  help: boolean;
  keep: boolean;
  model?: string;
  sharedPi: boolean;
};

export function parseArgs(argv: string[]): CoAgentLiveE2eOptions;
export function assertTempRoot(root: string, temporaryDirectory?: string): string;
export function main(argv?: string[]): Promise<void>;

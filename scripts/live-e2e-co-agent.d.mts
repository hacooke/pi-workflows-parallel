export type CoAgentLiveE2eOptions = {
  help: boolean;
  keep: boolean;
  model?: string;
  piw?: string;
  sharedPi: boolean;
  listScenarios: boolean;
  /** One parsed `--scenario` value per flag; flatten before use. */
  scenarios: string[][];
};

export function parseArgs(argv: string[]): CoAgentLiveE2eOptions;
export function assertTempRoot(root: string, temporaryDirectory?: string): string;
export function scenarioRunId(key: string): string;
export function scenarioStorePath(root: string, key: string): string;
export function main(argv?: string[]): Promise<void>;

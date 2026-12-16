import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
await import(require.resolve("tsx/esm"));
const runner = await import("./co-agent-cancel-runner.ts");
process.exitCode = await runner.main();

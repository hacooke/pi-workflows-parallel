import { errorMessage } from "../errors.js";

/**
 * Resolution of the co-agent runtime module at dispatch time.
 *
 * `@hacooke/pi-co-agent` is a hard dependency of this package, but it is still
 * pinned to an unpublished local checkout (`file:../pi-co-agent`), which a
 * packed consumer install cannot resolve. Loading the runtime lazily keeps every
 * non-co-agent workflow node loadable there.
 *
 * Release note: once `@hacooke/pi-co-agent`^0.2.0 is published, replace the
 * dynamic load in `engine.ts` with a static `import { runCoAgentNode }` from
 * `./co-agent/runtime.js` and drop this module.
 */

/** A co-agent node cannot load its runtime: the transport package is missing. */
export class CoAgentRuntimeUnavailableError extends Error {
  override readonly name = "CoAgentRuntimeUnavailableError";

  constructor(override readonly cause: string) {
    super(
      `Co-agent nodes require the @hacooke/pi-co-agent runtime, which this installation cannot load: ${cause}`,
    );
  }
}

/**
 * Load the co-agent runtime, converting a module-resolution failure into a clear
 * node error instead of a raw `ERR_MODULE_NOT_FOUND`.
 */
export async function loadCoAgentRuntime(
  load: () => Promise<typeof import("./runtime.js")> = () => import("./runtime.js"),
): Promise<typeof import("./runtime.js")> {
  try {
    return await load();
  } catch (error) {
    throw new CoAgentRuntimeUnavailableError(errorMessage(error));
  }
}

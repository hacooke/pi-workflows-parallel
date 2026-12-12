/**
 * Path rules shared by authoring validation, the co-agent runtime, and the
 * built-in input parsers.
 *
 * One predicate, so a rule change reaches every surface at once instead of
 * drifting between five copies. Only the lexical rule lives here: whether a
 * path exists, resolves inside a directory, or is a symlink is a filesystem
 * question each caller asks at the moment the directory is known.
 */

/**
 * True when `value` has a `..` segment under either separator.
 *
 * Both separators are split, because an authored path can travel between
 * platforms: a Windows-authored value is still inspected on a POSIX host, and
 * the reverse. A `..` segment is rejected outright rather than resolved, so no
 * caller has to reason about which of two spellings escaped a directory.
 */
export function hasParentSegment(value: string): boolean {
  return value.split(/[\\/]/u).includes("..");
}

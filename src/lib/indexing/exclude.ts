/**
 * Per-project exclude patterns, applied on top of the built-in skip rules.
 *
 * - Patterns are case-sensitive, use `/`, and are anchored at the repository
 *   root: `*.ts` matches only root files, `**\/*.ts` matches at any depth,
 *   the root included.
 * - `*` matches any run of characters within one segment, `?` exactly one
 *   character other than `/`, and `**` as a whole segment matches zero or
 *   more segments.
 * - A pattern that matches a directory excludes everything below it, so
 *   `docs/archive` and `docs/archive/**` both exclude that folder's contents
 *   (but not `docs/archive-2`).
 * - Every other character is literal, including `.`, `[]`, `{}`, `()` and
 *   `+`. Leading dots get no special treatment.
 *
 * Matching never goes through regular expressions, whose backtracking could
 * stall a job on patterns such as `*a*a*a*a*b`: each segment is matched
 * iteratively and a small table tracks progress across segments.
 */

/** Trims a pattern and drops one leading `/` or `./` and one trailing `/`. */
export function normalizeExcludePattern(pattern: string): string {
  return pattern
    .trim()
    .replace(/^(\.\/|\/)/, "")
    .replace(/\/$/, "");
}

/** Why a normalised pattern is not usable, or null when it is valid. */
export function excludePatternError(pattern: string): string | null {
  if (pattern === "") return "pattern is empty";
  if (pattern.startsWith("!")) return 'negated patterns (leading "!") are not supported';
  if (pattern.includes("\\")) return 'backslashes are not allowed; use "/" between folders';
  if (/\p{Cc}/u.test(pattern)) return "control characters are not allowed";
  for (const segment of pattern.split("/")) {
    if (segment === "" || segment === "." || segment === "..") {
      return 'empty, "." and ".." path segments are not allowed';
    }
    if (segment !== "**" && segment.includes("**")) return '"**" must be a whole path segment';
  }
  return null;
}

const GLOBSTAR = "**";

/** A pattern segment split into characters, or the `**` marker. */
type Segment = string[] | typeof GLOBSTAR;

/**
 * Wildcard match of one path segment. On a mismatch only the most recent `*`
 * is widened, which bounds the work by pattern length × name length.
 */
function matchSegment(pattern: string[], name: string[]): boolean {
  let p = 0;
  let n = 0;
  let star = -1;
  let resume = 0;
  while (n < name.length) {
    if (pattern[p] === "*") {
      star = p++;
      resume = n;
    } else if (p < pattern.length && (pattern[p] === "?" || pattern[p] === name[n])) {
      p++;
      n++;
    } else if (star >= 0) {
      p = star + 1;
      n = ++resume;
    } else {
      return false;
    }
  }
  while (pattern[p] === "*") p++;
  return p === pattern.length;
}

/** Whether `pattern` matches the path itself or one of its parent directories. */
function matchPath(pattern: Segment[], path: string[][]): boolean {
  // reached[j]: the pattern segments seen so far match the first j path segments.
  const reached = new Array<boolean>(path.length + 1).fill(false);
  reached[0] = true;
  for (const segment of pattern) {
    if (segment === GLOBSTAR) {
      for (let j = 1; j <= path.length; j++) reached[j] ||= reached[j - 1];
    } else {
      // Backwards, so reached[j - 1] still holds the previous row.
      for (let j = path.length; j > 0; j--) {
        reached[j] = reached[j - 1] && matchSegment(segment, path[j - 1]);
      }
      reached[0] = false;
    }
  }
  return reached.includes(true, 1);
}

/** Builds a predicate over repository-relative paths from normalised patterns. */
export function compileExcludePatterns(patterns: readonly string[]): (path: string) => boolean {
  const compiled: Segment[][] = patterns.map((pattern) =>
    pattern.split("/").map((segment) => (segment === GLOBSTAR ? GLOBSTAR : Array.from(segment))),
  );
  if (compiled.length === 0) return () => false;
  return (path) => {
    // Array.from splits by code point, so `?` consumes a whole character.
    const segments = path.split("/").map((segment) => Array.from(segment));
    return compiled.some((pattern) => matchPath(pattern, segments));
  };
}

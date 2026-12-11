import type Parser from "tree-sitter";
import type { Language } from "tree-sitter";
import { LANGUAGES, detectLanguage, fileCategory, type FileCategory, type SymbolKind } from "@/lib/indexing/languages";
import type { ChunkType } from "@/generated/prisma/enums";

export interface ParsedSymbol {
  /** True only for the synthesized file-level symbol (see createFileSymbol). */
  isFileSymbol?: boolean;
  name: string;
  qualifiedName: string;
  kind: SymbolKind;
  startLine: number;
  endLine: number;
  parentName: string | null;
  calls: string[];
  imports: string[];
  extends: string[];
  implements: string[];
}

export interface ParsedChunk {
  /** Qualified symbol name when this chunk is (part of) a symbol body, else null. */
  symbolName: string | null;
  /** Index into {@link ParsedFile.symbols} of the owning symbol, else null. */
  symbolIndex: number | null;
  kind: string;
  startLine: number;
  endLine: number;
  content: string;
  chunkType: ChunkType;
}

export interface ParsedFile {
  language: string;
  symbols: ParsedSymbol[];
  chunks: ParsedChunk[];
  /** Non-fatal parse note; indexing continued with fallback chunking. */
  error: string | null;
}

/** Upper bounds for one chunk, so no embedding request outgrows the model. */
export const MAX_CHUNK_LINES = 150;
export const MAX_CHUNK_CHARS = 24_000;

/** tree-sitter reads input through a callback in slices of this size. */
const PARSE_SLICE = 16 * 1024;

interface Decl {
  node: Parser.SyntaxNode;
  kind: SymbolKind;
  name: string;
  qualifiedName: string;
  parent: Decl | null;
  startLine: number;
  endLine: number;
}

const NAME_NODE_TYPES = new Set([
  "identifier",
  "property_identifier",
  "type_identifier",
  "field_identifier",
  "constant",
  "name",
  "word",
  "variable_name",
]);

/** Containers that do not count as a scope between a declaration and the file. */
const TRANSPARENT_PARENTS = new Set([
  "export_statement",
  "decorated_definition",
  "ambient_declaration",
  "declaration_list",
]);

const TOP_LEVEL_TYPES = new Set(["program", "module", "translation_unit", "source_file", "compilation_unit"]);

const FUNCTION_VALUE_TYPES = new Set(["arrow_function", "function_expression", "function", "generator_function"]);

/** Node types that declare a signature without a body (overloads, abstract methods). */
const SIGNATURE_NODE_TYPES = new Set(["method_signature", "function_signature", "abstract_method_signature"]);

const CLASS_LIKE: ReadonlySet<SymbolKind> = new Set<SymbolKind>(["class", "interface"]);

/** Resolved grammars, populated by {@link preloadGrammars} before parsing. */
const grammarCache = new Map<string, Language>();
let preload: Promise<void> | null = null;

/**
 * The tree-sitter runtime constructor, loaded lazily by
 * {@link preloadGrammars}. A static import would fail module load before any
 * error handling could explain a broken native binding (e.g. a prebuild
 * needing a newer libstdc++ than the host provides).
 */
let ParserCtor: typeof Parser | null = null;
let treeSitterLoadError: string | null = null;

/** Thrown when the tree-sitter native binding itself cannot load. */
export class TreeSitterUnavailableError extends Error {
  constructor(detail: string) {
    super(
      `tree-sitter failed to load (${detail}). Rebuild the native bindings from source ` +
        `(npm rebuild tree-sitter tree-sitter-*) or run on a system whose libstdc++ ` +
        `provides GLIBCXX_3.4.31 or newer (Debian trixie+).`,
    );
    this.name = "TreeSitterUnavailableError";
  }
}

/**
 * Loads the tree-sitter runtime and every available grammar once. Must be
 * awaited before {@link parseFile}. Individual grammar failures degrade that
 * language to block chunking; a failure to load the tree-sitter binding
 * itself throws {@link TreeSitterUnavailableError} so the worker refuses to
 * start instead of silently indexing everything without AST support.
 */
export function preloadGrammars(): Promise<void> {
  preload ??= (async () => {
    try {
      const mod = (await import("tree-sitter")) as { default?: typeof Parser };
      ParserCtor = mod.default ?? (mod as unknown as typeof Parser);
    } catch (err) {
      treeSitterLoadError = (err as Error).message;
      throw new TreeSitterUnavailableError(treeSitterLoadError);
    }
    await Promise.all(
      Object.entries(LANGUAGES).map(async ([id, def]) => {
        try {
          const loaded = await def.loadGrammar();
          if (loaded) grammarCache.set(id, loaded as Language);
        } catch {
          // Language stays unavailable; files fall back to block chunking.
        }
      }),
    );
  })();
  return preload;
}

/**
 * Parses a file with tree-sitter, extracting symbols (declarations),
 * relationships (calls, imports, heritage) and semantic chunks. Falls back
 * to plain block chunking when the language lacks AST support or parsing
 * fails — a malformed file never aborts an indexing job.
 */
export function parseFile(path: string, content: string): ParsedFile {
  const { id, supportsAst, definition: def } = detectLanguage(path);
  const category = fileCategory(path);

  if (id === "markdown") return parseMarkdown(path, content);
  const fallback = (error: string | null): ParsedFile => ({
    language: id,
    symbols: [],
    chunks: fallbackChunks(content, category),
    error,
  });
  if (!supportsAst) return fallback(null);

  if (!ParserCtor) {
    return fallback(
      treeSitterLoadError
        ? `tree-sitter failed to load: ${treeSitterLoadError}`
        : "tree-sitter grammars are not loaded yet (preloadGrammars was not awaited)",
    );
  }
  const grammar = grammarCache.get(id);
  if (!grammar) return fallback(`No tree-sitter grammar loaded for language "${id}"`);

  let tree: Parser.Tree;
  try {
    const parser = new ParserCtor();
    parser.setLanguage(grammar);
    // A callback input has no size limit (string input is capped at 32 KiB).
    tree = parser.parse((index) => content.slice(index, index + PARSE_SLICE));
  } catch (err) {
    return fallback(`Parse failed: ${(err as Error).message}`);
  }

  const declarations = def.declarations ?? {};
  const callTypes = new Set<string>(def.callNodeTypes ?? []);
  const importTypes = new Set<string>(def.importNodeTypes ?? []);

  // 1. Collect declarations (iterative pre-order walk; trees can be deep).
  let decls: Decl[] = [];
  const declNodeIds = new Set<number>();
  const stack: Array<{ node: Parser.SyntaxNode; parent: Decl | null }> = [{ node: tree.rootNode, parent: null }];
  while (stack.length) {
    const { node, parent } = stack.pop()!;
    let scope = parent;
    const declared = declarations[node.type];
    // The decorated wrapper is the declaration; skip the definition inside.
    if (declared && node.parent?.type !== "decorated_definition") {
      const decl = toDecl(node, declared, parent);
      if (decl) {
        decls.push(decl);
        declNodeIds.add(node.id);
        scope = decl;
      }
    }
    for (let i = node.childCount - 1; i >= 0; i--) {
      const child = node.child(i);
      if (child) stack.push({ node: child, parent: scope });
    }
  }

  // Rust `impl T` scopes its methods under T. When T is also declared in this
  // file the impl would be a second "T" symbol (kind module) shadowing the
  // type: drop it and reparent its methods onto the type declaration.
  for (const d of [...decls]) {
    if (d.node.type !== "impl_item") continue;
    const typeDecl = decls.find(
      (o) => o !== d && o.qualifiedName === d.qualifiedName && (o.kind === "class" || o.kind === "enum"),
    );
    if (!typeDecl) continue;
    for (const child of decls) {
      if (child.parent === d) {
        child.parent = typeDecl;
        if (child.kind === "function") child.kind = "method";
      }
    }
    decls.splice(decls.indexOf(d), 1);
  }

  // Go methods are top-level declarations whose receiver names the owning
  // type: `func (t T) M()` is T.M, not a free function M.
  for (const d of decls) {
    if (d.node.type !== "method_declaration" || d.parent) continue;
    const receiver = goReceiverType(d.node);
    if (!receiver) continue;
    const owner = decls.find((o) => o !== d && o.name === receiver && (o.kind === "class" || o.kind === "type"));
    if (!owner) continue;
    d.parent = owner;
  }

  // Recompute qualified names from parent chains (reparenting above changed
  // some), then drop signature-only declarations that an implementation in
  // this file supersedes (TS overloads): the signature symbol would carry
  // empty calls and shadow the real one in name lookups.
  for (const d of decls) {
    let qualified = d.name;
    let parent = d.parent;
    for (let depth = 0; parent && depth < 32; depth++) {
      qualified = `${parent.name}.${qualified}`;
      parent = parent.parent;
    }
    d.qualifiedName = qualified;
  }
  const implemented = new Set(
    decls.filter((d) => !SIGNATURE_NODE_TYPES.has(d.node.type)).map((d) => d.qualifiedName),
  );
  decls = decls.filter((d) => !SIGNATURE_NODE_TYPES.has(d.node.type) || !implemented.has(d.qualifiedName));

  decls.sort((a, b) => a.startLine - b.startLine || b.endLine - a.endLine);

  // 2. Symbols: a synthesized module symbol carries file-level calls/imports
  //    (route registrations, top-level uses), then one per declaration.
  const fileRelations = collectRelations(tree.rootNode, callTypes, importTypes, def.id, declNodeIds);
  const fileSymbol = createFileSymbol(path, fileRelations.calls, fileRelations.imports);
  const symbols: ParsedSymbol[] = fileSymbol ? [fileSymbol] : [];
  const symbolIndexOf = new Map<Decl, number>();
  for (const d of decls) {
    const relations = collectRelations(d.node, callTypes, importTypes, def.id);
    const heritage = extractHeritage(d.node);
    symbolIndexOf.set(d, symbols.length);
    symbols.push({
      name: d.name,
      qualifiedName: d.qualifiedName,
      kind: d.kind,
      startLine: d.startLine,
      endLine: d.endLine,
      parentName: d.parent?.qualifiedName ?? null,
      calls: relations.calls,
      imports: relations.imports,
      extends: heritage.extends,
      implements: heritage.implements,
    });
  }

  // 3. Chunks: one per declaration + gap blocks for code between them.
  const lines = content.split("\n");
  const codeType: ChunkType = category === "test" ? "test" : "code";
  const chunks: ParsedChunk[] = [];
  let cursor = 0; // first line (0-based) not yet covered by any chunk
  for (const d of decls) {
    if (d.startLine - 1 > cursor) {
      chunks.push(...blockChunks(lines, cursor, d.startLine - 2, null, null, "module", category));
    }
    chunks.push(
      ...blockChunks(lines, d.startLine - 1, d.endLine - 1, d.qualifiedName, symbolIndexOf.get(d)!, d.kind, category).map(
        (c) => ({ ...c, chunkType: codeType }),
      ),
    );
    // Nested declarations end before their parent; never move backwards.
    cursor = Math.max(cursor, d.endLine);
  }
  if (cursor < lines.length) {
    chunks.push(...blockChunks(lines, cursor, lines.length - 1, null, null, "module", category));
  }

  return { language: id, symbols, chunks: finalizeChunks(chunks), error: null };
}

function toDecl(node: Parser.SyntaxNode, declared: SymbolKind, parent: Decl | null): Decl | null {
  let kind = declared;
  const target = node.type === "decorated_definition" ? (node.childForFieldName("definition") ?? node) : node;
  if (target.type === "class_definition") kind = "class";

  if (kind === "constant") {
    // Only module-scope constants are symbols — every local variable would
    // otherwise flood the index. `const f = () => {}` is a function.
    if (!isModuleScope(node)) return null;
    if (declaratorValue(node) && FUNCTION_VALUE_TYPES.has(declaratorValue(node)!.type)) kind = "function";
    // C/C++ function prototypes are `declaration` nodes with a function declarator.
    else if (hasFunctionDeclarator(node)) kind = "function";
  }
  if (kind === "function" && parent && CLASS_LIKE.has(parent.kind)) kind = "method";

  const name = extractName(target);
  if (!name) return null;
  return {
    node,
    kind,
    name,
    qualifiedName: parent ? `${parent.qualifiedName}.${name}` : name,
    parent,
    startLine: node.startPosition.row + 1,
    endLine: node.endPosition.row + 1,
  };
}

function isModuleScope(node: Parser.SyntaxNode): boolean {
  let parent = node.parent;
  while (parent && TRANSPARENT_PARENTS.has(parent.type)) parent = parent.parent;
  return !!parent && TOP_LEVEL_TYPES.has(parent.type);
}

/** The owning type name of a Go method receiver: `(t *T[P])` -> `T`. */
function goReceiverType(node: Parser.SyntaxNode): string | null {
  const receiver = node.childForFieldName("receiver");
  if (!receiver) return null;
  const parts = receiver.text.replace(/^\(/, "").replace(/\)$/, "").trim().split(/\s+/);
  const last = parts[parts.length - 1] ?? "";
  return last.replace(/^\*/, "").match(/^[A-Za-z_]\w*/)?.[0] ?? null;
}

/** True when a declaration's declarator chain contains a function declarator (C/C++ prototypes). */
function hasFunctionDeclarator(node: Parser.SyntaxNode): boolean {
  let declarator = node.childForFieldName("declarator");
  for (let depth = 0; declarator && depth < 6; depth++) {
    if (declarator.type === "function_declarator") return true;
    declarator = declarator.childForFieldName("declarator") ?? declarator.childForFieldName("name");
  }
  return node.namedChildren.some((c) => c.type === "function_declarator");
}

function declaratorValue(node: Parser.SyntaxNode): Parser.SyntaxNode | null {
  for (const child of node.namedChildren) {
    if (child.type === "variable_declarator") return child.childForFieldName("value");
  }
  return null;
}

/** The declared name of a node, or null when it has none (anonymous). */
function extractName(node: Parser.SyntaxNode): string | null {
  const byField = node.childForFieldName("name");
  if (byField) return cleanName(byField.text);
  // `const x = <expr>` — the declared name sits on the variable declarator,
  // not the declaration (the value expression must not leak into the name).
  for (const child of node.namedChildren) {
    if (child.type === "variable_declarator") {
      const n = child.childForFieldName("name");
      if (n) return cleanName(n.text);
    }
  }
  // Rust `impl Type` / `impl Trait for Type`.
  const implType = node.type === "impl_item" ? node.childForFieldName("type") : null;
  if (implType) return cleanName(implType.text);
  // C-family: the name is nested inside the declarator chain.
  let declarator = node.childForFieldName("declarator");
  for (let depth = 0; declarator && depth < 6; depth++) {
    if (NAME_NODE_TYPES.has(declarator.type)) return cleanName(declarator.text);
    declarator = declarator.childForFieldName("declarator") ?? declarator.childForFieldName("name");
  }
  // Last resort: the first name-like node close to the declaration.
  const queue: Parser.SyntaxNode[] = [...node.namedChildren];
  for (let visited = 0; queue.length && visited < 24; visited++) {
    const current = queue.shift()!;
    if (NAME_NODE_TYPES.has(current.type) && current.text.length < 200) return cleanName(current.text);
    queue.push(...current.namedChildren.slice(0, 8));
  }
  return null;
}

function cleanName(text: string): string | null {
  const name = text
    .replace(/["'`]/g, "")
    .replace(/<.*$/s, "")
    .trim()
    .split(/[.:]+/)
    .pop();
  return name && /^[^\s(){}]+$/.test(name) && name.length < 200 ? name : null;
}

/**
 * A synthesized module-level symbol for a file when it has top-level
 * calls/imports. Gives file-level relationships (e.g. route registrations,
 * global imports) a home in the structural index.
 */
function createFileSymbol(path: string, calls: string[], imports: string[]): ParsedSymbol | null {
  if (calls.length === 0 && imports.length === 0) return null;
  const name = path.split("/").pop() ?? path;
  return {
    isFileSymbol: true,
    name,
    qualifiedName: name,
    kind: "module",
    startLine: 1,
    endLine: 1,
    parentName: null,
    calls,
    imports,
    extends: [],
    implements: [],
  };
}

/**
 * Collects call targets and imported modules under `root`. Subtrees rooted
 * at a node in `skip` are pruned — used to gather file-level relations
 * without double counting what declarations already recorded.
 */
function collectRelations(
  root: Parser.SyntaxNode,
  callTypes: Set<string>,
  importTypes: Set<string>,
  languageId: string,
  skip?: Set<number>,
): { calls: string[]; imports: string[] } {
  const calls = new Set<string>();
  const imports = new Set<string>();
  const stack: Parser.SyntaxNode[] = [root];
  while (stack.length) {
    const current = stack.pop()!;
    if (skip?.has(current.id)) continue;
    if (callTypes.has(current.type)) {
      const fn =
        current.childForFieldName("function") ??
        current.childForFieldName("method") ??
        current.childForFieldName("constructor") ??
        current.childForFieldName("name");
      const name = cleanCallName(fn ? fn.text : current.text);
      if (name) calls.add(name);
    }
    if (importTypes.has(current.type)) {
      const mod = importModuleFrom(current.text, languageId);
      if (mod) imports.add(mod);
    }
    for (const child of current.children) stack.push(child);
  }
  return { calls: [...calls], imports: [...imports] };
}

/** `a.b.c(args)` → `a.b.c`; chained or multi-line callees keep their head. */
function cleanCallName(text: string): string | null {
  const name = text.trim().split(/[\s(]/)[0].replace(/^new\s+/, "");
  return name && name.length <= 200 ? name : null;
}

const JS_IMPORT = /(?:import|export)[^'"]*?['"]([^'"]+)['"]/;
const IMPORT_REGEXES: Record<string, RegExp> = {
  typescript: JS_IMPORT,
  tsx: JS_IMPORT,
  javascript: JS_IMPORT,
  python: /^\s*from\s+(\S+?)\s+import|^\s*import\s+([\w.]+)/,
  go: /"([^"]+)"/,
  rust: /^use\s+([\w:]+)/,
  java: /^import\s+(?:static\s+)?([\w.]+)/,
  c: /^#\s*include\s*[<"]([^>"]+)[>"]/,
  cpp: /^#\s*include\s*[<"]([^>"]+)[>"]/,
  csharp: /^using\s+(?:static\s+)?([\w.]+)/,
  php: /^use\s+([\w\\]+)/,
};

function importModuleFrom(text: string, languageId: string): string | null {
  const match = text.match(IMPORT_REGEXES[languageId] ?? /"([^"]+)"/);
  if (!match) return null;
  return match.slice(1).find(Boolean) ?? null;
}

const EXTENDS_CLAUSES = new Set([
  "extends_clause",
  "extends_type_clause",
  "extends_interfaces", // Java interface heritage: `interface I extends J`
  "superclass",
  "base_class_clause",
  "base_clause",
  "base_list",
]);
const IMPLEMENTS_CLAUSES = new Set(["implements_clause", "super_interfaces", "class_interface_clause"]);
/** Wrappers whose children are the actual heritage clauses. */
const HERITAGE_WRAPPERS = new Set(["class_heritage", "decorated_definition", "class_definition"]);

/** Supertypes named in a declaration's header (never from its body). */
function extractHeritage(node: Parser.SyntaxNode): { extends: string[]; implements: string[] } {
  const ext: string[] = [];
  const impl: string[] = [];
  const visit = (parent: Parser.SyntaxNode, depth: number) => {
    // Python: `class A(Base, metaclass=M)`.
    const superclasses = parent.type === "class_definition" ? parent.childForFieldName("superclasses") : null;
    if (superclasses) ext.push(...typeNames(superclasses.text));
    for (const child of parent.children) {
      if (EXTENDS_CLAUSES.has(child.type)) ext.push(...typeNames(child.text));
      else if (IMPLEMENTS_CLAUSES.has(child.type)) impl.push(...typeNames(child.text));
      else if (HERITAGE_WRAPPERS.has(child.type) && depth < 2) {
        const before = ext.length + impl.length;
        visit(child, depth + 1);
        // JavaScript: `class_heritage` holds the bare superclass expression.
        if (child.type === "class_heritage" && ext.length + impl.length === before) {
          ext.push(...typeNames(child.text));
        }
      }
    }
  };
  visit(node, 0);
  return { extends: [...new Set(ext)], implements: [...new Set(impl)] };
}

/** `extends Base<T>, pkg.Other(arg)` → ["Base", "pkg.Other"]. */
function typeNames(clause: string): string[] {
  const text = clause.replace(/^\s*(extends|implements|:|<|\()\s*/, "").replace(/\)\s*$/, "");
  const names: string[] = [];
  let depth = 0;
  let current = "";
  for (const ch of `${text},`) {
    if (ch === "<" || ch === "(" || ch === "[") depth += 1;
    else if (ch === ">" || ch === ")" || ch === "]") depth -= 1;
    else if (ch === "," && depth <= 0) {
      const name = current.trim().replace(/^(public|protected|private|virtual)\s+/g, "");
      if (/^[\w.$\\:]+$/.test(name)) names.push(name);
      current = "";
      depth = 0;
    } else if (depth === 0) current += ch;
  }
  return names;
}

/** Splits a 0-based inclusive line range into blocks of at most MAX_CHUNK_LINES. */
function blockChunks(
  lines: string[],
  start: number,
  end: number,
  symbolName: string | null,
  symbolIndex: number | null,
  kind: string,
  category: FileCategory,
): ParsedChunk[] {
  const chunks: ParsedChunk[] = [];
  const chunkType: ChunkType = category;
  let blockStart = start;
  while (blockStart <= end) {
    let blockEnd = Math.min(blockStart + MAX_CHUNK_LINES - 1, end);
    if (blockEnd < end) {
      // Prefer breaking on a blank line just before the hard limit.
      for (let i = blockEnd; i > blockStart + 20 && i > blockEnd - 40; i--) {
        if (lines[i]?.trim() === "") {
          blockEnd = i;
          break;
        }
      }
    }
    chunks.push({
      symbolName,
      symbolIndex,
      kind,
      startLine: blockStart + 1,
      endLine: blockEnd + 1,
      content: lines.slice(blockStart, blockEnd + 1).join("\n"),
      chunkType,
    });
    blockStart = blockEnd + 1;
  }
  return chunks;
}

/** Splits a chunk whose text exceeds MAX_CHUNK_CHARS (long or minified lines). */
function splitByChars(chunk: ParsedChunk): ParsedChunk[] {
  if (chunk.content.length <= MAX_CHUNK_CHARS) return [chunk];
  const out: ParsedChunk[] = [];
  let buffer: string[] = [];
  let size = 0;
  let bufferStart = chunk.startLine;
  const flush = (nextStart: number) => {
    if (buffer.length) {
      out.push({ ...chunk, startLine: bufferStart, endLine: nextStart - 1, content: buffer.join("\n") });
    }
    buffer = [];
    size = 0;
    bufferStart = nextStart;
  };
  chunk.content.split("\n").forEach((line, offset) => {
    const lineNo = chunk.startLine + offset;
    if (line.length > MAX_CHUNK_CHARS) {
      flush(lineNo);
      let i = 0;
      while (i < line.length) {
        let end = Math.min(i + MAX_CHUNK_CHARS, line.length);
        // Never split a surrogate pair: a lone surrogate cannot be stored in
        // PostgreSQL text and would fail the whole file's transaction.
        if (end < line.length) {
          const code = line.charCodeAt(end - 1);
          if (code >= 0xd800 && code <= 0xdbff) end -= 1;
        }
        out.push({ ...chunk, startLine: lineNo, endLine: lineNo, content: line.slice(i, end) });
        i = end;
      }
      bufferStart = lineNo + 1;
      return;
    }
    if (size + line.length + 1 > MAX_CHUNK_CHARS) flush(lineNo);
    buffer.push(line);
    size += line.length + 1;
  });
  flush(chunk.endLine + 1);
  return out;
}

/**
 * Enforces the size cap, drops whitespace-only chunks, and removes exact
 * duplicates (a one-line class and its one-line method share the same text).
 */
function finalizeChunks(chunks: ParsedChunk[]): ParsedChunk[] {
  const seen = new Set<string>();
  const out: ParsedChunk[] = [];
  for (const chunk of chunks.flatMap(splitByChars)) {
    if (!chunk.content.trim()) continue;
    const key = `${chunk.startLine}\u0000${chunk.content}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(chunk);
  }
  return out;
}

/** Block-based fallback used when no AST support exists. */
export function fallbackChunks(content: string, category: FileCategory): ParsedChunk[] {
  if (!content.trim()) return [];
  const lines = content.split("\n");
  return finalizeChunks(blockChunks(lines, 0, lines.length - 1, null, null, "module", category));
}

/** Documentation sections for markdown, split on headings. */
export function parseMarkdown(_path: string, content: string): ParsedFile {
  const symbols: ParsedSymbol[] = [];
  const chunks: ParsedChunk[] = [];
  const lines = content.split("\n");
  let heading: { name: string; line: number } | null = null;
  let sectionStart = 0;

  const flush = (endLine: number) => {
    if (endLine < sectionStart || !lines.slice(sectionStart, endLine + 1).join("\n").trim()) return;
    let symbolIndex: number | null = null;
    if (heading) {
      symbolIndex = symbols.length;
      symbols.push({
        name: heading.name,
        qualifiedName: heading.name,
        kind: "section",
        startLine: heading.line + 1,
        endLine: endLine + 1,
        parentName: null,
        calls: [],
        imports: [],
        extends: [],
        implements: [],
      });
    }
    chunks.push(
      ...blockChunks(
        lines,
        sectionStart,
        endLine,
        heading ? `docs:${heading.name}` : null,
        symbolIndex,
        heading ? "section" : "module",
        "documentation",
      ),
    );
  };

  // A fence is closed only by a run of the SAME marker character at least as
  // long as the opening run (CommonMark): a `~~~` line inside a ``` block is
  // content, not the closing fence.
  let fence: { marker: string; length: number } | null = null;
  for (let i = 0; i < lines.length; i++) {
    const fenceRun = lines[i].match(/^\s*(`{3,}|~{3,})/)?.[1];
    if (fenceRun) {
      if (!fence) fence = { marker: fenceRun[0], length: fenceRun.length };
      else if (fenceRun[0] === fence.marker && fenceRun.length >= fence.length) fence = null;
      continue;
    }
    if (fence) continue; // `# comment` inside a code block is not a heading
    const match = lines[i].match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (match) {
      flush(i - 1);
      heading = { name: match[2].trim().slice(0, 200), line: i };
      sectionStart = i;
    }
  }
  flush(lines.length - 1);
  return {
    language: "markdown",
    symbols,
    chunks: finalizeChunks(chunks).map((c) => ({ ...c, content: c.content.trim() })),
    error: null,
  };
}

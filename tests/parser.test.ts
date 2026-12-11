import { beforeAll, describe, expect, it } from "vitest";
import {
  fallbackChunks,
  MAX_CHUNK_CHARS,
  MAX_CHUNK_LINES,
  parseFile,
  parseMarkdown,
  preloadGrammars,
} from "@/lib/indexing/parser";

const MODEL_TS = `export interface Order {
  id: string;
  state: string;
  expiresAt: Date | null;
}

export class OrderRepository {
  private static orders: Order[] = [];

  static findById(id: string): Order | undefined {
    return OrderRepository.orders.find((o) => o.id === id);
  }

  static find(filter: { state: string }): Order[] {
    return OrderRepository.orders.filter((o) => o.state === filter.state);
  }

  static save(order: Order): void {
    OrderRepository.orders.push(order);
  }
}
`;

const SERVICE_TS = `import { Order } from './model';
import { notify } from '../notify/service';

export class OrderService {
  cancelOrder(id: string): boolean {
    const order = Order.findById(id);
    if (order.isExpired()) {
      notify.sendExpiring(id);
    }
    order.state = 'cancelled';
    return true;
  }

  listPending(): string[] {
    return Order.find({ state: 'pending' }).map((o) => o.id);
  }
}
`;

const SERVICE_PY = `import smtplib


class NotificationService:
    def __init__(self, smtp_host: str):
        self.smtp_host = smtp_host

    def send_expiring(self, order_id: str) -> None:
        print(f"notifying about expiring order {order_id}")

    def send_cancelled(self, order_id: str) -> None:
        print(f"notifying about cancelled order {order_id}")


def notify_expired_orders(service: NotificationService, ids: list[str]) -> None:
    for order_id in ids:
        service.send_expiring(order_id)
`;

const FLOWS_MD = `# Order flows

## Expiry

When a pickup reservation expires, \`OrderService.cancelOrder\` is invoked
through the expiry worker, and \`NotificationService.send_expiring\` notifies
the customer.

## Cancellation

Cancellations set the order state to \`cancelled\` and send a notification.
`;

function symbol(parsed: ReturnType<typeof parseFile>, qualifiedName: string) {
  return parsed.symbols.find((s) => s.qualifiedName === qualifiedName);
}

describe("parser", () => {
  beforeAll(async () => {
    await preloadGrammars();
  });

  describe("typescript", () => {
    it("extracts interface, class and method symbols with kinds and line spans", () => {
      const parsed = parseFile("src/orders/model.ts", MODEL_TS);
      expect(parsed.language).toBe("typescript");
      expect(parsed.error).toBeNull();

      const order = symbol(parsed, "Order");
      expect(order).not.toBeNull();
      expect(order!.kind).toBe("interface");
      expect(order!.name).toBe("Order");
      expect(order!.parentName).toBeNull();
      expect(order!.startLine).toBe(1);
      expect(order!.endLine).toBe(5);

      const repo = symbol(parsed, "OrderRepository");
      expect(repo!.kind).toBe("class");
      expect(repo!.startLine).toBe(7);
      expect(repo!.endLine).toBe(21);

      const findById = symbol(parsed, "OrderRepository.findById");
      expect(findById!.kind).toBe("method");
      expect(findById!.parentName).toBe("OrderRepository");
      expect(findById!.startLine).toBe(10);
      expect(findById!.endLine).toBe(12);
      expect(findById!.calls).toContain("OrderRepository.orders.find");
    });

    it("skips class fields as constants but keeps module-scope declarations", () => {
      const parsed = parseFile("src/orders/model.ts", MODEL_TS);
      const names = parsed.symbols.map((s) => s.qualifiedName);
      expect(names).toContain("Order");
      expect(names).not.toContain("OrderRepository.orders");
    });

    it("emits a module file symbol carrying file-level imports", () => {
      const parsed = parseFile("src/orders/service.ts", SERVICE_TS);
      const mod = parsed.symbols.find((s) => s.kind === "module");
      expect(mod).not.toBeNull();
      // Explicit marker: the pipeline inherits file-level relations only from
      // the synthesized symbol, never from a same-shaped real declaration.
      expect(mod!.isFileSymbol).toBe(true);
      expect(mod!.name).toBe("service.ts");
      expect(mod!.qualifiedName).toBe("service.ts");
      expect(mod!.imports).toEqual(["../notify/service", "./model"]);
      expect(mod!.calls).toEqual([]);
    });

    it("records calls per method", () => {
      const parsed = parseFile("src/orders/service.ts", SERVICE_TS);
      const cancel = symbol(parsed, "OrderService.cancelOrder");
      expect(cancel!.calls).toContain("Order.findById");
      expect(cancel!.calls).toContain("notify.sendExpiring");
      expect(cancel!.calls).toContain("order.isExpired");

      const pending = symbol(parsed, "OrderService.listPending");
      expect(pending!.calls).toContain("Order.find");
    });

    it("chunks declarations and gap blocks separately", () => {
      const parsed = parseFile("src/orders/service.ts", SERVICE_TS);
      const cancelChunk = parsed.chunks.find((c) => c.symbolName === "OrderService.cancelOrder");
      expect(cancelChunk).not.toBeNull();
      expect(cancelChunk!.kind).toBe("method");
      expect(cancelChunk!.chunkType).toBe("code");
      expect(cancelChunk!.content).toContain("Order.findById");

      const importGap = parsed.chunks.find((c) => c.symbolName === null);
      expect(importGap).not.toBeNull();
      expect(importGap!.kind).toBe("module");
      expect(importGap!.content).toContain("import { Order } from './model';");
    });
  });

  describe("python", () => {
    it("extracts classes, methods and module-level imports when the grammar loads", () => {
      const parsed = parseFile("src/notify/service.py", SERVICE_PY);
      expect(parsed.language).toBe("python");
      expect(parsed.error).toBeNull();
      const names = parsed.symbols.map((s) => s.qualifiedName);
      expect(names).toContain("NotificationService");
      expect(names).toContain("NotificationService.send_expiring");
      expect(parsed.symbols[0].kind).toBe("module");
      expect(parsed.chunks.length).toBeGreaterThan(0);
      expect(parsed.chunks.every((c) => c.chunkType === "code")).toBe(true);
      expect(parsed.chunks.map((c) => c.content).join("\n")).toContain("class NotificationService");
    });

    it("falls back to chunking without symbols when the grammar is unavailable", () => {
      // The JS/python prebuilt grammars do not load under tree-sitter 0.25.1
      // in some environments; the parser must degrade to block chunking
      // instead of crashing an index job. Either way chunks must exist, and
      // a parse note must coincide with having no symbols (never both).
      const parsed = parseFile("src/notify/service.py", SERVICE_PY);
      expect(parsed.chunks.length).toBeGreaterThan(0);
      expect(parsed.chunks.map((c) => c.content).join("\n")).toContain("NotificationService");
      if (parsed.error) {
        expect(parsed.symbols).toEqual([]);
      } else {
        expect(parsed.symbols.map((s) => s.qualifiedName)).toContain("NotificationService");
      }
    });
  });

  describe("markdown", () => {
    it("splits documentation on headings into section symbols and chunks", () => {
      const parsed = parseMarkdown("docs/FLOWS.md", FLOWS_MD);
      expect(parsed.language).toBe("markdown");

      const names = parsed.symbols.map((s) => s.qualifiedName);
      expect(names).toEqual(["Order flows", "Expiry", "Cancellation"]);
      for (const s of parsed.symbols) expect(s.kind).toBe("section");

      expect(parsed.chunks).toHaveLength(3);
      for (const c of parsed.chunks) expect(c.chunkType).toBe("documentation");
      expect(parsed.chunks[0].symbolName).toBe("docs:Order flows");
      expect(parsed.chunks[0].content).toContain("# Order flows");
      expect(parsed.chunks[1].symbolName).toBe("docs:Expiry");
      expect(parsed.chunks[1].content).toContain("OrderService.cancelOrder");
    });
  });

  describe("fallbackChunks", () => {
    it("line-splits long files at MAX_CHUNK_LINES", () => {
      const lines = Array.from({ length: MAX_CHUNK_LINES * 2 + 7 }, (_, i) => `line ${i + 1}`);
      const chunks = fallbackChunks(lines.join("\n"), "code");
      expect(chunks).toHaveLength(3);
      expect(chunks[0].startLine).toBe(1);
      expect(chunks[0].endLine).toBe(MAX_CHUNK_LINES);
      expect(chunks[0].content).toContain("line 1");
      expect(chunks[1].startLine).toBe(MAX_CHUNK_LINES + 1);
      expect(chunks[2].startLine).toBe(MAX_CHUNK_LINES * 2 + 1);
      for (const c of chunks) {
        expect(c.symbolName).toBeNull();
        expect(c.kind).toBe("module");
      }
    });

    it("prefers a blank-line break near the hard limit", () => {
      const lines = Array.from({ length: MAX_CHUNK_LINES * 2 }, (_, i) => (i === MAX_CHUNK_LINES + 2 ? "" : `l${i}`));
      const chunks = fallbackChunks(lines.join("\n"), "code");
      expect(chunks).toHaveLength(2);
      expect(chunks[0].endLine).toBeLessThanOrEqual(MAX_CHUNK_LINES);
      expect(chunks[0].endLine).toBeGreaterThan(MAX_CHUNK_LINES - 40);
    });

    it("maps the category onto the chunk type and returns nothing for empty input", () => {
      expect(fallbackChunks("", "code")).toEqual([]);
      const docs = fallbackChunks("hello\nworld\n", "documentation");
      expect(docs).toHaveLength(1);
      expect(docs[0].chunkType).toBe("documentation");
      const cfg = fallbackChunks("a: 1\n", "configuration");
      expect(cfg[0].chunkType).toBe("configuration");
    });

    it("splits a single over-long line at MAX_CHUNK_CHARS", () => {
      const chunks = fallbackChunks("a".repeat(MAX_CHUNK_CHARS * 2 + 10), "code");
      expect(chunks.length).toBeGreaterThan(1);
      for (const c of chunks) expect(c.content.length).toBeLessThanOrEqual(MAX_CHUNK_CHARS);
    });

    it("never splits a surrogate pair when slicing an over-long line", () => {
      // Odd offset: the MAX_CHUNK_CHARS boundary lands between the halves of
      // an astral character if slicing is by raw code units.
      const chunks = fallbackChunks("a" + "😀".repeat(13000), "code");
      expect(chunks.length).toBeGreaterThan(1);
      for (const c of chunks) {
        expect(c.content.length).toBeLessThanOrEqual(MAX_CHUNK_CHARS);
        expect(c.content).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
      }
      expect(chunks.map((c) => c.content).join("")).toBe("a" + "😀".repeat(13000));
    });
  });

  describe("constants and arrow functions", () => {
    const SRC = [
      "export const LIMIT = 10;",
      "export const handler = () => LIMIT;",
      "const helper = (x: number) => x + 1;",
      "export function run(): number {",
      "  const inner = () => 0;",
      "  const value = 1;",
      "  return inner() + value;",
      "}",
      "",
    ].join("\n");

    it("emits module-scope constants and arrow-function constants as symbols", () => {
      const parsed = parseFile("src/a.ts", SRC);
      expect(symbol(parsed, "LIMIT")!.kind).toBe("constant");
      expect(symbol(parsed, "handler")!.kind).toBe("function");
      expect(symbol(parsed, "helper")!.kind).toBe("function");
      expect(symbol(parsed, "run")!.kind).toBe("function");
    });

    it("does not emit local variables (including local arrow functions) as symbols", () => {
      const parsed = parseFile("src/a.ts", SRC);
      const names = parsed.symbols.map((s) => s.qualifiedName);
      expect(names).not.toContain("run.inner");
      expect(names).not.toContain("run.value");
      expect(names).not.toContain("inner");
      expect(names).not.toContain("value");
    });
  });

  describe("nested declarations", () => {
    it("builds qualified names at depth three for classes and functions", () => {
      const parsed = parseFile(
        "src/nested.ts",
        [
          "class A {",
          "  m() {",
          "    class B {",
          "      n() { return 1; }",
          "    }",
          "    return B;",
          "  }",
          "}",
          "function outer() {",
          "  function mid() {",
          "    function deep() { return 3; }",
          "    return deep;",
          "  }",
          "  return mid;",
          "}",
          "",
        ].join("\n"),
      );
      expect(symbol(parsed, "A.m.B")!.kind).toBe("class");
      expect(symbol(parsed, "A.m.B")!.parentName).toBe("A.m");
      expect(symbol(parsed, "A.m.B.n")!.kind).toBe("method");
      expect(symbol(parsed, "A.m.B.n")!.parentName).toBe("A.m.B");
      expect(symbol(parsed, "outer.mid.deep")!.kind).toBe("function");
      expect(symbol(parsed, "outer.mid.deep")!.parentName).toBe("outer.mid");
    });

    it("produces no gap chunk overlapping a class body with nested declarations", () => {
      const parsed = parseFile(
        "src/nested.ts",
        [
          "export class Outer {",
          "  method() {",
          "    class Inner {",
          "      run() { return 1; }",
          "    }",
          "    return Inner;",
          "  }",
          "}",
          "",
        ].join("\n"),
      );
      const outer = symbol(parsed, "Outer")!;
      const gapsInside = parsed.chunks.filter(
        (c) => c.symbolName === null && c.startLine >= outer.startLine && c.endLine <= outer.endLine,
      );
      expect(gapsInside).toEqual([]);
    });

    it("yields no duplicate (startLine, content) pair for a one-line class with a one-line method", () => {
      const parsed = parseFile("src/a.ts", "class A { m() { return 1; } }\n");
      const keys = parsed.chunks.map((c) => `${c.startLine}\u0000${c.content}`);
      expect(new Set(keys).size).toBe(keys.length);
      expect(parsed.chunks).toHaveLength(1);
      expect(parsed.chunks[0].symbolName).toBe("A");
    });
  });

  describe("heritage: extends vs implements", () => {
    it("separates extends and implements for TypeScript classes and interfaces", () => {
      const parsed = parseFile(
        "src/a.ts",
        "class Foo extends Bar implements Baz, Qux {}\ninterface I extends J, K {}\n",
      );
      expect(symbol(parsed, "Foo")!.extends).toEqual(["Bar"]);
      expect(symbol(parsed, "Foo")!.implements).toEqual(["Baz", "Qux"]);
      expect(symbol(parsed, "I")!.extends).toEqual(["J", "K"]);
      expect(symbol(parsed, "I")!.implements).toEqual([]);
    });

    it("separates extends and implements for Java classes and interfaces", () => {
      const parsed = parseFile(
        "src/A.java",
        "class Foo extends Bar implements Baz { }\ninterface I extends J, K { }\n",
      );
      expect(symbol(parsed, "Foo")!.extends).toEqual(["Bar"]);
      expect(symbol(parsed, "Foo")!.implements).toEqual(["Baz"]);
      expect(symbol(parsed, "I")!.extends).toEqual(["J", "K"]);
      expect(symbol(parsed, "I")!.implements).toEqual([]);
    });

    it("records Python superclasses as extends (keyword arguments are not superclasses)", () => {
      const parsed = parseFile(
        "src/a.py",
        "class Foo(Bar, metaclass=M):\n    pass\n\n\nclass Multi(A, B):\n    pass\n",
      );
      expect(symbol(parsed, "Foo")!.extends).toEqual(["Bar"]);
      expect(symbol(parsed, "Foo")!.implements).toEqual([]);
      expect(symbol(parsed, "Multi")!.extends).toEqual(["A", "B"]);
    });
  });

  describe("python decorated definitions and namespaces", () => {
    it("emits a decorated class/function/method exactly once", () => {
      const parsed = parseFile(
        "src/a.py",
        [
          "@decorator",
          "class Foo:",
          "    @property",
          "    def bar(self):",
          "        return 1",
          "",
          "",
          "@decorator",
          "def free():",
          "    pass",
          "",
        ].join("\n"),
      );
      const counts = (q: string) => parsed.symbols.filter((s) => s.qualifiedName === q).length;
      expect(counts("Foo")).toBe(1);
      expect(counts("Foo.bar")).toBe(1);
      expect(counts("free")).toBe(1);
      expect(symbol(parsed, "Foo")!.kind).toBe("class");
      expect(symbol(parsed, "Foo.bar")!.kind).toBe("method");
      expect(symbol(parsed, "free")!.kind).toBe("function");
    });

    it("supports TypeScript namespaces as module scopes", () => {
      const parsed = parseFile(
        "src/a.ts",
        "namespace Outer {\n  export class Inner {\n    greet() { return 1; }\n  }\n}\n",
      );
      expect(symbol(parsed, "Outer")!.kind).toBe("module");
      expect(symbol(parsed, "Outer.Inner")!.kind).toBe("class");
      expect(symbol(parsed, "Outer.Inner")!.parentName).toBe("Outer");
      expect(symbol(parsed, "Outer.Inner.greet")!.kind).toBe("method");
    });

    it("does not flag a one-line namespace as the synthesized file symbol", () => {
      // Same shape as createFileSymbol's output (module, parentless, 1..1):
      // shape-based matching in the pipeline would lend NS's calls to every
      // top-level symbol in the file.
      const parsed = parseFile(
        "src/ns.ts",
        "namespace NS { export function inner() { return helper(); } }\nexport function topLevel() { return otherHelper(); }\n",
      );
      expect(symbol(parsed, "NS")).not.toBeNull();
      expect(symbol(parsed, "NS")!.isFileSymbol).toBeFalsy();
      expect(parsed.symbols.some((s) => s.isFileSymbol)).toBe(false);
    });
  });

  describe("size limits and fallback", () => {
    it("parses files larger than 32 KiB without a parse error", () => {
      const content = Array.from({ length: 1500 }, (_, i) => `export function f${i}() { return ${i}; }`).join("\n");
      expect(content.length).toBeGreaterThan(32 * 1024);
      const parsed = parseFile("src/big.ts", content);
      expect(parsed.error).toBeNull();
      expect(symbol(parsed, "f1499")).not.toBeNull();
      expect(parsed.chunks.length).toBeGreaterThan(1000);
    });

    it("parses symbols after multibyte-heavy content spanning several parse slices", () => {
      // The callback-input slicing must stay aligned when characters are
      // wider than one byte: thousands of multibyte characters push the
      // declarations well past the first 16 KiB slices.
      const pad = "// café→世界😀".repeat(2000);
      const parsed = parseFile("src/multi.ts", `${pad}\nexport function afterPad() { return 1; }\nexport class Later { m() { return 2; } }\n`);
      expect(parsed.error).toBeNull();
      expect(symbol(parsed, "afterPad")).not.toBeNull();
      expect(symbol(parsed, "Later")).not.toBeNull();
    });

    it("never emits a chunk exceeding MAX_CHUNK_LINES or MAX_CHUNK_CHARS", () => {
      const longFn = [
        "export function big(): number {",
        ...Array.from({ length: 400 }, (_, i) => `  const x${i} = ${i};`),
        "  return x0;",
        "}",
        "",
      ].join("\n");
      const minified = `export const blob = "${"a".repeat(60000)}";\n`;
      for (const parsed of [parseFile("src/long.ts", longFn), parseFile("src/min.ts", minified)]) {
        expect(parsed.chunks.length).toBeGreaterThan(1);
        for (const c of parsed.chunks) {
          expect(c.endLine - c.startLine + 1).toBeLessThanOrEqual(MAX_CHUNK_LINES);
          expect(c.content.length).toBeLessThanOrEqual(MAX_CHUNK_CHARS);
        }
      }
    });

    it("points symbolIndex at the owning symbol and null for gap chunks", () => {
      const parsed = parseFile("src/orders/service.ts", SERVICE_TS);
      const cancelChunk = parsed.chunks.find((c) => c.symbolName === "OrderService.cancelOrder")!;
      expect(cancelChunk.symbolIndex).not.toBeNull();
      expect(parsed.symbols[cancelChunk.symbolIndex!].qualifiedName).toBe("OrderService.cancelOrder");
      const gap = parsed.chunks.find((c) => c.symbolName === null)!;
      expect(gap.symbolIndex).toBeNull();
    });

    it("marks chunks from test files as chunkType test", () => {
      const parsed = parseFile("src/a.test.ts", "export function t() { return 1; }\n");
      expect(parsed.chunks.length).toBeGreaterThan(0);
      expect(parsed.chunks.every((c) => c.chunkType === "test")).toBe(true);
    });

    it("falls back without throwing for unparseable and unsupported files", () => {
      expect(() => parseFile("src/bad.ts", "const {{{\n")).not.toThrow();
      const garbage = parseFile("src/bad.ts", "const {{{\nclass\n");
      expect(garbage.chunks.length).toBeGreaterThan(0);
      const unknown = parseFile("assets/file.xyz", "hello\nworld\n");
      expect(unknown.symbols).toEqual([]);
      expect(unknown.chunks.length).toBeGreaterThan(0);
      expect(() => parseFile("src/empty.ts", "")).not.toThrow();
    });
  });

  describe("overloads, abstract methods and prototypes", () => {
    it("keeps only the implementation symbol for a TS overload set", () => {
      const parsed = parseFile(
        "src/a.ts",
        "export class A {\n  m(x: string): void;\n  m(x: unknown) { foo(x); }\n}\n",
      );
      const ms = parsed.symbols.filter((s) => s.qualifiedName === "A.m");
      expect(ms).toHaveLength(1);
      expect(ms[0].calls).toEqual(["foo"]);
      expect(ms[0].startLine).toBe(3);
    });

    it("emits top-level function overload implementations once", () => {
      const parsed = parseFile(
        "src/a.ts",
        "function f(x: string): void;\nfunction f(x: unknown) { foo(x); }\n",
      );
      const fs = parsed.symbols.filter((s) => s.qualifiedName === "f");
      expect(fs).toHaveLength(1);
      expect(fs[0].calls).toEqual(["foo"]);
    });

    it("emits abstract method signatures as method symbols", () => {
      const parsed = parseFile("src/a.ts", "export abstract class A { abstract m(): void; }\n");
      expect(symbol(parsed, "A.m")!.kind).toBe("method");
    });

    it("classifies C/C++ prototypes as functions, not constants", () => {
      const c = parseFile("a.c", "int proto(int x);\nint impl(void) { return helper(); }\nint var;\n");
      expect(symbol(c, "proto")!.kind).toBe("function");
      expect(symbol(c, "impl")!.kind).toBe("function");
      expect(symbol(c, "var")!.kind).toBe("constant");
      const cpp = parseFile("a.cpp", "void proto(int x);\nvoid impl() { helper(); }\n");
      expect(symbol(cpp, "proto")!.kind).toBe("function");
      expect(symbol(cpp, "impl")!.kind).toBe("function");
    });
  });

  describe("Go receivers and Rust impls", () => {
    it("qualifies Go methods by their receiver type", () => {
      const parsed = parseFile(
        "a.go",
        "package x\ntype T struct{}\nfunc (t *T) M() { helper() }\nfunc (t T) N() { helper() }\nfunc Free() { helper() }\n",
      );
      expect(symbol(parsed, "T.M")!.kind).toBe("method");
      expect(symbol(parsed, "T.M")!.parentName).toBe("T");
      expect(symbol(parsed, "T.N")).not.toBeNull();
      expect(symbol(parsed, "Free")).not.toBeNull();
      expect(symbol(parsed, "M")).toBeUndefined();
    });

    it("qualifies a Go method whose receiver type is declared later in the file", () => {
      const parsed = parseFile("a.go", "package x\nfunc (t T) M() { helper() }\ntype T struct{}\n");
      expect(symbol(parsed, "T.M")).not.toBeNull();
    });

    it("does not emit a duplicate module symbol for a Rust impl of a local type", () => {
      const parsed = parseFile("a.rs", "struct T;\nimpl T {\n  fn m(&self) { helper(); }\n}\n");
      const ts = parsed.symbols.filter((s) => s.qualifiedName === "T");
      expect(ts).toHaveLength(1);
      expect(ts[0].kind).toBe("class");
      expect(symbol(parsed, "T.m")!.kind).toBe("method");
      expect(symbol(parsed, "T.m")!.calls).toEqual(["helper"]);
      // The impl header line is still indexed as gap content.
      expect(parsed.chunks.map((c) => c.content).join("\n")).toContain("impl T");
    });

    it("does not emit a duplicate module symbol for a Rust impl of a local enum", () => {
      const parsed = parseFile("a.rs", "enum E { A, B }\nimpl E {\n  fn m(&self) { helper(); }\n}\n");
      const es = parsed.symbols.filter((s) => s.qualifiedName === "E");
      expect(es).toHaveLength(1);
      expect(es[0].kind).toBe("enum");
      expect(symbol(parsed, "E.m")!.kind).toBe("method");
      expect(symbol(parsed, "E.m")!.parentName).toBe("E");
      expect(symbol(parsed, "E.m")!.calls).toEqual(["helper"]);
    });

    it("keeps a Rust impl symbol when the type is declared in another file", () => {
      const parsed = parseFile("a.rs", "impl External {\n  fn m(&self) { helper(); }\n}\n");
      expect(parsed.symbols.filter((s) => s.qualifiedName === "External")).toHaveLength(1);
      expect(symbol(parsed, "External.m")).not.toBeNull();
    });
  });

  describe("markdown fences", () => {
    it("does not treat '#' inside a fenced code block as a heading", () => {
      const parsed = parseMarkdown(
        "docs/d.md",
        "# Title\n\n```\n# not a heading\ncode\n```\n\n## Real\n\ntext\n",
      );
      expect(parsed.symbols.map((s) => s.qualifiedName)).toEqual(["Title", "Real"]);
      const titleChunk = parsed.chunks.find((c) => c.symbolName === "docs:Title")!;
      expect(titleChunk.content).toContain("# not a heading");
    });

    it("does not close a backtick fence with a tilde fence line", () => {
      const parsed = parseMarkdown(
        "docs/d.md",
        "# Title\n\n```\n~~~\n# not a heading\n```\n\n## Real\n\ntext\n",
      );
      expect(parsed.symbols.map((s) => s.qualifiedName)).toEqual(["Title", "Real"]);
    });
  });
});
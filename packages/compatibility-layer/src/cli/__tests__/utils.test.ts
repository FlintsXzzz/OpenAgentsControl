import { describe, it, expect } from "vitest";
import path from "path";
import { safeJoin, sanitizeRelativePath } from "../utils.js";

describe("sanitizeRelativePath", () => {
  it("drops traversal and empty segments", () => {
    expect(sanitizeRelativePath("../../evil.md")).toBe("evil.md");
    expect(sanitizeRelativePath("a/../b/./c.md")).toBe("a/b/c.md");
    expect(sanitizeRelativePath("/etc/passwd")).toBe("etc/passwd");
    expect(sanitizeRelativePath("..\\..\\evil.md")).toBe("evil.md");
  });

  it("keeps normal nested paths", () => {
    expect(sanitizeRelativePath(".claude/agents/reviewer.md")).toBe(
      ".claude/agents/reviewer.md"
    );
  });
});

describe("safeJoin", () => {
  const base = "/tmp/oac-safe-join";

  it("joins a normal relative path inside the base", () => {
    expect(safeJoin(base, ".claude/agents/reviewer.md")).toBe(
      path.join(base, ".claude/agents/reviewer.md")
    );
  });

  it("keeps a traversal path inside the base", () => {
    const resolved = safeJoin(base, "../../evil.md");
    expect(resolved).toBe(path.join(base, "evil.md"));
    expect(resolved.startsWith(base)).toBe(true);
  });

  it("refuses a path that sanitizes to nothing", () => {
    expect(() => safeJoin(base, "../..")).toThrow(/Refusing to write outside/);
    expect(() => safeJoin(base, ".")).toThrow(/Refusing to write outside/);
    expect(() => safeJoin(base, "///")).toThrow(/Refusing to write outside/);
  });

  it("turns an absolute path into a relative one under the base", () => {
    const resolved = safeJoin(base, "/etc/passwd");
    expect(resolved).toBe(path.join(base, "etc/passwd"));
    expect(resolved.startsWith(base)).toBe(true);
  });

  it("treats backslashes as separators and drops traversal", () => {
    const resolved = safeJoin(base, "..\\..\\evil.md");
    expect(resolved).toBe(path.join(base, "evil.md"));
    expect(resolved.startsWith(base)).toBe(true);
  });
});

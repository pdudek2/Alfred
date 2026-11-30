import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { AGENT_PAGE_SCHEME, PAGE_CSP, PAGE_PATH, type WorkspaceOpenAgentPageResult } from "../shared/workspace-ipc.js";
import { resolveLinkedImage } from "./workspace-path.js";

// shortcut: a page is read whole; past a few MB it is data, not a diagram.
const AGENT_PAGE_MAX_BYTES = 5 * 1024 * 1024;
const PAGE_FILE_MAX_BYTES = 20 * 1024 * 1024;
// Each frame mount mints one; old ones are let go oldest first.
const MAX_GRANTS = 64;
const SVG_PAGE = "<!doctype html><style>html,body{margin:0;height:100%}body{display:grid;place-items:center}svg{max-width:100%;max-height:100%}</style>";
// Scripts, fonts, modules, media and data stay out: a page inlines them or loads them over https.
const PAGE_FILE_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".svg": "image/svg+xml",
  ".css": "text/css; charset=utf-8",
};
const HEADERS = {
  "Content-Security-Policy": PAGE_CSP,
  "Allow-CSP-From": "*",
  "X-Content-Type-Options": "nosniff",
  "Cache-Control": "no-store",
};

type Grant = { page: string; folder: string | null };

/**
 * Pages an agent wrote, each opened at its own `alfred-page://<uuid>/<name>`, with the images and stylesheets beside it
 * when its folder is inside the session's folder and is not home or above.
 */
export function createAgentPages({ home }: { home: string }) {
  const grants = new Map<string, Grant>();

  const pageOf = (url: string): { grant: Grant; rel: string } | null => {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return null;
    }
    const grant = parsed.protocol === `${AGENT_PAGE_SCHEME}:` ? grants.get(parsed.host) : undefined;
    if (!grant) return null;
    try {
      return { grant, rel: decodeURIComponent(parsed.pathname.slice(1)) };
    } catch {
      return null;
    }
  };

  return {
    async open(request: unknown): Promise<WorkspaceOpenAgentPageResult> {
      const result = await resolveLinkedImage(request, { accept: PAGE_PATH, maxBytes: AGENT_PAGE_MAX_BYTES });
      if (!result.ok) return result;
      const cwd = (request as { cwd?: unknown }).cwd;
      try {
        const page = await fs.realpath(result.resolvedPath);
        const { mtimeMs } = await fs.stat(page);
        const folder = path.dirname(page);
        const [realCwd, realHome] = await Promise.all([
          typeof cwd === "string" && path.isAbsolute(cwd) ? fs.realpath(cwd).catch(() => null) : null,
          fs.realpath(home).catch(() => path.resolve(home)),
        ]);
        const shared = realCwd !== null && isWithin(folder, realCwd) && !isWithin(realHome, folder);
        const id = randomUUID();
        grants.set(id, { page, folder: shared ? folder : null });
        for (const old of grants.keys()) {
          if (grants.size <= MAX_GRANTS) break;
          grants.delete(old);
        }
        return { ok: true, url: `${AGENT_PAGE_SCHEME}://${id}/${encodeURIComponent(path.basename(page))}`, modifiedAt: mtimeMs };
      } catch {
        return { ok: false, error: "Page does not exist." };
      }
    },

    isPageUrl(url: string): boolean {
      const found = pageOf(url);
      return found !== null && found.rel === path.basename(found.grant.page);
    },

    async serve(url: string): Promise<Response> {
      const found = pageOf(url);
      if (!found) return notFound();
      const { grant: { page, folder }, rel } = found;
      if (rel === path.basename(page)) {
        const bytes = await readCapped(page, AGENT_PAGE_MAX_BYTES);
        if (!bytes) return notFound();
        const html = /\.svg$/i.test(page) ? SVG_PAGE + bytes.toString("utf8") : bytes;
        return new Response(html, { headers: { ...HEADERS, "Content-Type": "text/html; charset=utf-8" } });
      }
      if (!folder || !isServable(rel.split("/"))) return notFound();
      let real: string;
      try {
        real = await fs.realpath(path.join(folder, rel));
      } catch {
        return notFound();
      }
      const relReal = path.relative(folder, real);
      if (!isWithin(real, folder) || !isServable(relReal.split(path.sep))) return notFound();
      const bytes = await readCapped(real, PAGE_FILE_MAX_BYTES);
      if (!bytes) return notFound();
      return new Response(bytes, { headers: { ...HEADERS, "Content-Type": PAGE_FILE_TYPES[path.extname(real).toLowerCase()]! } });
    },
  };
}

export type AgentPages = ReturnType<typeof createAgentPages>;

function isServable(segments: string[]): boolean {
  const name = segments.at(-1) ?? "";
  return segments.every((segment) => segment !== "" && !segment.startsWith(".")) && Object.hasOwn(PAGE_FILE_TYPES, path.extname(name).toLowerCase());
}

function isWithin(child: string, parent: string): boolean {
  return child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : `${parent}${path.sep}`);
}

async function readCapped(file: string, maxBytes: number): Promise<Buffer<ArrayBuffer> | null> {
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    return await fs.readFile(file);
  } catch {
    return null;
  }
}

function notFound(): Response {
  return new Response(null, { status: 404, headers: HEADERS });
}

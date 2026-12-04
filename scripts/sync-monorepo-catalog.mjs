#!/usr/bin/env node
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const coreblowRoot = resolve(repoRoot, "../../coreblow");
const catalogPath = join(repoRoot, "catalog.json");

const EXCLUDED_EXTENSIONS = new Map([
  ["shared", "shared internal helper utilities"],
  ["test-support", "internal test harness support"],
  ["test-utils", "internal test utilities"],
  ["qa-channel", "internal QA channel fixture"],
  ["qa-lab", "internal QA lab harness"],
  ["qa-matrix", "internal QA matrix harness"],
]);

const DEFAULT_PLATFORMS = ["linux", "macos", "windows"];
const SEMVER_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;
const ENV_VAR_RE = /^[A-Z][A-Z0-9_]*$/;
const SNAPSHOT_DATE = "2026-12-04";

const COREBLOW_PUBLISHER = {
  handle: "coreblow",
  displayName: "CoreBlow",
  url: "https://github.com/coreblow",
  verified: true,
  contact: "https://github.com/coreblow/coreblow/security/policy",
};

const TITLE_ACRONYMS = new Map([
  ["1password", "1Password"],
  ["ai", "AI"],
  ["api", "API"],
  ["cli", "CLI"],
  ["db", "DB"],
  ["gh", "GitHub"],
  ["github", "GitHub"],
  ["huggingface", "Hugging Face"],
  ["imessage", "iMessage"],
  ["irc", "IRC"],
  ["llm", "LLM"],
  ["macos", "macOS"],
  ["mcp", "MCP"],
  ["minimax", "MiniMax"],
  ["mqtt", "MQTT"],
  ["msteams", "MS Teams"],
  ["nvidia", "NVIDIA"],
  ["oauth", "OAuth"],
  ["openai", "OpenAI"],
  ["openrouter", "OpenRouter"],
  ["pdf", "PDF"],
  ["rag", "RAG"],
  ["sdk", "SDK"],
  ["tts", "TTS"],
  ["ui", "UI"],
  ["vllm", "vLLM"],
  ["whatsapp", "WhatsApp"],
  ["xai", "xAI"],
]);

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function formatTitle(slug) {
  return String(slug)
    .split("-")
    .filter(Boolean)
    .map((part) => {
      const lower = part.toLowerCase();
      if (TITLE_ACRONYMS.has(lower)) return TITLE_ACRONYMS.get(lower);
      return lower.charAt(0).toUpperCase() + lower.slice(1);
    })
    .join(" ");
}

function normalizeTag(raw) {
  const slug = String(raw ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return SLUG_RE.test(slug) ? slug : null;
}

function uniqueTags(candidates, max = 5) {
  const out = [];
  const seen = new Set();
  for (const item of candidates) {
    const tag = normalizeTag(item);
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
    if (out.length >= max) break;
  }
  return out;
}

function normalizePlatforms(rawOsList) {
  if (!Array.isArray(rawOsList) || rawOsList.length === 0) return [...DEFAULT_PLATFORMS];
  const mapped = [];
  for (const osName of rawOsList) {
    const lower = String(osName).toLowerCase();
    if (lower === "darwin" || lower === "macos") mapped.push("macos");
    else if (lower === "win32" || lower === "windows") mapped.push("windows");
    else if (lower === "linux") mapped.push("linux");
  }
  return mapped.length > 0 ? [...new Set(mapped)] : [...DEFAULT_PLATFORMS];
}

function cleanSummary(raw, fallback) {
  const text = String(raw ?? "")
    .replace(/\s+/g, " ")
    .replace(/^["']|["']$/g, "")
    .trim();
  if (!text) return fallback;
  if (text.length <= 220) return text;
  const sliced = text.slice(0, 217).replace(/\s+\S*$/, "").trim();
  return `${sliced || text.slice(0, 217)}...`;
}

function unquoteYamlScalar(raw) {
  const trimmed = String(raw ?? "").trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\'/g, "'").trim();
  }
  return trimmed;
}

function parseJson5Loose(raw) {
  try {
    const noTrailingCommas = raw.replace(/,\s*([}\]])/g, "$1");
    return JSON.parse(noTrailingCommas);
  } catch {
    return null;
  }
}

function parseSkillFrontmatter(markdown) {
  const normalized = markdown.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) return {};
  const endIdx = normalized.indexOf("\n---", 4);
  if (endIdx === -1) return {};
  const header = normalized.slice(4, endIdx);
  const lines = header.split("\n");
  const out = {};

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1];
    const rest = kv[2].trim();

    if (key === "metadata") {
      const buf = [];
      if (rest) buf.push(rest);
      while (i + 1 < lines.length && /^\s+/.test(lines[i + 1])) {
        i += 1;
        buf.push(lines[i]);
      }
      const parsedMeta = parseJson5Loose(buf.join("\n"));
      if (parsedMeta && typeof parsedMeta === "object") {
        out.metadata = parsedMeta;
      }
      continue;
    }

    if (rest.startsWith("[") && rest.endsWith("]")) {
      const parsedArr = parseJson5Loose(rest);
      if (Array.isArray(parsedArr)) out[key] = parsedArr;
      continue;
    }

    if (rest === "|" || rest === ">") {
      const block = [];
      while (i + 1 < lines.length && /^\s+/.test(lines[i + 1])) {
        i += 1;
        block.push(lines[i].trim());
      }
      out[key] = block.join(" ");
      continue;
    }

    out[key] = unquoteYamlScalar(rest);
  }
  return out;
}

async function buildSkillEntries(existingIds) {
  const skillsDir = join(coreblowRoot, "skills");
  const dirs = (await readdir(skillsDir, { withFileTypes: true }))
    .filter((d) => d.isDirectory() && !d.name.startsWith("."))
    .map((d) => d.name)
    .sort((a, b) => a.localeCompare(b));

  const entries = [];
  for (const dirName of dirs) {
    const skillMdPath = join(skillsDir, dirName, "SKILL.md");
    if (!existsSync(skillMdPath)) continue;
    if (!SLUG_RE.test(dirName) || existingIds.has(dirName)) continue;

    const skillBytes = await readFile(skillMdPath);
    const skillText = skillBytes.toString("utf8");
    const fm = parseSkillFrontmatter(skillText);
    const cbMeta = fm.metadata?.coreblow ?? {};
    const requiresBins = Array.isArray(cbMeta.requires?.bins)
      ? cbMeta.requires.bins.map((b) => String(b).trim()).filter(Boolean)
      : [];
    const requiresEnv = Array.isArray(cbMeta.requires?.env)
      ? cbMeta.requires.env.map((v) => String(v).trim()).filter((v) => ENV_VAR_RE.test(v))
      : [];
    const platforms = normalizePlatforms(cbMeta.os);
    const sha256 = sha256Hex(skillBytes);

    const homepage =
      typeof fm.homepage === "string" && /^https?:\/\//.test(fm.homepage)
        ? fm.homepage
        : "https://coreblow.com/corehub";

    const capabilities = [];
    if (requiresBins.length) capabilities.push(...requiresBins.map((b) => `${b} cli`));
    if (Array.isArray(fm["allowed-tools"])) {
      capabilities.push(...fm["allowed-tools"].map((t) => String(t).trim()).filter(Boolean));
    }
    if (capabilities.length === 0) capabilities.push("bundled skill");

    entries.push({
      id: dirName,
      kind: "skill",
      name: formatTitle(dirName),
      summary: cleanSummary(fm.description, `Bundled CoreBlow skill for ${formatTitle(dirName)}.`),
      source: "https://github.com/coreblow/coreblow",
      homepage,
      version: "1.0.0",
      tags: uniqueTags(["bundled", "skill", ...dirName.split("-")]),
      capabilities: [...new Set(capabilities)].slice(0, 6),
      publisher: COREBLOW_PUBLISHER,
      review: {
        state: "verified",
        checkedAt: SNAPSHOT_DATE,
        notes: `Bundled CoreBlow skill indexed from skills/${dirName}/SKILL.md.`,
      },
      coreblow: {
        minCoreblowVersion: "2.6.0",
        platforms,
        ...(requiresBins.length ? { requiresBins } : {}),
        ...(requiresEnv.length ? { requiresEnv } : {}),
      },
      versions: [
        {
          version: "1.0.0",
          tag: "latest",
          publishedAt: SNAPSHOT_DATE,
          publisher: { handle: "coreblow" },
          status: "metadata-only",
          artifact: {
            name: `${dirName}-1.0.0.skill.json`,
            mediaType: "application/vnd.coreblow.skill.manifest+json",
            size: skillBytes.byteLength,
            sha256,
            downloadEnabled: false,
            provenance: {
              source: "https://github.com/coreblow/coreblow",
              reviewState: "verified",
            },
            files: [{ path: "SKILL.md", size: skillBytes.byteLength, sha256 }],
          },
        },
      ],
    });
  }
  return entries;
}

function classifyExtension(manifest, pkg) {
  if ((Array.isArray(manifest.channels) && manifest.channels.length > 0) || pkg?.coreblow?.channel) {
    return "channel";
  }
  if (Array.isArray(manifest.providers) && manifest.providers.length > 0) {
    return "provider";
  }
  return "plugin";
}

function extractExtensionEnvVars(manifest) {
  const vars = new Set();
  const map = manifest.providerAuthEnvVars;
  if (map && typeof map === "object") {
    for (const list of Object.values(map)) {
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        const name = String(item).trim();
        if (ENV_VAR_RE.test(name)) vars.add(name);
      }
    }
  }
  return [...vars];
}

async function buildExtensionEntries(existingIds) {
  const extDirRoot = join(coreblowRoot, "extensions");
  const dirs = (await readdir(extDirRoot, { withFileTypes: true }))
    .filter((d) => d.isDirectory() && !d.name.startsWith("."))
    .map((d) => d.name)
    .sort((a, b) => a.localeCompare(b));

  const excluded = [];
  const entries = [];

  for (const dirName of dirs) {
    if (EXCLUDED_EXTENSIONS.has(dirName)) {
      excluded.push({ dir: dirName, reason: EXCLUDED_EXTENSIONS.get(dirName) });
      continue;
    }

    const extPath = join(extDirRoot, dirName);
    const manifestPath = join(extPath, "coreblow.plugin.json");
    if (!existsSync(manifestPath)) {
      excluded.push({ dir: dirName, reason: "missing coreblow.plugin.json manifest" });
      continue;
    }

    const manifestBytes = await readFile(manifestPath);
    const manifest = JSON.parse(manifestBytes.toString("utf8"));
    const pkgPath = join(extPath, "package.json");
    const pkg = existsSync(pkgPath) ? JSON.parse(await readFile(pkgPath, "utf8")) : {};

    const slug = String(manifest.id || dirName).trim();
    if (!SLUG_RE.test(slug)) {
      excluded.push({ dir: dirName, reason: `invalid manifest id: ${slug}` });
      continue;
    }

    const scopedId = `@coreblow/${slug}`;
    if (existingIds.has(scopedId) || existingIds.has(slug)) {
      continue;
    }

    const kind = classifyExtension(manifest, pkg);
    const version = SEMVER_RE.test(String(pkg.version ?? "")) ? String(pkg.version) : "1.0.0";
    const sha256 = sha256Hex(manifestBytes);
    const requiresEnv = extractExtensionEnvVars(manifest);

    const capabilities = [];
    if (Array.isArray(manifest.providers)) {
      capabilities.push(...manifest.providers.map((p) => `${p} provider`));
    }
    if (Array.isArray(manifest.channels)) {
      capabilities.push(...manifest.channels.map((c) => `${c} channel`));
    }
    if (manifest.kind) capabilities.push(String(manifest.kind));
    if (capabilities.length === 0) capabilities.push("gateway extension");

    const displayName =
      (typeof manifest.name === "string" && manifest.name.trim()) ||
      formatTitle(slug);
    const summary = cleanSummary(
      manifest.description || pkg.description,
      `CoreBlow ${kind} extension for ${displayName}.`,
    );

    entries.push({
      id: scopedId,
      kind,
      name: displayName,
      summary,
      source: "https://github.com/coreblow/coreblow",
      homepage: "https://coreblow.com/corehub",
      version,
      tags: uniqueTags(["bundled", kind, manifest.kind, ...slug.split("-")]),
      capabilities: [...new Set(capabilities)].slice(0, 6),
      publisher: COREBLOW_PUBLISHER,
      review: {
        state: "verified",
        checkedAt: SNAPSHOT_DATE,
        notes: `Bundled CoreBlow ${kind} indexed from extensions/${dirName}/coreblow.plugin.json.`,
      },
      coreblow: {
        minCoreblowVersion: "2.6.0",
        platforms: [...DEFAULT_PLATFORMS],
        ...(requiresEnv.length ? { requiresEnv } : {}),
      },
      versions: [
        {
          version,
          tag: "latest",
          publishedAt: SNAPSHOT_DATE,
          publisher: { handle: "coreblow" },
          status: "metadata-only",
          artifact: {
            name: `${slug}-${version}.corehub-manifest.json`,
            mediaType: "application/vnd.coreblow.corehub.manifest+json",
            size: manifestBytes.byteLength,
            sha256,
            downloadEnabled: false,
            provenance: {
              source: "https://github.com/coreblow/coreblow",
              reviewState: "verified",
            },
            files: [{ path: "coreblow.plugin.json", size: manifestBytes.byteLength, sha256 }],
          },
        },
      ],
    });
  }

  return { entries, excluded };
}

const existingCatalog = JSON.parse(await readFile(catalogPath, "utf8"));
const preservedEntries = existingCatalog.filter(
  (entry) => entry.versions?.[0]?.artifact?.downloadEnabled === true,
);
const preservedIds = new Set(preservedEntries.map((entry) => entry.id));

const skillEntries = await buildSkillEntries(preservedIds);
const { entries: extensionEntries, excluded } = await buildExtensionEntries(preservedIds);

const nextCatalog = [...preservedEntries, ...skillEntries, ...extensionEntries];
await writeFile(catalogPath, `${JSON.stringify(nextCatalog, null, 2)}\n`, "utf8");

const counts = nextCatalog.reduce(
  (acc, item) => {
    acc.all += 1;
    acc[item.kind] = (acc[item.kind] ?? 0) + 1;
    return acc;
  },
  { all: 0, skill: 0, plugin: 0, provider: 0, channel: 0 },
);

console.log(`Synced ${nextCatalog.length} entries to catalog.json`);
console.log("Counts:", JSON.stringify(counts));
console.log("Excluded extensions:", JSON.stringify(excluded));

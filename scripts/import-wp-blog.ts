import path from "node:path";
import mongoose from "mongoose";
import { v2 as cloudinary, type UploadApiResponse } from "cloudinary";
import { loadEnvConfig } from "@next/env";

loadEnvConfig(path.resolve(process.cwd()));

/**
 * Imports the blog from the previous WordPress site into Admin → Blog.
 *
 *   npm run import:blog -- --dry-run   → shows what would happen, writes nothing
 *   npm run import:blog                → imports as Published, keeping each post's original date
 *   npm run import:blog -- --draft     → imports as Draft, to review first
 *   npm run import:blog -- --source=http://old.thefysit.com
 *   npm run import:blog -- --dry-run --preview=<slug>  → also prints that post's cleaned HTML
 *
 * For every post it copies the title, slug, content, excerpt, original
 * publish date and the Yoast SEO title/description. The featured image and
 * any images inside the content are uploaded to Cloudinary (fysit/blog) and
 * added to the Media library, so they can be managed in the admin.
 *
 * Safe to re-run: a post whose slug or title already exists is skipped, never
 * overwritten, so edits made in the admin are kept. Images are uploaded under
 * a fixed name (wp-<id>) and reused if already there.
 *
 * The source defaults to plain http because old.thefysit.com serves a
 * self-signed certificate. Only public posts are read.
 *
 * Like scripts/seed.ts, this talks to Mongoose and Cloudinary directly:
 * src/lib and src/services import "server-only", which throws outside Next.
 */

const DEFAULT_SOURCE = "http://old.thefysit.com";
const MEDIA_FOLDER = "blog";
const WORDS_PER_MINUTE = 200;
// Limits from src/validations — imported text longer than these would stop
// the post being saved in the admin later.
const EXCERPT_MAX = 300;
const SEO_TITLE_MAX = 70;
const SEO_DESCRIPTION_MAX = 160;

type WpPost = {
  id: number;
  slug: string;
  status: string;
  date_gmt: string;
  link: string;
  title: { rendered: string };
  content: { rendered: string };
  excerpt: { rendered: string };
  featured_media: number;
  yoast_head_json?: { title?: string; description?: string; og_title?: string; og_description?: string };
  _embedded?: {
    "wp:featuredmedia"?: { id: number; source_url?: string; alt_text?: string; code?: string }[];
  };
};

type ImportedImage = { _id: mongoose.Types.ObjectId; secureUrl: string };

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const status: "DRAFT" | "PUBLISHED" = args.includes("--draft") ? "DRAFT" : "PUBLISHED";
// Prints one post's cleaned HTML; pair with --dry-run to inspect before importing.
const preview = args.find((arg) => arg.startsWith("--preview="))?.slice("--preview=".length);
const source = (args.find((arg) => arg.startsWith("--source="))?.slice("--source=".length) ?? DEFAULT_SOURCE).replace(
  /\/+$/,
  ""
);

// ---------------------------------------------------------------- text helpers

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  hellip: "…",
  ndash: "–",
  mdash: "—",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (match, code: string) => {
    if (code[0] === "#") {
      const value = code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(value) ? String.fromCodePoint(value) : match;
    }
    return NAMED_ENTITIES[code.toLowerCase()] ?? match;
  });
}

function toPlainText(html: string): string {
  return decodeEntities(html.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}

/** Shortens at a word boundary so the result fits `max`, adding an ellipsis. */
function fitText(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const lastSpace = cut.lastIndexOf(" ");
  return `${(lastSpace > max * 0.6 ? cut.slice(0, lastSpace) : cut).replace(/[\s,;:.–—-]+$/, "")}…`;
}

/** Yoast titles carry the brand; the site's title template adds it again. */
function stripBrand(title: string): string {
  return title.replace(/\s*[-|–—]\s*The Fysit\s*$/i, "").trim();
}

function estimateReadingTime(html: string): number {
  const words = toPlainText(html).split(/\s+/).filter(Boolean).length;
  return Math.max(1, Math.ceil(words / WORDS_PER_MINUTE));
}

// ---------------------------------------------------------------- HTML cleanup

const KEEP_ATTRIBUTES: Record<string, string[]> = {
  a: ["href", "target", "rel"],
  img: ["src", "alt", "width", "height"],
  td: ["colspan", "rowspan"],
  th: ["colspan", "rowspan"],
  ol: ["start"],
};
// Layout wrappers WordPress adds; their content is kept.
const UNWRAP_TAGS = ["div", "span", "figure", "section", "article"];

/** Old-site links become site-relative, and links to imported posts go straight to /blog/<slug>. */
function rewriteHref(href: string, postSlugs: Set<string>): string {
  const match = href.match(/^(?:https?:)?\/\/(?:old\.|www\.)?thefysit\.com(\/[^?#]*)?([?#].*)?$/i);
  if (!match) return href;
  const pathname = (match[1] ?? "/").replace(/\/+$/, "") || "/";
  const slug = pathname.slice(1);
  if (postSlugs.has(slug)) return `/blog/${slug}`;
  if (pathname.startsWith("/wp-content/")) return href;
  return pathname + (match[2] ?? "");
}

function cleanAttributes(tag: string, rawAttributes: string, postSlugs: Set<string>): string {
  const allowed = KEEP_ATTRIBUTES[tag];
  if (!allowed) return "";
  const kept: string[] = [];
  for (const [, name, quoted] of rawAttributes.matchAll(/([\w-]+)\s*=\s*("[^"]*"|'[^']*')/g)) {
    const attribute = name.toLowerCase();
    if (!allowed.includes(attribute)) continue;
    let value = quoted.slice(1, -1);
    if (tag === "a" && attribute === "href") value = rewriteHref(value, postSlugs);
    kept.push(`${attribute}="${value.replace(/"/g, "&quot;")}"`);
  }
  return kept.length ? ` ${kept.join(" ")}` : "";
}

function cleanContent(html: string, postSlugs: Set<string>): string {
  let out = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|iframe|noscript|form|button|svg)\b[\s\S]*?<\/\1>/gi, "")
    .replace(/<figcaption\b[^>]*>([\s\S]*?)<\/figcaption>/gi, "<p><em>$1</em></p>")
    // Yoast FAQ blocks: each question becomes an <h3> above its answer.
    .replace(
      /<strong[^>]*class="[^"]*schema-faq-question[^"]*"[^>]*>([\s\S]*?)<\/strong>\s*(?=<p[^>]*schema-faq-answer)/gi,
      (_match, question: string) => `<h3>${question.replace(/<\/?strong\b[^>]*>/gi, "").trim()}</h3>`
    );

  for (const tag of UNWRAP_TAGS) {
    out = out.replace(new RegExp(`</?${tag}\\b[^>]*>`, "gi"), "");
  }

  out = out
    .replace(/<([a-z][\w-]*)(\s[^>]*?)?(\/?)>/gi, (_match, tag: string, attributes = "", selfClose: string) => {
      const name = tag.toLowerCase();
      return `<${name}${cleanAttributes(name, attributes, postSlugs)}${selfClose ? " /" : ""}>`;
    })
    .replace(/<p>(?:\s|&nbsp;|<br\s*\/?>)*<\/p>/gi, "")
    .replace(/\n{2,}/g, "\n")
    .trim();

  return out;
}

// ---------------------------------------------------------------- remote I/O

async function fetchJson<T>(url: string): Promise<T> {
  const response = await fetch(url, { headers: { Accept: "application/json" } });
  if (!response.ok) throw new Error(`${response.status} ${response.statusText} — ${url}`);
  return (await response.json()) as T;
}

async function fetchAllPosts(): Promise<WpPost[]> {
  const posts: WpPost[] = [];
  for (let page = 1; ; page++) {
    const batch = await fetchJson<WpPost[]>(
      `${source}/wp-json/wp/v2/posts?per_page=100&page=${page}&status=publish&_embed=wp:featuredmedia`
    );
    posts.push(...batch);
    if (batch.length < 100) return posts;
  }
}

/** WordPress image URLs point at https, whose certificate is self-signed; use the source's scheme. */
function sourceUrl(url: string): string {
  return url.replace(/^https?:\/\/(?:old\.|www\.)?thefysit\.com/i, source);
}

async function downloadImage(url: string): Promise<Buffer> {
  // Content images point at a resized copy ("photo-1024x614.png"); prefer the original.
  const original = url.replace(/-\d+x\d+(\.[a-z0-9]+)$/i, "$1");
  if (original !== url) {
    const full = await fetch(sourceUrl(original));
    if (full.ok && (full.headers.get("content-type") ?? "").startsWith("image/")) {
      return Buffer.from(await full.arrayBuffer());
    }
  }
  const response = await fetch(sourceUrl(url));
  if (!response.ok) throw new Error(`Image download failed (${response.status}): ${url}`);
  const type = response.headers.get("content-type") ?? "";
  if (!type.startsWith("image/")) throw new Error(`Not an image (${type}): ${url}`);
  return Buffer.from(await response.arrayBuffer());
}

function uploadImage(buffer: Buffer, publicId: string): Promise<UploadApiResponse> {
  return new Promise((resolve, reject) => {
    cloudinary.uploader
      .upload_stream(
        { folder: `fysit/${MEDIA_FOLDER}`, public_id: publicId, resource_type: "image", overwrite: false },
        (error, result) => (error || !result ? reject(error ?? new Error("Cloudinary upload failed")) : resolve(result))
      )
      .end(buffer);
  });
}

// ---------------------------------------------------------------- main

async function main() {
  const { BlogPost } = await import("../src/models/BlogPost");
  const { Media } = await import("../src/models/Media");
  const { User } = await import("../src/models/User");

  const mongoUri = process.env.MONGODB_URI;
  if (!mongoUri) throw new Error("MONGODB_URI is not set.");
  for (const key of ["CLOUDINARY_CLOUD_NAME", "CLOUDINARY_API_KEY", "CLOUDINARY_API_SECRET"]) {
    if (!process.env[key]) throw new Error(`${key} is not set.`);
  }
  cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET,
    secure: true,
  });

  console.log(`${dryRun ? "[dry run] " : ""}Reading posts from ${source} …`);
  const posts = (await fetchAllPosts()).sort((a, b) => a.date_gmt.localeCompare(b.date_gmt));
  console.log(`Found ${posts.length} published posts.\n`);

  await mongoose.connect(mongoUri);

  const admin =
    (await User.findOne({ role: "SUPER_ADMIN", isActive: true }).sort({ createdAt: 1 })) ??
    (await User.findOne({ isActive: true }).sort({ createdAt: 1 }));
  if (!admin) throw new Error("No admin user found to set as the author. Run `npm run seed` first.");

  const existing = await BlogPost.find().select("slug title").lean();
  const existingSlugs = new Set(existing.map((post) => post.slug));
  const existingTitles = new Set(existing.map((post) => toPlainText(post.title).toLowerCase()));
  const postSlugs = new Set(posts.map((post) => post.slug));

  /** Uploads (or reuses) one image and records it in the Media library. */
  async function importImage(key: string, url: string, altText: string): Promise<ImportedImage> {
    const publicId = `fysit/${MEDIA_FOLDER}/${key}`;
    const known = await Media.findOne({ publicId }).select("secureUrl").lean();
    if (known) return { _id: known._id, secureUrl: known.secureUrl };
    if (dryRun) return { _id: new mongoose.Types.ObjectId(), secureUrl: `(would upload ${url})` };

    const buffer = await downloadImage(url);
    let result: UploadApiResponse;
    try {
      result = await uploadImage(buffer, key);
    } catch (error) {
      // Uploaded on an earlier run that stopped before saving to the library.
      const found = await cloudinary.api.resource(publicId).catch(() => null);
      if (!found) throw error;
      result = found as UploadApiResponse;
    }

    const media = await Media.create({
      publicId: result.public_id,
      secureUrl: result.secure_url,
      resourceType: result.resource_type,
      format: result.format,
      width: result.width,
      height: result.height,
      bytes: result.bytes,
      filename: decodeURIComponent(url.split("/").pop() ?? key),
      altText: altText.slice(0, 200),
      folder: MEDIA_FOLDER,
      uploadedBy: admin!._id,
    });
    return { _id: media._id, secureUrl: media.secureUrl };
  }

  const summary = { imported: [] as string[], skipped: [] as string[], failed: [] as string[], notes: [] as string[] };

  for (const post of posts) {
    const title = toPlainText(post.title.rendered);
    if (existingSlugs.has(post.slug) || existingTitles.has(title.toLowerCase())) {
      summary.skipped.push(`${post.slug} — already in Admin → Blog`);
      continue;
    }

    try {
      // Featured image
      const media = post._embedded?.["wp:featuredmedia"]?.[0];
      let featuredImage: ImportedImage | undefined;
      if (media?.source_url) {
        featuredImage = await importImage(`wp-${media.id}`, media.source_url, media.alt_text || title);
      } else if (post.featured_media) {
        summary.notes.push(`${post.slug}: featured image ${post.featured_media} could not be read`);
      }

      // Content, with any inline images moved to Cloudinary
      let content = cleanContent(post.content.rendered, postSlugs);
      for (const [tag, src] of content.matchAll(/<img\b[^>]*\bsrc="([^"]+)"[^>]*>/gi)) {
        if (/res\.cloudinary\.com/.test(src)) continue;
        const alt = tag.match(/\balt="([^"]*)"/)?.[1] || title;
        const name = src.split("/").pop()?.replace(/\.[a-z0-9]+$/i, "").replace(/[^a-z0-9_-]+/gi, "-") ?? "image";
        const image = await importImage(`wp-${post.id}-${name}`.slice(0, 120), src, decodeEntities(alt));
        content = content.split(src).join(image.secureUrl);
      }

      // Excerpt and SEO, from Yoast where the SEO team filled it in
      const yoast = post.yoast_head_json ?? {};
      const description = toPlainText(yoast.description ?? "");
      const excerpt = fitText(description || toPlainText(post.excerpt.rendered), EXCERPT_MAX);

      const seoTitleSource = stripBrand(toPlainText(yoast.title ?? ""));
      const seoTitle = seoTitleSource.length <= SEO_TITLE_MAX ? seoTitleSource : "";
      if (seoTitleSource && !seoTitle) {
        summary.notes.push(`${post.slug}: SEO title over ${SEO_TITLE_MAX} characters — left blank, so the post title is used`);
      }
      const seoDescription = description ? fitText(description, SEO_DESCRIPTION_MAX) : "";
      if (description.length > SEO_DESCRIPTION_MAX) {
        summary.notes.push(`${post.slug}: meta description shortened to ${SEO_DESCRIPTION_MAX} characters`);
      }
      const ogTitle = stripBrand(toPlainText(yoast.og_title ?? ""));
      const ogDescription = toPlainText(yoast.og_description ?? "");

      const document = {
        title,
        slug: post.slug,
        excerpt: excerpt || undefined,
        content,
        featuredImage: featuredImage?._id,
        author: admin._id,
        tags: [],
        readingTime: estimateReadingTime(content),
        seo: {
          title: seoTitle || undefined,
          description: seoDescription || undefined,
          keywords: [],
          ogTitle: ogTitle && ogTitle !== (seoTitle || title) ? ogTitle : undefined,
          ogDescription: ogDescription && ogDescription !== description ? ogDescription : undefined,
        },
        status,
        // Keeps the original date, so the blog's order and "published on" stay as they were.
        publishedAt: new Date(`${post.date_gmt}Z`),
        createdBy: admin._id,
        updatedBy: admin._id,
      };

      if (preview === post.slug) console.log(`\n----- ${post.slug} -----\n${content}\n-----\n`);
      if (!dryRun) await BlogPost.create(document);
      existingSlugs.add(post.slug);
      summary.imported.push(
        `${post.slug} (${document.publishedAt.toISOString().slice(0, 10)}, ${document.readingTime} min read${featuredImage ? ", image" : ", NO image"})`
      );
    } catch (error) {
      summary.failed.push(`${post.slug} — ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const verb = dryRun ? "Would import" : "Imported";
  console.log(`${verb} ${summary.imported.length} as ${status}:`);
  summary.imported.forEach((line) => console.log(`  ✓ ${line}`));
  if (summary.skipped.length) {
    console.log(`\nSkipped ${summary.skipped.length}:`);
    summary.skipped.forEach((line) => console.log(`  – ${line}`));
  }
  if (summary.notes.length) {
    console.log(`\nNotes:`);
    summary.notes.forEach((line) => console.log(`  • ${line}`));
  }
  if (summary.failed.length) {
    console.log(`\nFailed ${summary.failed.length} (re-run to retry):`);
    summary.failed.forEach((line) => console.log(`  ✗ ${line}`));
  }

  await mongoose.disconnect();
  process.exit(summary.failed.length ? 1 : 0);
}

main().catch(async (error) => {
  console.error("Import failed:", error);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});

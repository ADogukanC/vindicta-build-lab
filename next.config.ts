import { execSync } from "node:child_process";
import type { NextConfig } from "next";

/**
 * "Last updated" in the header is the date of the latest commit, read once at
 * build time — that's when the site's data or maths last changed, whereas the
 * build time itself moves on every redeploy. Vercel builds from a (shallow)
 * git clone, so this works there too; falls back to the build time if git
 * isn't available.
 */
function lastUpdated(): string {
  try {
    return execSync("git log -1 --format=%cI", { stdio: ["ignore", "pipe", "ignore"] })
      .toString()
      .trim();
  } catch {
    return new Date().toISOString();
  }
}

const nextConfig: NextConfig = {
  // Item icons uploaded through the admin panel are stored as data URLs in the
  // database, so the built-in image optimizer is not involved.
  images: { unoptimized: true },
  env: { NEXT_PUBLIC_LAST_UPDATED: lastUpdated() },
};

export default nextConfig;

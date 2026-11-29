/**
 * Copyright 2025 Mike Odnis
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import type { H3Event } from "h3";
import { isLoopbackIp, normalizeIp } from "./ip";

/**
 * Which proxy in front of the app sets the client-IP header:
 * - `vercel`: Vercel's edge (`x-vercel-forwarded-for`, then `x-real-ip`, then `x-forwarded-for`)
 * - `cloudflare`: Cloudflare (`cf-connecting-ip`)
 * - `traefik`: Traefik or any reverse proxy that overwrites `x-real-ip`
 * - `none`: no trusted proxy; only the socket address is used
 */
export type TrustedProxy = "vercel" | "cloudflare" | "traefik" | "none";

/**
 * `nitro-dev`: the local Nitro dev server, whose own proxy reaches the app over a
 * socket file and appends the client address to `x-forwarded-for`. Chosen only for
 * dev builds, never through `TRUSTED_PROXY`.
 */
export type ClientIpSource = TrustedProxy | "nitro-dev";

const TRUSTED_PROXIES: ReadonlySet<string> = new Set<TrustedProxy>([
	"vercel",
	"cloudflare",
	"traefik",
	"none",
]);

const isTrustedProxy = (value: string | undefined): value is TrustedProxy =>
	value !== undefined && TRUSTED_PROXIES.has(value);

/** What the build says about where it runs; Nitro fills these in at build time. */
export interface BuildTarget {
	/** Nitro preset, for example `vercel` or `node-server`. */
	readonly preset?: string;
	/** True for `nuxt dev`. */
	readonly dev?: boolean;
}

// `import.meta.preset` and `import.meta.dev` are replaced with literals by Nitro;
// outside a Nitro build (tests) they are undefined.
const NITRO_BUILD: BuildTarget = {
	preset:
		typeof import.meta.preset === "string" ? import.meta.preset : undefined,
	dev: import.meta.dev === true,
};

/**
 * Resolve where the client IP comes from: `TRUSTED_PROXY` when set (an unknown
 * value means `none`), else `vercel` on a Vercel runtime or Vercel build, else the
 * dev server's own proxy in `nuxt dev`, else `none`.
 *
 * Headers are only trusted when the named proxy overwrites them; anything else a
 * client could set itself to dodge per-IP limits, the credential cap and bans.
 */
export function resolveTrustedProxy(
	env: Readonly<Record<string, string | undefined>> = process.env,
	build: BuildTarget = NITRO_BUILD,
): ClientIpSource {
	const configured = env.TRUSTED_PROXY?.trim().toLowerCase();
	if (configured) {
		return isTrustedProxy(configured) ? configured : "none";
	}
	if (env.VERCEL === "1" || build.preset?.startsWith("vercel")) return "vercel";
	if (build.dev) return "nitro-dev";
	return "none";
}

/**
 * Whether loopback clients (`127.0.0.0/8`, `::1`) skip per-IP rate limits, bans and
 * the per-IP credential budgets: only on dev builds (`nuxt dev`, which the e2e tests
 * run against), where every browser is a loopback client.
 *
 * Production builds never exempt loopback. Behind a reverse proxy on the same host,
 * every client reaches the app from loopback unless `TRUSTED_PROXY` names that proxy,
 * so an exemption there would switch the per-IP limits off for everyone.
 */
export function isLoopbackExempt(build: BuildTarget = NITRO_BUILD): boolean {
	return build.dev === true;
}

/** Headers a reverse proxy adds; their presence on a loopback socket means one is in front. */
const FORWARDING_HEADERS = ["forwarded", "x-forwarded-for", "x-real-ip"] as const;

let warnedUnnamedProxy = false;

/**
 * Log once when requests come through a proxy on this host that `TRUSTED_PROXY` does
 * not name: every client then shares the loopback address and one rate-limit bucket.
 */
function warnIfUnnamedLocalProxy(
	event: H3Event,
	remote: string,
	source: ClientIpSource,
): void {
	if (warnedUnnamedProxy || source !== "none") return;
	const ip = normalizeIp(remote);
	if (!ip || !isLoopbackIp(ip)) return;
	if (!FORWARDING_HEADERS.some((name) => event.headers?.get(name))) return;
	warnedUnnamedProxy = true;
	console.warn(
		"[ip] Requests arrive through a proxy on this host that TRUSTED_PROXY does not name, so every client shares the loopback rate-limit bucket. Set TRUSTED_PROXY to that proxy (see README).",
	);
}

const firstEntry = (value: string | null | undefined): string | undefined =>
	value?.split(",")[0]?.trim() || undefined;

const lastEntry = (value: string | null | undefined): string | undefined =>
	value?.split(",").at(-1)?.trim() || undefined;

const PROXY_HEADERS: Record<
	ClientIpSource,
	ReadonlyArray<readonly [string, (value: string | null) => string | undefined]>
> = {
	vercel: [
		["x-vercel-forwarded-for", firstEntry],
		["x-real-ip", firstEntry],
		["x-forwarded-for", firstEntry],
	],
	cloudflare: [["cf-connecting-ip", firstEntry]],
	traefik: [["x-real-ip", firstEntry]],
	// The dev proxy appends the address it saw, so the last entry is the real one
	"nitro-dev": [["x-forwarded-for", lastEntry]],
	none: [],
};

/**
 * The originating client IP: the trusted proxy's header, else the socket address,
 * else `""` (the `"unknown"` rate-limit bucket, never a loopback bypass). Headers of
 * other proxies are ignored, since a client can set them.
 */
export function getClientIP(
	event: H3Event,
	source: ClientIpSource = resolveTrustedProxy(),
): string {
	for (const [name, pick] of PROXY_HEADERS[source]) {
		const value = pick(event.headers?.get(name) ?? null);
		if (value) return value;
	}

	const remote = event.node?.req?.socket?.remoteAddress?.trim();
	if (remote) {
		warnIfUnnamedLocalProxy(event, remote, source);
		return remote;
	}

	return "";
}

/**
 * Get IP geolocation information (placeholder for future provider integration).
 */
export async function getIpLocation(_ip: string): Promise<Record<string, never>> {
	return {};
}

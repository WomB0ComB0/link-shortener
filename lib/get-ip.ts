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

/**
 * Which proxy in front of the app sets the client-IP header:
 * - `vercel`: Vercel's edge (`x-vercel-forwarded-for`, then `x-real-ip`, then `x-forwarded-for`)
 * - `cloudflare`: Cloudflare (`cf-connecting-ip`)
 * - `traefik`: Traefik or any reverse proxy that overwrites `x-real-ip`
 * - `none`: no trusted proxy; only the socket address is used
 */
export type TrustedProxy = "vercel" | "cloudflare" | "traefik" | "none";

const TRUSTED_PROXIES: ReadonlySet<string> = new Set<TrustedProxy>([
	"vercel",
	"cloudflare",
	"traefik",
	"none",
]);

/**
 * Build-time default set by `nitro.replace` in `nuxt.config.ts` (`"vercel"` for
 * builds on Vercel, otherwise empty). Undefined outside a Nitro build, e.g. in tests.
 */
declare const __LINKS_DEFAULT_TRUSTED_PROXY__: string | undefined;

const isTrustedProxy = (value: string | undefined): value is TrustedProxy =>
	value !== undefined && TRUSTED_PROXIES.has(value);

/**
 * Resolve the trusted proxy: `TRUSTED_PROXY` when set (an unknown value means
 * `none`), else `vercel` on a Vercel runtime or build, else `none`.
 *
 * Headers are only trusted when the named proxy overwrites them; anything else a
 * client could set itself to dodge per-IP limits, the credential cap and bans.
 */
export function resolveTrustedProxy(
	env: Readonly<Record<string, string | undefined>> = process.env,
): TrustedProxy {
	const configured = env.TRUSTED_PROXY?.trim().toLowerCase();
	if (configured) {
		return isTrustedProxy(configured) ? configured : "none";
	}
	if (env.VERCEL === "1") return "vercel";
	const buildDefault =
		typeof __LINKS_DEFAULT_TRUSTED_PROXY__ === "string"
			? __LINKS_DEFAULT_TRUSTED_PROXY__
			: undefined;
	return isTrustedProxy(buildDefault) ? buildDefault : "none";
}

const first = (
	value: string | string[] | null | undefined,
): string | undefined => {
	if (!value) return undefined;
	return Array.isArray(value) ? value[0]?.trim() : value.split(",")[0]?.trim();
};

const PROXY_HEADERS: Record<TrustedProxy, readonly string[]> = {
	vercel: ["x-vercel-forwarded-for", "x-real-ip", "x-forwarded-for"],
	cloudflare: ["cf-connecting-ip"],
	traefik: ["x-real-ip"],
	none: [],
};

/**
 * The originating client IP: the first value of the trusted proxy's header, else the
 * socket address, else `""` (the `"unknown"` rate-limit bucket, never a loopback
 * bypass). Headers of other proxies are ignored, since a client can set them.
 */
export function getClientIP(
	event: H3Event,
	proxy: TrustedProxy = resolveTrustedProxy(),
): string {
	for (const name of PROXY_HEADERS[proxy]) {
		const value = first(event.headers?.get(name));
		if (value) return value;
	}

	const remote = event.node?.req?.socket?.remoteAddress?.trim();
	if (remote) return remote;

	return "";
}

/**
 * Get IP geolocation information (placeholder for future provider integration).
 */
export async function getIpLocation(_ip: string): Promise<Record<string, never>> {
	return {};
}

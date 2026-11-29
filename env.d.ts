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

declare global {
	namespace NodeJS {
		interface ProcessEnv {
			DATABASE_URL: string;
			HASURA_GRAPHQL_ENDPOINT: string;
			HASURA_GRAPHQL_ADMIN_SECRET: string;
			UPSTASH_REDIS_REST_URL: string;
			UPSTASH_REDIS_REST_TOKEN: string;
			NODE_ENV: string;
			BASE_URL: string;
			JWT_SECRET: string;
			GOOGLE_SAFE_BROWSING_API_KEY: string;
			URLHAUS_AUTH_KEY?: string;
			ADMIN_BYPASS_SECRET: string;
			HEALTH_METRICS_TOKEN?: string;
			TRUSTED_PROXY?: "vercel" | "cloudflare" | "traefik" | "none";
			SECURITY_VERIFICATION_ENABLED: string;
			SECURITY_CACHE_TTL: string;
			SECURITY_CHECK_TIMEOUT: string;
			SECURITY_REQUIRE_SAFE_BROWSING?: string;
		}
	}
}
export {};

/**
 * Copyright 2026 Mike Odnis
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

import { describe, expect, it, vi } from "vitest";
import { createLinkHealthService, type LinkHealthStore } from "./service";

describe("createLinkHealthService.refresh (TLA-ts lease & deadline regressions)", () => {
	it("skips store.write when deadline expires before any URL is probed", async () => {
		let clock = 1_000;
		const write = vi.fn().mockResolvedValue(true);
		const store: LinkHealthStore = {
			read: vi.fn().mockImplementation(async () => {
				// Simulate slow post-acquire read consuming the entire 24s deadline
				if (store.acquire && (store.acquire as ReturnType<typeof vi.fn>).mock.calls.length > 0) {
					clock += 25_000;
				}
				return {};
			}),
			acquire: vi.fn().mockResolvedValue("lease-1"),
			write,
		};
		const probe = vi.fn().mockResolvedValue({ kind: "reachable", httpStatus: 200 });

		const service = createLinkHealthService({
			store,
			catalog: async () => ["https://example.com/a"],
			probe,
			now: () => clock,
		});

		const count = await service.refresh("public");
		expect(count).toBe(0);
		expect(probe).not.toHaveBeenCalled();
		expect(write).not.toHaveBeenCalled();
	});

	it("returns 0 when fenced store.write rejects due to lost lease", async () => {
		let clock = 1_000;
		const write = vi.fn().mockResolvedValue(false);
		const store: LinkHealthStore = {
			read: vi.fn().mockResolvedValue({}),
			acquire: vi.fn().mockResolvedValue("lease-expired"),
			write,
		};
		const probe = vi.fn().mockImplementation(async () => {
			clock += 100;
			return { kind: "reachable" as const, httpStatus: 200 };
		});

		const service = createLinkHealthService({
			store,
			catalog: async () => ["https://example.com/a"],
			probe,
			now: () => clock,
		});

		const count = await service.refresh("public");
		expect(probe).toHaveBeenCalledTimes(1);
		expect(write).toHaveBeenCalledTimes(1);
		expect(count).toBe(0);
	});

	it("starts the 24s probe deadline after acquire() rather than before", async () => {
		let clock = 1_000;
		const write = vi.fn().mockResolvedValue(true);
		const store: LinkHealthStore = {
			read: vi.fn().mockResolvedValue({}),
			acquire: vi.fn().mockImplementation(async () => {
				// Slow acquire() should not eat the post-acquire probe budget
				clock += 25_000;
				return "lease-fresh";
			}),
			write,
		};
		const probe = vi.fn().mockResolvedValue({ kind: "reachable", httpStatus: 200 });

		const service = createLinkHealthService({
			store,
			catalog: async () => ["https://example.com/a"],
			probe,
			now: () => clock,
		});

		const count = await service.refresh("public");
		expect(count).toBe(1);
		expect(probe).toHaveBeenCalledTimes(1);
		expect(write).toHaveBeenCalledTimes(1);
	});
});

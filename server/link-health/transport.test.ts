import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { httpRequest, httpsRequest } = vi.hoisted(() => ({
	httpRequest: vi.fn(),
	httpsRequest: vi.fn(),
}));

vi.mock("node:http", () => ({
	request: httpRequest,
}));
vi.mock("node:https", () => ({
	request: httpsRequest,
}));

import { requestPinned } from "./transport";

describe("requestPinned socket & response teardown", () => {
	beforeEach(() => {
		httpRequest.mockReset();
		httpsRequest.mockReset();
	});

	it("destroys upgraded socket and rejects immediately on unsolicited 101 upgrade", async () => {
		const socketDestroy = vi.fn();
		const resDestroy = vi.fn();
		const reqDestroy = vi.fn();

		httpsRequest.mockImplementationOnce(() => {
			const req = new EventEmitter() as any;
			req.destroy = reqDestroy;
			req.end = vi.fn(() => {
				const res = new EventEmitter() as any;
				res.destroy = resDestroy;
				const socket = { destroy: socketDestroy };
				req.emit("upgrade", res, socket);
			});
			return req;
		});

		await expect(
			requestPinned({
				url: new URL("https://example.com/"),
				address: { address: "93.184.216.34", family: 4 },
				method: "HEAD",
				signal: new AbortController().signal,
			}),
		).rejects.toThrow("Unexpected protocol upgrade");

		expect(resDestroy).toHaveBeenCalledTimes(1);
		expect(socketDestroy).toHaveBeenCalledTimes(1);
		expect(reqDestroy).toHaveBeenCalledTimes(1);
	});

	it("swallows IncomingMessage error emitted during teardown and resolves headers", async () => {
		const reqDestroy = vi.fn();

		httpsRequest.mockImplementationOnce((_opts: unknown, cb: (res: any) => void) => {
			const req = new EventEmitter() as any;
			req.destroy = reqDestroy;
			req.end = vi.fn(() => {
				const res = new EventEmitter() as any;
				res.statusCode = 301;
				res.headers = { location: "https://example.com/next" };
				res.destroy = vi.fn(() => {
					res.emit("error", new Error("ECONNRESET"));
				});
				cb(res);
				req.emit("error", new Error("late post-settlement error"));
			});
			return req;
		});

		const result = await requestPinned({
			url: new URL("https://example.com/"),
			address: { address: "93.184.216.34", family: 4 },
			method: "HEAD",
			signal: new AbortController().signal,
		});

		expect(result).toEqual({ status: 301, location: "https://example.com/next" });
		expect(reqDestroy).toHaveBeenCalledTimes(1);
	});
});

import { EventEmitter } from "node:events";
import https from "node:https";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkSsl } from "./ssl-checker";

describe("SSL checker", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("warns when a URL uses HTTP", async () => {
		const result = await checkSsl("http://example.com");

		expect(result.isValid).toBe(true);
		expect(result.hasValidCertificate).toBe(false);
		expect(result.warnings).toContain(
			"URL uses HTTP instead of HTTPS - not encrypted",
		);
	});

	it("reports malformed HTTPS URLs without throwing", async () => {
		const result = await checkSsl("https://");

		expect(result.isValid).toBe(false);
		expect(result.hasValidCertificate).toBe(false);
		expect(result.errors[0]).toMatch(/SSL check failed/);
	});

	it("destroys upgraded socket and rejects immediately on unsolicited 101 upgrade", async () => {
		const socketDestroy = vi.fn();
		const resDestroy = vi.fn();
		const reqDestroy = vi.fn();

		vi.spyOn(https, "request").mockImplementationOnce((() => {
			const req = new EventEmitter() as any;
			req.destroy = reqDestroy;
			req.end = vi.fn(() => {
				const res = new EventEmitter() as any;
				res.destroy = resDestroy;
				req.emit("upgrade", res, { destroy: socketDestroy });
			});
			return req;
		}) as any);

		const result = await checkSsl("https://example.com");

		expect(result.isValid).toBe(false);
		expect(result.errors[0]).toMatch(/Unexpected protocol upgrade/);
		expect(socketDestroy).toHaveBeenCalledTimes(1);
		expect(resDestroy).toHaveBeenCalledTimes(1);
		expect(reqDestroy).toHaveBeenCalledTimes(1);
	});

	it("swallows IncomingMessage error emitted during teardown", async () => {
		vi.spyOn(https, "request").mockImplementationOnce(((_opts: unknown, cb: (res: any) => void) => {
			const req = new EventEmitter() as any;
			req.destroy = vi.fn();
			req.end = vi.fn(() => {
				const res = new EventEmitter() as any;
				res.socket = {
					authorized: true,
					getPeerCertificate: () => ({
						valid_from: new Date(Date.now() - 86_400_000).toUTCString(),
						valid_to: new Date(Date.now() + 90 * 86_400_000).toUTCString(),
						issuer: { CN: "Trusted CA" },
						subject: { CN: "example.com" },
					}),
					getProtocol: () => "TLSv1.3",
					getCipher: () => ({ name: "TLS_AES_256_GCM_SHA384" }),
				};
				res.destroy = vi.fn(() => {
					res.emit("error", new Error("ECONNRESET"));
				});
				cb(res);
			});
			return req;
		}) as any);

		const result = await checkSsl("https://example.com");

		expect(result.isValid).toBe(true);
		expect(result.hasValidCertificate).toBe(true);
		expect(result.certificateSubject).toBe("example.com");
	});
});

import { beforeEach, describe, expect, it, vi } from "vitest";

const mockFetch = vi.fn();
global.fetch = mockFetch as typeof fetch;

import { gandiClient } from "@dokploy/server/utils/dns/gandi";

const ZONE = "example.com";
const API = "https://api.gandi.net/v5/livedns";
const RECORDS = `${API}/domains/${ZONE}/records`;

const config = { providerType: "gandi" as const, apiToken: "pat_test" };

const json = (body: unknown, status = 200, headers = {}) =>
	new Response(JSON.stringify(body), { status, headers });

const page = (items: unknown[], total: number) =>
	json(items, 200, { "Total-Count": String(total) });

const created = () => json({ message: "DNS Record Created" }, 201);
const notFound = () => json({ code: 404, message: "Not found" }, 404);

const calls = () =>
	mockFetch.mock.calls.map(([url, init]) => ({
		method: init.method ?? "GET",
		url,
		body: init.body ? JSON.parse(init.body) : undefined,
	}));

beforeEach(() => {
	mockFetch.mockReset();
});

describe("gandiClient.listZones", () => {
	it("lists domains with a bearer token", async () => {
		mockFetch.mockResolvedValue(page([{ fqdn: ZONE }], 1));

		expect(await gandiClient.listZones(config)).toEqual([
			{ id: ZONE, name: ZONE },
		]);
		const [url, init] = mockFetch.mock.calls[0]!;
		expect(url).not.toContain("sharing_id");
		expect(init.headers.Authorization).toBe("Bearer pat_test");
	});

	it("keeps paging when the server caps pages below the requested size", async () => {
		mockFetch
			.mockResolvedValueOnce(page([{ fqdn: "a.com" }, { fqdn: "b.com" }], 3))
			.mockResolvedValueOnce(page([{ fqdn: "c.com" }], 3));

		const zones = await gandiClient.listZones(config);

		expect(zones.map((zone) => zone.name)).toEqual(["a.com", "b.com", "c.com"]);
		expect(mockFetch).toHaveBeenCalledTimes(2);
	});

	it("stops at an empty page when no total is returned", async () => {
		mockFetch
			.mockResolvedValueOnce(json([{ fqdn: "a.com" }]))
			.mockResolvedValueOnce(json([]));

		expect(await gandiClient.listZones(config)).toHaveLength(1);
	});

	it("filters by organization when a sharing id is configured", async () => {
		mockFetch.mockResolvedValue(page([], 0));

		await gandiClient.listZones({ ...config, sharingId: "org-1" });

		expect(calls()[0]!.url).toContain("sharing_id=org-1");
	});
});

describe("gandiClient.listRecords", () => {
	it("maps record sets to fully qualified records", async () => {
		mockFetch.mockResolvedValue(
			page(
				[
					{
						rrset_name: "@",
						rrset_type: "A",
						rrset_values: ["192.0.2.1", "192.0.2.2"],
						rrset_ttl: 10800,
					},
					{
						rrset_name: "www",
						rrset_type: "CNAME",
						rrset_values: ["app"],
						rrset_ttl: 300,
					},
					{
						rrset_name: "@",
						rrset_type: "MX",
						rrset_values: ["10 spool.mail.gandi.net."],
						rrset_ttl: 300,
					},
					{
						rrset_name: "@",
						rrset_type: "TXT",
						rrset_values: ['"v=spf1 -all"', '"chunk1" "chunk2"'],
						rrset_ttl: 300,
					},
				],
				4,
			),
		);

		expect(await gandiClient.listRecords(config, ZONE)).toEqual([
			{
				id: "A:@",
				type: "A",
				name: ZONE,
				content: "192.0.2.1\n192.0.2.2",
				ttl: 10800,
			},
			{
				id: "CNAME:www",
				type: "CNAME",
				name: "www.example.com",
				content: "app.example.com.",
				ttl: 300,
			},
			{
				id: "MX:@",
				type: "MX",
				name: ZONE,
				content: "10 spool.mail.gandi.net.",
				ttl: 300,
			},
			{
				id: "TXT:@",
				type: "TXT",
				name: ZONE,
				content: 'v=spf1 -all\n"chunk1" "chunk2"',
				ttl: 300,
			},
		]);
	});
});

describe("gandiClient.upsertRecord", () => {
	it("creates a missing record set", async () => {
		mockFetch
			.mockResolvedValueOnce(notFound())
			.mockResolvedValueOnce(created());

		const result = await gandiClient.upsertRecord(config, {
			zoneId: ZONE,
			type: "A",
			name: "app.example.com",
			content: "192.0.2.1",
		});

		expect(result).toEqual({ id: "A:app" });
		expect(calls()[1]).toEqual({
			method: "PUT",
			url: `${RECORDS}/app/A`,
			body: { rrset_values: ["192.0.2.1"], rrset_ttl: 300 },
		});
	});

	it("keeps the values and TTL already in the record set", async () => {
		mockFetch
			.mockResolvedValueOnce(
				json({
					rrset_name: "@",
					rrset_type: "TXT",
					rrset_values: ['"v=spf1 -all"'],
					rrset_ttl: 10800,
				}),
			)
			.mockResolvedValueOnce(created());

		await gandiClient.upsertRecord(config, {
			zoneId: ZONE,
			type: "TXT",
			name: ZONE,
			content: "v=spf1 -all\nverification=1",
		});

		expect(calls()[1]).toEqual({
			method: "PUT",
			url: `${RECORDS}/%40/TXT`,
			body: {
				rrset_values: ['"v=spf1 -all"', '"verification=1"'],
				rrset_ttl: 10800,
			},
		});
	});

	it.each([
		["CNAME", "host.example.net", "host.example.net."],
		["CNAME", "host.example.net.", "host.example.net."],
		["CNAME", "app", "app"],
		["MX", "10 mail.example.net", "10 mail.example.net."],
		["SRV", "1 10 5269 talk.example.net", "1 10 5269 talk.example.net."],
		["CAA", '0 issue "letsencrypt.org"', '0 issue "letsencrypt.org"'],
	] as const)("writes %s value %s as %s", async (type, content, expected) => {
		mockFetch
			.mockResolvedValueOnce(notFound())
			.mockResolvedValueOnce(created());

		await gandiClient.upsertRecord(config, {
			zoneId: ZONE,
			type,
			name: "sub",
			content,
		});

		expect(calls()[1]!.body.rrset_values).toEqual([expected]);
	});

	it("does not write when reading the existing record set fails", async () => {
		mockFetch.mockResolvedValue(json({ message: "Forbidden" }, 403));

		await expect(
			gandiClient.upsertRecord(config, {
				zoneId: ZONE,
				type: "A",
				name: "app",
				content: "192.0.2.1",
			}),
		).rejects.toThrow("Forbidden");
		expect(mockFetch).toHaveBeenCalledTimes(1);
	});
});

describe("gandiClient.updateRecord", () => {
	it("replaces the values when name and type are unchanged", async () => {
		mockFetch.mockResolvedValue(created());

		await gandiClient.updateRecord(config, ZONE, "A:app", {
			type: "A",
			name: "app.example.com",
			content: "192.0.2.9",
			ttl: 600,
		});

		expect(calls()).toEqual([
			{
				method: "PUT",
				url: `${RECORDS}/app/A`,
				body: { rrset_values: ["192.0.2.9"], rrset_ttl: 600 },
			},
		]);
	});

	it("writes the new name before deleting the old one", async () => {
		mockFetch
			.mockResolvedValueOnce(notFound())
			.mockResolvedValueOnce(created())
			.mockResolvedValueOnce(new Response(null, { status: 204 }));

		const result = await gandiClient.updateRecord(config, ZONE, "A:old", {
			type: "A",
			name: "new.example.com",
			content: "192.0.2.1",
		});

		expect(result).toEqual({ id: "A:new" });
		expect(calls().map(({ method, url }) => `${method} ${url}`)).toEqual([
			`GET ${RECORDS}/new/A`,
			`PUT ${RECORDS}/new/A`,
			`DELETE ${RECORDS}/old/A`,
		]);
	});

	it("keeps the old record when writing the new name fails", async () => {
		mockFetch
			.mockResolvedValueOnce(notFound())
			.mockResolvedValueOnce(json({ message: "Invalid" }, 400));

		await expect(
			gandiClient.updateRecord(config, ZONE, "A:old", {
				type: "A",
				name: "new",
				content: "nope",
			}),
		).rejects.toThrow("Invalid");
		expect(calls().some(({ method }) => method === "DELETE")).toBe(false);
	});

	it("changes the type in one request and keeps the other types", async () => {
		mockFetch
			.mockResolvedValueOnce(
				json([
					{
						rrset_name: "app",
						rrset_type: "A",
						rrset_values: ["192.0.2.1"],
						rrset_ttl: 300,
					},
					{
						rrset_name: "app",
						rrset_type: "TXT",
						rrset_values: ['"keep"'],
						rrset_ttl: 900,
					},
				]),
			)
			.mockResolvedValueOnce(created());

		await gandiClient.updateRecord(config, ZONE, "A:app", {
			type: "AAAA",
			name: "app",
			content: "2001:db8::1",
		});

		expect(calls()[1]).toEqual({
			method: "PUT",
			url: `${RECORDS}/app`,
			body: {
				items: [
					{ rrset_type: "TXT", rrset_values: ['"keep"'], rrset_ttl: 900 },
					{
						rrset_type: "AAAA",
						rrset_values: ["2001:db8::1"],
						rrset_ttl: 300,
					},
				],
			},
		});
	});
});

describe("gandiClient.deleteRecord", () => {
	it("deletes the record set and accepts an empty response", async () => {
		mockFetch.mockResolvedValue(new Response(null, { status: 204 }));

		await gandiClient.deleteRecord(config, ZONE, "TXT:@");

		expect(calls()[0]).toMatchObject({
			method: "DELETE",
			url: `${RECORDS}/%40/TXT`,
		});
	});
});

describe("gandiClient.testConnection", () => {
	it("surfaces the API error message", async () => {
		mockFetch.mockResolvedValue(json({ message: "Token expired" }, 403));

		await expect(gandiClient.testConnection(config)).rejects.toThrow(
			"Token expired",
		);
	});

	it("falls back to the status when the body is not JSON", async () => {
		mockFetch.mockResolvedValue(new Response("<html>", { status: 502 }));

		await expect(gandiClient.testConnection(config)).rejects.toThrow(
			"status 502",
		);
	});
});

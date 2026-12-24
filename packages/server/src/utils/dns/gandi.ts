import type { gandiDnsConfigSchema } from "@dokploy/server/db/schema";
import type { z } from "zod";
import {
	type DnsClient,
	type DnsRecord,
	type DnsRecordInput,
	type DnsZone,
	dnsFetch,
} from "./types";

type GandiConfig = z.infer<typeof gandiDnsConfigSchema>;

interface GandiDomain {
	fqdn: string;
}

interface GandiRecordSet {
	rrset_name: string;
	rrset_type: string;
	rrset_values: string[];
	rrset_ttl?: number;
}

interface GandiError {
	message?: string;
	cause?: string;
}

const GANDI_API = "https://api.gandi.net/v5/livedns";
const PER_PAGE = 100;

// The lowest TTL Gandi accepts.
const DEFAULT_TTL = 300;

const HOSTNAME_TYPES = new Set([
	"ALIAS",
	"CNAME",
	"DNAME",
	"MX",
	"NS",
	"PTR",
	"SRV",
]);

const gandiRequest = async (
	config: GandiConfig,
	path: string,
	init: RequestInit = {},
) =>
	await dnsFetch(`${GANDI_API}${path}`, {
		...init,
		headers: {
			Authorization: `Bearer ${config.apiToken.trim()}`,
			"Content-Type": "application/json",
			...init.headers,
		},
	});

const assertOk = async (response: Response, path: string) => {
	if (response.ok) {
		return;
	}
	const body = (await response.json().catch(() => null)) as GandiError | null;
	const detail = body?.message ?? body?.cause;
	throw new Error(
		`Gandi: request to ${path} failed${
			detail ? `: ${detail}` : ` (status ${response.status})`
		}`,
	);
};

const gandiFetch = async (
	config: GandiConfig,
	path: string,
	init: RequestInit = {},
) => {
	const response = await gandiRequest(config, path, init);
	await assertOk(response, path);
	return response;
};

// Gandi doesn't document a maximum page size, so a page shorter than PER_PAGE
// isn't proof that it is the last one. Past the end it returns an empty list.
const listAll = async <T>(
	config: GandiConfig,
	path: string,
	query: Record<string, string> = {},
): Promise<T[]> => {
	const items: T[] = [];
	for (let page = 1; ; page += 1) {
		const params = new URLSearchParams({
			...query,
			page: String(page),
			per_page: String(PER_PAGE),
		});
		const response = await gandiFetch(config, `${path}?${params}`);
		const batch = (await response.json()) as T[];
		items.push(...batch);
		const total = response.headers.get("Total-Count");
		if (!batch.length || (total !== null && items.length >= Number(total))) {
			return items;
		}
	}
};

const sharingQuery = (config: GandiConfig): Record<string, string> =>
	config.sharingId ? { sharing_id: config.sharingId } : {};

const recordsPath = (zoneId: string, name?: string, type?: string) =>
	["/domains", zoneId, "records", name, type]
		.filter((part) => part !== undefined)
		.map((part, index) => (index === 0 ? part : encodeURIComponent(part)))
		.join("/");

const toRecordSetName = (name: string, zone: string) => {
	const normalized = name.trim().replace(/\.$/, "").toLowerCase();
	const normalizedZone = zone.toLowerCase();
	if (["", "@", normalizedZone].includes(normalized)) {
		return "@";
	}
	const suffix = `.${normalizedZone}`;
	return normalized.endsWith(suffix)
		? normalized.slice(0, -suffix.length)
		: normalized;
};

const toFqdn = (name: string, zone: string) =>
	name === "@" ? zone : `${name}.${zone}`;

const mapHostname = (value: string, map: (hostname: string) => string) =>
	value.replace(/\S+$/, map);

const toContent = (type: string, value: string, zone: string) => {
	if (type === "TXT") {
		// Values with escapes or several chunks stay raw so they survive an edit.
		return value.replace(/^"([^"\\]*)"$/, "$1");
	}
	if (HOSTNAME_TYPES.has(type)) {
		return mapHostname(value, (hostname) =>
			hostname.endsWith(".") ? hostname : `${toFqdn(hostname, zone)}.`,
		);
	}
	return value;
};

// Gandi reads a hostname without a trailing dot as relative to the zone, so
// "app.example.net" would end up as "app.example.net.<zone>".
const toValue = (type: string, content: string) => {
	if (type === "TXT") {
		return content.startsWith('"') ? content : JSON.stringify(content);
	}
	if (HOSTNAME_TYPES.has(type)) {
		return mapHostname(content, (hostname) =>
			hostname.includes(".") && !hostname.endsWith(".")
				? `${hostname}.`
				: hostname,
		);
	}
	return content;
};

const toValues = (type: string, content: string) =>
	content
		.split("\n")
		.map((value) => value.trim())
		.filter(Boolean)
		.map((value) => toValue(type, value));

const buildRecordId = (type: string, name: string) => `${type}:${name}`;

const parseRecordId = (id: string) => {
	const separatorIndex = id.indexOf(":");
	if (separatorIndex === -1) {
		throw new Error(`Invalid Gandi record id: "${id}"`);
	}
	return {
		type: id.slice(0, separatorIndex),
		name: id.slice(separatorIndex + 1),
	};
};

const mergeRecordSet = (
	record: Omit<DnsRecordInput, "zoneId">,
	zone: string,
	existing?: GandiRecordSet,
) => {
	const values = [...(existing?.rrset_values ?? [])];
	const contents = new Set(
		values.map((value) => toContent(record.type, value, zone)),
	);
	for (const value of toValues(record.type, record.content)) {
		const content = toContent(record.type, value, zone);
		if (!contents.has(content)) {
			contents.add(content);
			values.push(value);
		}
	}
	return {
		rrset_values: values,
		rrset_ttl: record.ttl ?? existing?.rrset_ttl ?? DEFAULT_TTL,
	};
};

const findRecordSet = async (
	config: GandiConfig,
	zoneId: string,
	name: string,
	type: string,
) => {
	const path = recordsPath(zoneId, name, type);
	const response = await gandiRequest(config, path);
	if (response.status === 404) {
		return undefined;
	}
	await assertOk(response, path);
	return (await response.json()) as GandiRecordSet;
};

const addToRecordSet = async (
	config: GandiConfig,
	zoneId: string,
	name: string,
	record: Omit<DnsRecordInput, "zoneId">,
) => {
	const existing = await findRecordSet(config, zoneId, name, record.type);
	await gandiFetch(config, recordsPath(zoneId, name, record.type), {
		method: "PUT",
		body: JSON.stringify(mergeRecordSet(record, zoneId, existing)),
	});
};

// A CNAME can't coexist with other records on its name, so neither creating the
// new type first nor deleting the old one first is safe. Replacing everything
// under the name swaps them in a single request.
const changeRecordSetType = async (
	config: GandiConfig,
	zoneId: string,
	name: string,
	oldType: string,
	record: Omit<DnsRecordInput, "zoneId">,
) => {
	const path = recordsPath(zoneId, name);
	const response = await gandiFetch(config, path);
	const recordSets = (await response.json()) as GandiRecordSet[];
	const existing = recordSets.find((set) => set.rrset_type === record.type);
	const untouched = recordSets.filter(
		(set) => set.rrset_type !== oldType && set.rrset_type !== record.type,
	);

	await gandiFetch(config, path, {
		method: "PUT",
		body: JSON.stringify({
			items: [
				...untouched.map(({ rrset_type, rrset_values, rrset_ttl }) => ({
					rrset_type,
					rrset_values,
					rrset_ttl,
				})),
				{
					rrset_type: record.type,
					...mergeRecordSet(record, zoneId, existing),
				},
			],
		}),
	});
};

export const gandiClient: DnsClient<GandiConfig> = {
	async listZones(config): Promise<DnsZone[]> {
		const domains = await listAll<GandiDomain>(
			config,
			"/domains",
			sharingQuery(config),
		);
		return domains.map(({ fqdn }) => ({ id: fqdn, name: fqdn }));
	},

	async listRecords(config, zoneId): Promise<DnsRecord[]> {
		const recordSets = await listAll<GandiRecordSet>(
			config,
			recordsPath(zoneId),
		);
		return recordSets.map((set) => ({
			id: buildRecordId(set.rrset_type, set.rrset_name),
			type: set.rrset_type,
			name: toFqdn(set.rrset_name, zoneId),
			content: set.rrset_values
				.map((value) => toContent(set.rrset_type, value, zoneId))
				.join("\n"),
			ttl: set.rrset_ttl ?? DEFAULT_TTL,
		}));
	},

	async upsertRecord(config, { zoneId, ...record }) {
		const name = toRecordSetName(record.name, zoneId);
		await addToRecordSet(config, zoneId, name, record);
		return { id: buildRecordId(record.type, name) };
	},

	async updateRecord(config, zoneId, recordId, record) {
		const { type: oldType, name: oldName } = parseRecordId(recordId);
		const name = toRecordSetName(record.name, zoneId);

		if (name !== oldName.toLowerCase()) {
			await addToRecordSet(config, zoneId, name, record);
			await gandiFetch(config, recordsPath(zoneId, oldName, oldType), {
				method: "DELETE",
			});
		} else if (record.type !== oldType) {
			await changeRecordSetType(config, zoneId, name, oldType, record);
		} else {
			await gandiFetch(config, recordsPath(zoneId, name, record.type), {
				method: "PUT",
				body: JSON.stringify(mergeRecordSet(record, zoneId)),
			});
		}

		return { id: buildRecordId(record.type, name) };
	},

	async deleteRecord(config, zoneId, recordId) {
		const { type, name } = parseRecordId(recordId);
		await gandiFetch(config, recordsPath(zoneId, name, type), {
			method: "DELETE",
		});
	},

	async testConnection(config) {
		const params = new URLSearchParams({
			...sharingQuery(config),
			per_page: "1",
		});
		await gandiFetch(config, `/domains?${params}`);
	},
};

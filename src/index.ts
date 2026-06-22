import { Worker } from "@notionhq/workers";
import * as Builder from "@notionhq/workers/builder";
import * as Schema from "@notionhq/workers/schema";

const worker = new Worker();
export default worker;

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
// Salesforce REST API version and the instance ("My Domain") URL. The Lightning
// URL you browse (…lightning.force.com) is NOT the API host — set the My Domain
// API host here via env, e.g.
//   https://orgfarm-4e435c36ea-dev-ed.develop.my.salesforce.com
const SF_API_VERSION = "v60.0";
const SF_INSTANCE_URL = (process.env.SALESFORCE_INSTANCE_URL ?? "").replace(
	/\/+$/,
	"",
);

// Columns pulled from Salesforce. Owner.Name is a relationship traversal.
const ACCOUNT_FIELDS = [
	"Id",
	"Name",
	"Type",
	"Industry",
	"Phone",
	"Website",
	"AnnualRevenue",
	"NumberOfEmployees",
	"BillingCity",
	"BillingState",
	"BillingCountry",
	"Owner.Name",
	"Description",
	"CreatedDate",
	"LastModifiedDate",
].join(", ");

// ---------------------------------------------------------------------------
// Salesforce OAuth (user-managed Connected App)
// ---------------------------------------------------------------------------
// Credentials live in worker secrets, set via:
//   ntn workers env set SALESFORCE_CLIENT_ID=... SALESFORCE_CLIENT_SECRET=...
// Salesforce omits `expires_in`, so we declare a 1h token lifetime.
const salesforceAuth = worker.oauth("salesforceAuth", {
	name: "salesforce-accounts",
	authorizationEndpoint: "https://login.salesforce.com/services/oauth2/authorize",
	tokenEndpoint: "https://login.salesforce.com/services/oauth2/token",
	scope: "api refresh_token",
	clientId: process.env.SALESFORCE_CLIENT_ID ?? "",
	clientSecret: process.env.SALESFORCE_CLIENT_SECRET ?? "",
	accessTokenExpireMs: 3_600_000,
});

// ---------------------------------------------------------------------------
// Pacer — Salesforce API limits are variable (Dev Edition ~15k calls/day).
// Conservative default; raise allowedRequests if you have more headroom.
// ---------------------------------------------------------------------------
const salesforceApi = worker.pacer("salesforceApi", {
	allowedRequests: 5,
	intervalMs: 1000,
});

// ---------------------------------------------------------------------------
// Target database (managed — created & owned by this worker)
// ---------------------------------------------------------------------------
// Standard Salesforce picklists are pre-seeded for nice colors; unknown values
// are auto-created by Notion at write time, so non-standard data won't fail.
const accounts = worker.database("accounts", {
	type: "managed",
	initialTitle: "Salesforce Accounts",
	primaryKeyProperty: "Account ID",
	schema: {
		properties: {
			Name: Schema.title(),
			"Account ID": Schema.richText(),
			Type: Schema.select([
				{ name: "Prospect", color: "blue" },
				{ name: "Customer - Direct", color: "green" },
				{ name: "Customer - Channel", color: "green" },
				{ name: "Channel Partner / Reseller", color: "purple" },
				{ name: "Installation Partner", color: "purple" },
				{ name: "Technology Partner", color: "purple" },
				{ name: "Other", color: "gray" },
			]),
			Industry: Schema.select([
				{ name: "Agriculture" },
				{ name: "Banking" },
				{ name: "Biotechnology" },
				{ name: "Chemicals" },
				{ name: "Communications" },
				{ name: "Construction" },
				{ name: "Consulting" },
				{ name: "Education" },
				{ name: "Electronics" },
				{ name: "Energy" },
				{ name: "Engineering" },
				{ name: "Entertainment" },
				{ name: "Environmental" },
				{ name: "Finance" },
				{ name: "Government" },
				{ name: "Healthcare" },
				{ name: "Hospitality" },
				{ name: "Insurance" },
				{ name: "Machinery" },
				{ name: "Manufacturing" },
				{ name: "Media" },
				{ name: "Not For Profit" },
				{ name: "Retail" },
				{ name: "Technology" },
				{ name: "Telecommunications" },
				{ name: "Transportation" },
				{ name: "Utilities" },
				{ name: "Other" },
			]),
			Phone: Schema.phoneNumber(),
			Website: Schema.url(),
			"Annual Revenue": Schema.number("dollar"),
			Employees: Schema.number("number_with_commas"),
			"Billing City": Schema.richText(),
			"Billing State": Schema.richText(),
			"Billing Country": Schema.richText(),
			Owner: Schema.richText(),
			Description: Schema.richText(),
			"Created Date": Schema.date(),
			"Last Modified": Schema.date(),
		},
	},
});

// ---------------------------------------------------------------------------
// Salesforce record shape + property mapping
// ---------------------------------------------------------------------------
interface SalesforceAccount {
	Id: string;
	Name: string | null;
	Type: string | null;
	Industry: string | null;
	Phone: string | null;
	Website: string | null;
	AnnualRevenue: number | null;
	NumberOfEmployees: number | null;
	BillingCity: string | null;
	BillingState: string | null;
	BillingCountry: string | null;
	Owner: { Name: string | null } | null;
	Description: string | null;
	CreatedDate: string | null;
	LastModifiedDate: string | null;
}

interface QueryResponse {
	totalSize: number;
	done: boolean;
	nextRecordsUrl?: string;
	records: SalesforceAccount[];
}

// Salesforce returns datetimes like 2024-01-31T12:00:00.000+0000.
// Normalize to clean ISO 8601 (…Z) that Notion accepts.
function toIso(value: string | null): string | undefined {
	if (!value) return undefined;
	const ms = Date.parse(value);
	return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
}

// Build a Notion property bag, omitting empty Salesforce fields so blanks
// don't overwrite or error. "Account ID" (the primary key) and Name are always
// present; everything else is optional via the index signature.
type PropValue = ReturnType<typeof Builder.richText>;

function mapAccount(r: SalesforceAccount) {
	const props: { Name: PropValue; "Account ID": PropValue } & Record<
		string,
		PropValue
	> = {
		Name: Builder.title(r.Name ?? "(Unnamed account)"),
		"Account ID": Builder.richText(r.Id),
	};

	if (r.Type) props.Type = Builder.select(r.Type);
	if (r.Industry) props.Industry = Builder.select(r.Industry);
	if (r.Phone) props.Phone = Builder.phoneNumber(r.Phone);
	if (r.Website) props.Website = Builder.url(r.Website);
	if (typeof r.AnnualRevenue === "number")
		props["Annual Revenue"] = Builder.number(r.AnnualRevenue);
	if (typeof r.NumberOfEmployees === "number")
		props.Employees = Builder.number(r.NumberOfEmployees);
	if (r.BillingCity) props["Billing City"] = Builder.richText(r.BillingCity);
	if (r.BillingState) props["Billing State"] = Builder.richText(r.BillingState);
	if (r.BillingCountry)
		props["Billing Country"] = Builder.richText(r.BillingCountry);
	if (r.Owner?.Name) props.Owner = Builder.richText(r.Owner.Name);
	if (r.Description) props.Description = Builder.richText(r.Description);

	const created = toIso(r.CreatedDate);
	if (created) props["Created Date"] = Builder.dateTime(created);
	const modified = toIso(r.LastModifiedDate);
	if (modified) props["Last Modified"] = Builder.dateTime(modified);

	return props;
}

// ---------------------------------------------------------------------------
// Salesforce query helpers
// ---------------------------------------------------------------------------
async function sfFetch(path: string): Promise<QueryResponse> {
	if (!SF_INSTANCE_URL) {
		throw new Error(
			"SALESFORCE_INSTANCE_URL is not set. Set it to your My Domain API host, " +
				"e.g. https://your-org.my.salesforce.com",
		);
	}
	await salesforceApi.wait();
	const token = await salesforceAuth.accessToken();
	// `path` is either a full SOQL query path or a Salesforce nextRecordsUrl
	// (which is already an absolute path beginning with /services/data/...).
	const url = path.startsWith("http") ? path : `${SF_INSTANCE_URL}${path}`;
	const res = await fetch(url, {
		headers: {
			Authorization: `Bearer ${token}`,
			"Sforce-Query-Options": "batchSize=200",
		},
	});
	if (!res.ok) {
		const detail = await res.text();
		throw new Error(`Salesforce query failed (${res.status}): ${detail}`);
	}
	return (await res.json()) as QueryResponse;
}

function initialQueryPath(soql: string): string {
	return `/services/data/${SF_API_VERSION}/query/?q=${encodeURIComponent(soql)}`;
}

// ---------------------------------------------------------------------------
// Backfill sync — full dataset, manual. Replace mode mark-and-sweep also
// removes Notion rows for accounts deleted in Salesforce.
//   Re-run: ntn workers sync state reset accountsBackfill && \
//           ntn workers sync trigger accountsBackfill
// ---------------------------------------------------------------------------
type BackfillState = { nextUrl?: string };

worker.sync("accountsBackfill", {
	database: accounts,
	mode: "replace",
	schedule: "manual",
	execute: async (state: BackfillState | undefined) => {
		const soql = `SELECT ${ACCOUNT_FIELDS} FROM Account ORDER BY Id`;
		const page = await sfFetch(state?.nextUrl ?? initialQueryPath(soql));

		return {
			changes: page.records.map((r) => ({
				type: "upsert" as const,
				key: r.Id,
				properties: mapAccount(r),
			})),
			hasMore: !page.done,
			nextState: page.done ? undefined : { nextUrl: page.nextRecordsUrl },
		};
	},
});

// ---------------------------------------------------------------------------
// Delta sync — incremental, every 30 minutes. Pulls accounts changed since the
// last high-water LastModifiedDate. First run (no cursor) loads everything.
// Deletes are handled by the manual backfill above.
// ---------------------------------------------------------------------------
type DeltaState = { since: string; nextUrl?: string; maxSeen?: string };

worker.sync("accountsDelta", {
	database: accounts,
	mode: "incremental",
	schedule: "30m",
	execute: async (state: DeltaState | undefined) => {
		const since = state?.since ?? "1970-01-01T00:00:00Z";

		let page: QueryResponse;
		if (state?.nextUrl) {
			page = await sfFetch(state.nextUrl);
		} else {
			// SOQL datetime literals are unquoted; `since` is already ISO/UTC.
			const soql =
				`SELECT ${ACCOUNT_FIELDS} FROM Account ` +
				`WHERE LastModifiedDate > ${since} ORDER BY LastModifiedDate ASC`;
			page = await sfFetch(initialQueryPath(soql));
		}

		// Track the newest LastModifiedDate seen across the whole cycle.
		let maxSeen = state?.maxSeen ?? since;
		for (const r of page.records) {
			const iso = toIso(r.LastModifiedDate);
			if (iso && iso > maxSeen) maxSeen = iso;
		}

		const changes = page.records.map((r) => ({
			type: "upsert" as const,
			key: r.Id,
			properties: mapAccount(r),
		}));

		if (!page.done) {
			// More pages in this cycle — keep paginating, carry the running max.
			return {
				changes,
				hasMore: true,
				nextState: { since, nextUrl: page.nextRecordsUrl, maxSeen },
			};
		}

		// Cycle complete — advance the cursor for the next scheduled run.
		return {
			changes,
			hasMore: false,
			nextState: { since: maxSeen },
		};
	},
});

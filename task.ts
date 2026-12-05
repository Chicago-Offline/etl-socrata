import type { Static, TSchema } from '@sinclair/typebox';
import { Type } from '@sinclair/typebox';
import type { Event } from '@tak-ps/etl';
import { Feature } from '@tak-ps/node-cot'
import ETL, { SchemaType, handler as internal, local, DataFlowType, InvocationType, fetch } from '@tak-ps/etl';

/**
 * Chicago Data Portal (Socrata) -> CloudTAK
 *
 * One ETL, several selectable incident feeds. Each feed is a Socrata resource with a
 * timestamp cursor column and point geometry. Observed publication lag per feed is
 * recorded below and drives the default window -- a 24h window on an 8-day-lagged
 * dataset returns zero rows and looks like a broken feed.
 *
 * Lag measured 2026-12-04 by max(<cursor>) on each resource.
 */

const DOMAIN = 'data.cityofchicago.org';

type FeedDef = {
    id: string;
    cursor: string;
    label: string;
    cot: string;
    defaultWindowHours: number;
    observedLag: string;
    title: (r: Record<string, string>) => string;
    detail: (r: Record<string, string>) => Record<string, string | undefined>;
};

const FEEDS: Record<string, FeedDef> = {
    'Traffic Crashes': {
        id: '85ca-t3if',
        cursor: 'crash_date',
        label: 'Crash',
        cot: 'b-m-p-s-p-i',
        defaultWindowHours: 24,
        observedLag: 'same day (2026-12-04T01:42)',
        title: (r) => [r.street_no, r.street_direction, r.street_name].filter(Boolean).join(' ') || 'Crash',
        detail: (r) => ({
            'Type': r.first_crash_type,
            'Cause': r.prim_contributory_cause,
            'Injuries': r.injuries_total,
            'Fatal': r.injuries_fatal,
            'Speed limit': r.posted_speed_limit,
            'Lighting': r.lighting_condition,
            'Weather': r.weather_condition
        })
    },
    '311 Service Requests': {
        id: 'v6vf-nfxy',
        cursor: 'created_date',
        label: '311',
        cot: 'b-m-p-s-p-i',
        defaultWindowHours: 24,
        observedLag: '~1.5 h (2026-12-04T20:14:50)',
        title: (r) => r.sr_type || '311 Request',
        detail: (r) => ({
            'SR number': r.sr_number,
            'Status': r.status,
            'Address': r.street_address,
            'Short code': r.sr_short_code
        })
    },
    'Shooting Victims': {
        id: 'gumc-mgzr',
        cursor: 'date',
        label: 'Shooting',
        cot: 'b-m-p-s-p-i',
        defaultWindowHours: 168,
        observedLag: '~3 days (2026-12-01T12:56)',
        title: (r) => r.victimization_primary || 'Shooting victim',
        detail: (r) => ({
            'Gunshot injury': r.gunshot_injury_i,
            'Location': r.location_description,
            'Community area': r.community_area
        })
    },
    'Crimes (weekly digest)': {
        id: 'x2n5-8w5q',
        cursor: 'date_of_occurrence',
        label: 'Crime',
        cot: 'b-m-p-s-p-i',
        defaultWindowHours: 336,
        observedLag: '~8 days, date-only timestamps (2026-11-26T00:00)',
        title: (r) => r._primary_decsription || 'Crime',
        detail: (r) => ({
            'Description': r._secondary_description,
            'Block': r.block,
            'Arrest': r.arrest,
            'Location': r._location_description
        })
    }
};

const InputSchema = Type.Object({
    'CHICAGO_FEED': Type.String({
        description: 'Which Chicago Data Portal feed to ingest',
        enum: Object.keys(FEEDS),
        default: 'Traffic Crashes'
    }),
    'WINDOW_HOURS': Type.Optional(Type.Integer({
        description: 'Look-back window in hours. Leave unset to use the per-feed default, which is sized to that feed\'s observed publication lag.',
        minimum: 1,
        maximum: 2160
    })),
    'MAX_FEATURES': Type.Integer({
        description: 'Hard cap on features submitted per run',
        default: 2000,
        minimum: 1,
        maximum: 20000
    }),
    'SOCRATA_APP_TOKEN': Type.Optional(Type.String({
        description: 'Optional Socrata app token. Unauthenticated requests share a low throttle pool; a token raises it.'
    })),
    'DEBUG': Type.Boolean({
        default: false,
        description: 'Print results in logs'
    })
});

const OutputSchema = Type.Object({
    source: Type.String({ description: 'Socrata resource id' }),
    feed: Type.String({ description: 'Feed label' }),
    observed: Type.String({ description: 'Upstream record timestamp' })
});

export default class Task extends ETL {
    static name = 'etl-chicago-data'
    static flow = [ DataFlowType.Incoming ];
    static invocation = [ InvocationType.Schedule ];

    async schema(
        type: SchemaType = SchemaType.Input,
        flow: DataFlowType = DataFlowType.Incoming
    ): Promise<TSchema> {
        if (flow !== DataFlowType.Incoming) return Type.Object({});
        return type === SchemaType.Input ? InputSchema : OutputSchema;
    }

    async control(): Promise<void> {
        const env = await this.env(InputSchema);

        const feed = FEEDS[env.CHICAGO_FEED];
        if (!feed) throw new Error(`Unknown CHICAGO_FEED: ${env.CHICAGO_FEED}`);

        const windowHours = env.WINDOW_HOURS ?? feed.defaultWindowHours;
        const since = new Date(Date.now() - windowHours * 3600 * 1000)
            .toISOString()
            .replace(/\.\d{3}Z$/, '');

        const rows = await this.fetchAll(feed, since, env.MAX_FEATURES, env.SOCRATA_APP_TOKEN);

        if (env.DEBUG) {
            console.log(`ok - ${feed.id} window=${windowHours}h since=${since} rows=${rows.length} (lag: ${feed.observedLag})`);
        }

        // Stale matches the window: a feature drops off the map once it is older than
        // the window that produced it, so ATAK expires it without a cleanup pass.
        const staleMs = windowHours * 3600 * 1000;

        const features: Static<typeof Feature.InputFeature>[] = [];

        for (const row of rows) {
            const lon = Number(row.longitude);
            const lat = Number(row.latitude);
            if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
            if (lon === 0 && lat === 0) continue;

            const observed = row[feed.cursor];
            const observedMs = Date.parse(observed + 'Z');
            const start = Number.isFinite(observedMs) ? new Date(observedMs) : new Date();

            const detail = feed.detail(row);
            const remarks = Object.entries(detail)
                .filter(([, v]) => v !== undefined && v !== null && String(v).trim() !== '')
                .map(([k, v]) => `${k}: ${v}`)
                .join('\n');

            features.push({
                id: `chicago-${feed.id}-${this.rowKey(row, feed)}`,
                type: 'Feature',
                properties: {
                    type: feed.cot,
                    how: 'm-g',
                    callsign: `${feed.label}: ${feed.title(row)}`,
                    time: start.toISOString(),
                    start: start.toISOString(),
                    stale: new Date(start.getTime() + staleMs).toISOString(),
                    remarks: remarks || undefined,
                    metadata: {
                        source: feed.id,
                        feed: feed.label,
                        observed: observed
                    }
                },
                geometry: {
                    type: 'Point',
                    coordinates: [lon, lat]
                }
            });
        }

        const fc: Static<typeof Feature.InputFeatureCollection> = {
            type: 'FeatureCollection',
            features: features
        }

        console.log(`ok - submitting ${features.length} features from ${feed.id}`);

        await this.submit(fc);
    }

    /**
     * Socrata row ids differ per dataset. Prefer a real upstream key so a feature that
     * is re-fetched on the next run updates in place instead of duplicating.
     */
    rowKey(row: Record<string, string>, feed: FeedDef): string {
        return row.crash_record_id
            ?? row.sr_number
            ?? row.case_
            ?? row.case_number
            ?? row.unique_id
            ?? row[':id']
            ?? `${row[feed.cursor]}-${row.latitude}-${row.longitude}`;
    }

    async fetchAll(
        feed: FeedDef,
        since: string,
        max: number,
        token?: string
    ): Promise<Record<string, string>[]> {
        const out: Record<string, string>[] = [];
        const page = 1000;

        for (let offset = 0; offset < max; offset += page) {
            const url = new URL(`https://${DOMAIN}/resource/${feed.id}.json`);
            url.searchParams.set('$where', `${feed.cursor} > '${since}' AND latitude IS NOT NULL`);
            url.searchParams.set('$order', `${feed.cursor} DESC`);
            url.searchParams.set('$limit', String(Math.min(page, max - offset)));
            url.searchParams.set('$offset', String(offset));

            const headers: Record<string, string> = { 'Accept': 'application/json' };
            if (token) headers['X-App-Token'] = token;

            const res = await fetch(url, { headers });

            if (!res.ok) {
                throw new Error(`Socrata ${feed.id} returned ${res.status}: ${await res.text()}`);
            }

            const body = await res.json() as Record<string, string>[];
            out.push(...body);

            if (body.length < page) break;
        }

        return out;
    }
}

await local(await Task.init(import.meta.url), import.meta.url);
export async function handler(event: Event = {}): ReturnType<typeof internal> {
    return internal(new Task(import.meta.url), event);
}

import type { Static, TSchema } from '@sinclair/typebox';
import { Type } from '@sinclair/typebox';
import type { Event } from '@tak-ps/etl';
import { Feature } from '@tak-ps/node-cot'
import ETL, { SchemaType, handler as internal, local, DataFlowType, InvocationType, fetch } from '@tak-ps/etl';

/**
 * Socrata (Tyler Data & Insights) open-data portals -> CloudTAK
 *
 * Any Socrata portal exposes the same contract: /resource/<id>.json with SoQL
 * ($where/$order/$limit/$offset) and an optional X-App-Token. This task is the generic
 * engine for that contract, with named presets for datasets whose quirks we have
 * already measured.
 *
 * Two things this handles that a naive port of a single-city script does not:
 *
 *  1. Geometry is not uniform. Socrata datasets expose coordinates as flat
 *     latitude/longitude columns, as a `location` object, or as a GeoJSON Point in
 *     `the_geom` / `point`. Operators should not have to know which. See resolveGeom().
 *
 *  2. Publication lag varies wildly and fails silently. A 24h window against a dataset
 *     published on an 8-day lag returns zero rows and looks like a broken ETL. When a
 *     run comes back empty, this task probes max(<cursor>) and logs the real lag instead
 *     of leaving you to guess.
 */

type PresetDef = {
    domain: string;
    resource: string;
    cursor: string;
    label: string;
    cot: string;
    windowHours: number;
    observedLag: string;
    title: (r: Row) => string | undefined;
    detail: (r: Row) => Record<string, unknown>;
};

type Row = Record<string, any>;

const CUSTOM = 'Custom…';

/** Lag values measured 2026-12-04 via max(<cursor>) on each resource. */
const PRESETS: Record<string, PresetDef> = {
    'Chicago — Traffic Crashes': {
        domain: 'data.cityofchicago.org',
        resource: '85ca-t3if',
        cursor: 'crash_date',
        label: 'Crash',
        cot: 'b-m-p-s-p-i',
        windowHours: 24,
        observedLag: 'same day',
        title: (r) => [r.street_no, r.street_direction, r.street_name].filter(Boolean).join(' '),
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
    'Chicago — 311 Service Requests': {
        domain: 'data.cityofchicago.org',
        resource: 'v6vf-nfxy',
        cursor: 'created_date',
        label: '311',
        cot: 'b-m-p-s-p-i',
        windowHours: 24,
        observedLag: '~1.5 h',
        title: (r) => r.sr_type,
        detail: (r) => ({
            'SR number': r.sr_number,
            'Status': r.status,
            'Address': r.street_address,
            'Short code': r.sr_short_code
        })
    },
    'Chicago — Shooting Victims': {
        domain: 'data.cityofchicago.org',
        resource: 'gumc-mgzr',
        cursor: 'date',
        label: 'Shooting',
        cot: 'b-m-p-s-p-i',
        windowHours: 168,
        observedLag: '~3 days',
        title: (r) => r.victimization_primary,
        detail: (r) => ({
            'Gunshot injury': r.gunshot_injury_i,
            'Location': r.location_description,
            'Community area': r.community_area
        })
    },
    'Chicago — Crimes (weekly digest)': {
        domain: 'data.cityofchicago.org',
        resource: 'x2n5-8w5q',
        cursor: 'date_of_occurrence',
        label: 'Crime',
        cot: 'b-m-p-s-p-i',
        windowHours: 336,
        observedLag: '~8 days, date-only timestamps',
        // Upstream really does spell it "decsription".
        title: (r) => r._primary_decsription,
        detail: (r) => ({
            'Description': r._secondary_description,
            'Block': r.block,
            'Arrest': r.arrest,
            'Location': r._location_description
        })
    }
};

const InputSchema = Type.Object({
    'PRESET': Type.String({
        description: 'A measured dataset preset, or Custom… to point at any Socrata resource',
        enum: [...Object.keys(PRESETS), CUSTOM],
        default: 'Chicago — Traffic Crashes'
    }),

    'SOCRATA_DOMAIN': Type.Optional(Type.String({
        description: 'Custom… only. Portal host, eg data.cityofchicago.org or data.cityofnewyork.us'
    })),
    'SOCRATA_RESOURCE': Type.Optional(Type.String({
        description: 'Custom… only. Four-by-four resource id, eg 85ca-t3if'
    })),
    'CURSOR_COLUMN': Type.Optional(Type.String({
        description: 'Custom… only. Timestamp column used for the look-back window, eg created_date'
    })),
    'TITLE_COLUMN': Type.Optional(Type.String({
        description: 'Custom… only. Column used for the marker callsign'
    })),
    'REMARKS_COLUMNS': Type.Optional(Type.String({
        description: 'Custom… only. Comma-separated columns to list in marker remarks'
    })),
    'ID_COLUMN': Type.Optional(Type.String({
        description: 'Custom… only. Stable upstream key so re-fetched rows update in place instead of duplicating'
    })),
    'COT_TYPE': Type.Optional(Type.String({
        description: 'Custom… only. CoT type for emitted markers',
        default: 'b-m-p-s-p-i'
    })),
    'LABEL': Type.Optional(Type.String({
        description: 'Custom… only. Short prefix for marker callsigns'
    })),

    'WINDOW_HOURS': Type.Optional(Type.Integer({
        description: 'Look-back window in hours. Presets default to a window sized to their measured publication lag; Custom… defaults to 24.',
        minimum: 1,
        maximum: 8760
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
    domain: Type.String({ description: 'Socrata portal host' }),
    resource: Type.String({ description: 'Socrata resource id' }),
    feed: Type.String({ description: 'Preset or custom label' }),
    observed: Type.String({ description: 'Upstream record timestamp' })
});

export default class Task extends ETL {
    static name = 'etl-socrata'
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
        const def = this.resolvePreset(env);

        const windowHours = env.WINDOW_HOURS ?? def.windowHours;
        const since = isoSoql(new Date(Date.now() - windowHours * 3600 * 1000));

        const rows = await this.fetchAll(def, since, env.MAX_FEATURES, env.SOCRATA_APP_TOKEN);

        if (env.DEBUG) {
            console.log(`ok - ${def.domain}/${def.resource} window=${windowHours}h since=${since} rows=${rows.length}`);
        }

        // An empty window is ambiguous: quiet upstream, or a window shorter than the
        // dataset's publication lag. Ask the portal rather than leaving it ambiguous.
        if (!rows.length) {
            await this.explainEmpty(def, windowHours, env.SOCRATA_APP_TOKEN);
        }

        const staleMs = windowHours * 3600 * 1000;
        const features: Static<typeof Feature.InputFeature>[] = [];
        let skippedNoGeom = 0;

        for (const row of rows) {
            const coords = resolveGeom(row);
            if (!coords) { skippedNoGeom++; continue; }

            const observed = String(row[def.cursor] ?? '');
            const observedMs = Date.parse(/[zZ]|[+-]\d{2}:?\d{2}$/.test(observed) ? observed : observed + 'Z');
            const start = Number.isFinite(observedMs) ? new Date(observedMs) : new Date();

            const remarks = Object.entries(def.detail(row))
                .filter(([, v]) => v !== undefined && v !== null && String(v).trim() !== '')
                .map(([k, v]) => `${k}: ${v}`)
                .join('\n');

            const title = def.title(row) || def.label;

            features.push({
                id: `socrata-${def.resource}-${this.rowKey(row, def)}`,
                type: 'Feature',
                properties: {
                    type: def.cot,
                    how: 'm-g',
                    callsign: `${def.label}: ${title}`,
                    time: start.toISOString(),
                    start: start.toISOString(),
                    stale: new Date(start.getTime() + staleMs).toISOString(),
                    remarks: remarks || undefined,
                    metadata: {
                        domain: def.domain,
                        resource: def.resource,
                        feed: def.label,
                        observed: observed
                    }
                },
                geometry: { type: 'Point', coordinates: coords }
            });
        }

        if (skippedNoGeom) {
            console.log(`ok - skipped ${skippedNoGeom} row(s) with no resolvable geometry`);
        }

        const fc: Static<typeof Feature.InputFeatureCollection> = {
            type: 'FeatureCollection',
            features: features
        }

        console.log(`ok - submitting ${features.length} features from ${def.domain}/${def.resource}`);

        await this.submit(fc);
    }

    resolvePreset(env: Static<typeof InputSchema>): PresetDef {
        if (env.PRESET !== CUSTOM) {
            const preset = PRESETS[env.PRESET];
            if (!preset) throw new Error(`Unknown PRESET: ${env.PRESET}`);
            return preset;
        }

        const missing = (['SOCRATA_DOMAIN', 'SOCRATA_RESOURCE', 'CURSOR_COLUMN'] as const)
            .filter((k) => !env[k]);
        if (missing.length) {
            throw new Error(`PRESET is "${CUSTOM}" but required field(s) are unset: ${missing.join(', ')}`);
        }

        const remarksCols = (env.REMARKS_COLUMNS ?? '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);

        const titleCol = env.TITLE_COLUMN;
        const label = env.LABEL || env.SOCRATA_RESOURCE!;

        return {
            domain: env.SOCRATA_DOMAIN!.replace(/^https?:\/\//, '').replace(/\/+$/, ''),
            resource: env.SOCRATA_RESOURCE!,
            cursor: env.CURSOR_COLUMN!,
            label: label,
            cot: env.COT_TYPE || 'b-m-p-s-p-i',
            windowHours: 24,
            observedLag: 'unmeasured',
            title: (r) => (titleCol ? r[titleCol] : undefined),
            detail: (r) => Object.fromEntries(remarksCols.map((c) => [c, r[c]]))
        };
    }

    rowKey(row: Row, def: PresetDef): string {
        return String(
            row.crash_record_id
            ?? row.sr_number
            ?? row.case_
            ?? row.case_number
            ?? row.unique_id
            ?? row[':id']
            ?? `${row[def.cursor]}-${JSON.stringify(resolveGeom(row))}`
        );
    }

    /** Report the dataset's real freshness so an empty window is not mistaken for a broken task. */
    async explainEmpty(def: PresetDef, windowHours: number, token?: string): Promise<void> {
        try {
            const url = new URL(`https://${def.domain}/resource/${def.resource}.json`);
            url.searchParams.set('$select', `max(${def.cursor})`);

            const res = await fetch(url, { headers: this.headers(token) });
            if (!res.ok) return;

            const body = await res.json() as Row[];
            const newest = body?.[0] ? Object.values(body[0])[0] : undefined;
            if (!newest) {
                console.log(`ok - 0 rows and ${def.resource} reports no max(${def.cursor}); resource may be empty`);
                return;
            }

            const lagHours = (Date.now() - Date.parse(String(newest) + 'Z')) / 3600000;
            console.log(
                `ok - 0 rows in a ${windowHours}h window. Newest row upstream is ${newest} `
                + `(~${lagHours.toFixed(1)}h old). `
                + (lagHours > windowHours
                    ? `That is older than the window: raise WINDOW_HOURS above ${Math.ceil(lagHours)} or this layer will always be empty.`
                    : `Upstream is simply quiet; the window is fine.`)
            );
        } catch (err) {
            console.log(`ok - could not probe ${def.resource} freshness: ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    headers(token?: string): Record<string, string> {
        const headers: Record<string, string> = { 'Accept': 'application/json' };
        if (token) headers['X-App-Token'] = token;
        return headers;
    }

    async fetchAll(def: PresetDef, since: string, max: number, token?: string): Promise<Row[]> {
        const out: Row[] = [];
        const page = 1000;

        for (let offset = 0; offset < max; offset += page) {
            const url = new URL(`https://${def.domain}/resource/${def.resource}.json`);
            url.searchParams.set('$where', `${def.cursor} > '${since}'`);
            url.searchParams.set('$order', `${def.cursor} DESC`);
            url.searchParams.set('$limit', String(Math.min(page, max - offset)));
            url.searchParams.set('$offset', String(offset));

            const res = await fetch(url, { headers: this.headers(token) });

            if (!res.ok) {
                throw new Error(`Socrata ${def.domain}/${def.resource} returned ${res.status}: ${await res.text()}`);
            }

            const body = await res.json() as Row[];
            out.push(...body);

            if (body.length < page) break;
        }

        return out;
    }
}

/**
 * Socrata exposes point geometry in at least four shapes depending on how the dataset
 * was published. Try them all rather than making the operator name the columns.
 */
export function resolveGeom(row: Row): [number, number] | null {
    const pair = (lon: unknown, lat: unknown): [number, number] | null => {
        const x = Number(lon);
        const y = Number(lat);
        if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
        if (x === 0 && y === 0) return null;
        if (Math.abs(x) > 180 || Math.abs(y) > 90) return null;
        return [x, y];
    };

    // 1. flat columns
    const flat = pair(row.longitude, row.latitude);
    if (flat) return flat;

    // 2 & 3. a GeoJSON Point under any of the usual keys, or any key at all
    const candidates: unknown[] = [row.the_geom, row.location, row.point, row.geocoded_column];
    for (const value of Object.values(row)) candidates.push(value);

    for (const candidate of candidates) {
        if (!candidate || typeof candidate !== 'object') continue;
        const obj = candidate as Row;

        if (obj.type === 'Point' && Array.isArray(obj.coordinates)) {
            const geo = pair(obj.coordinates[0], obj.coordinates[1]);
            if (geo) return geo;
        }

        // 4. legacy location object with its own lat/lon strings
        if (obj.latitude !== undefined && obj.longitude !== undefined) {
            const geo = pair(obj.longitude, obj.latitude);
            if (geo) return geo;
        }
    }

    return null;
}

/** Socrata floating timestamps are naive ISO without a zone. */
function isoSoql(date: Date): string {
    return date.toISOString().replace(/\.\d{3}Z$/, '');
}

await local(await Task.init(import.meta.url), import.meta.url);
export async function handler(event: Event = {}): ReturnType<typeof internal> {
    return internal(new Task(import.meta.url), event);
}
